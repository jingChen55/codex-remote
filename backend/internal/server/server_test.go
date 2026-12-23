package server

import (
	"bytes"
	"context"
	"encoding/json"
	"net"
	"net/http"
	"sync"
	"testing"

	"codex-remote/backend/internal/adapter"
	"codex-remote/backend/internal/config"
	"codex-remote/backend/internal/model"
	"codex-remote/backend/internal/store"
	"codex-remote/backend/internal/ws"
)

type pipeAddr string

func (a pipeAddr) Network() string { return "pipe" }
func (a pipeAddr) String() string  { return string(a) }

// pipeListener serves real HTTP and hijacked WebSocket traffic purely in-memory without binding OS ports.
type pipeListener struct {
	ch     chan net.Conn
	closed chan struct{}
	once   sync.Once
}

func newPipeListener() *pipeListener {
	return &pipeListener{ch: make(chan net.Conn, 16), closed: make(chan struct{})}
}

func (l *pipeListener) Accept() (net.Conn, error) {
	select {
	case c := <-l.ch:
		return c, nil
	case <-l.closed:
		return nil, net.ErrClosed
	}
}

func (l *pipeListener) Close() error {
	l.once.Do(func() { close(l.closed) })
	return nil
}

func (l *pipeListener) Addr() net.Addr { return pipeAddr("in-memory") }

func (l *pipeListener) Dial() (net.Conn, error) {
	client, srv := net.Pipe()
	select {
	case l.ch <- srv:
		return client, nil
	case <-l.closed:
		_ = client.Close()
		_ = srv.Close()
		return nil, net.ErrClosed
	}
}

func TestServerAuthApprovalTmuxGateAndWebSocketSync(t *testing.T) {
	wsDir := t.TempDir()
	cfg := config.Config{
		AppEnv:            "test",
		BindAddr:          "127.0.0.1:0",
		AllowedWorkspaces: []string{wsDir},
		CORSOrigins:       []string{"http://localhost:5173"},
		ApprovalStrict:    true,
		DeviceToken:       "secret-device-token",
	}
	st, err := store.Open("")
	if err != nil {
		t.Fatalf("store.Open: %v", err)
	}
	srv := New(cfg, st, adapter.NewTmuxAdapter("nonexistent-tmux-bin"), nil)
	ln := newPipeListener()
	httpSrv := &http.Server{Handler: srv}
	go func() { _ = httpSrv.Serve(ln) }()
	defer func() {
		srv.CloseAllClients()
		_ = httpSrv.Close()
		_ = ln.Close()
	}()

	httpClient := &http.Client{
		Transport: &http.Transport{
			DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
				return ln.Dial()
			},
		},
	}

	// 0. /healthz returns minimal payload without leaking host metadata.
	hz, err := httpClient.Get("http://agentd.local/healthz")
	if err != nil {
		t.Fatalf("GET /healthz: %v", err)
	}
	var hzBody map[string]any
	_ = json.NewDecoder(hz.Body).Decode(&hzBody)
	hz.Body.Close()
	if len(hzBody) != 1 || hzBody["status"] != "ok" {
		t.Fatalf("expected minimal healthz, got %+v", hzBody)
	}

	// 1. Unauthorized request must fail closed with 401 (query ?token= must NOT bypass auth).
	resp, err := httpClient.Get("http://agentd.local/api/sessions?token=secret-device-token")
	if err != nil {
		t.Fatalf("GET /api/sessions: %v", err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 without Authorization header, got %d", resp.StatusCode)
	}

	doAuth := func(method, path string, body any) *http.Response {
		t.Helper()
		var buf bytes.Buffer
		if body != nil {
			_ = json.NewEncoder(&buf).Encode(body)
		}
		req, err := http.NewRequest(method, "http://agentd.local"+path, &buf)
		if err != nil {
			t.Fatalf("NewRequest: %v", err)
		}
		req.Header.Set("Authorization", "Bearer secret-device-token")
		req.Header.Set("Content-Type", "application/json")
		r, err := httpClient.Do(req)
		if err != nil {
			t.Fatalf("%s %s: %v", method, path, err)
		}
		return r
	}

	// 2. Create session.
	r := doAuth(http.MethodPost, "/api/sessions", map[string]string{
		"id": "s_ws", "agent": "codex", "project": "codex-remote", "title": "Build agentd",
	})
	r.Body.Close()
	if r.StatusCode != http.StatusCreated {
		t.Fatalf("create session status = %d", r.StatusCode)
	}

	// 3. Outside workspace file_write approval must be rejected with 403.
	r = doAuth(http.MethodPost, "/api/approvals", map[string]string{
		"sessionId": "s_ws", "kind": "file_write", "targetPath": "/etc/hosts", "requestId": "req_bad",
	})
	r.Body.Close()
	if r.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for outside workspace, got %d", r.StatusCode)
	}

	// 4. High-risk command sent to tmux without approval must be blocked with 403.
	r = doAuth(http.MethodPost, "/api/tmux/sessions/dev/keys", map[string]any{
		"keys": "rm -rf /tmp/danger", "enter": true,
	})
	r.Body.Close()
	if r.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 approval_required for high-risk tmux command, got %d", r.StatusCode)
	}

	// 5. Connect real WebSocket client using Sec-WebSocket-Protocol token and send hello{lastSeq:0}.
	rawConn, err := ln.Dial()
	if err != nil {
		t.Fatalf("ln.Dial: %v", err)
	}
	headers := http.Header{
		"Sec-WebSocket-Protocol": []string{"codex-remote.v1, codex-remote.token.secret-device-token"},
	}
	conn, err := ws.DialConn(rawConn, "agentd.local", "/ws", headers)
	if err != nil {
		t.Fatalf("ws.DialConn: %v", err)
	}
	defer conn.Close()

	if err := conn.WriteJSON(model.ClientFrame{Type: "hello", LastSeq: 0}); err != nil {
		t.Fatalf("WriteJSON hello: %v", err)
	}

	_, raw1, err := conn.ReadFrame()
	if err != nil {
		t.Fatalf("ReadFrame 1: %v", err)
	}
	var env1 model.Envelope
	if err := json.Unmarshal(raw1, &env1); err != nil || env1.Seq != 1 || env1.Payload.Kind != "session.updated" {
		t.Fatalf("unexpected catch-up frame 1: %s", string(raw1))
	}

	_, raw2, err := conn.ReadFrame()
	if err != nil {
		t.Fatalf("ReadFrame 2: %v", err)
	}
	var env2 model.Envelope
	if err := json.Unmarshal(raw2, &env2); err != nil || env2.Type != "snapshot" {
		t.Fatalf("unexpected snapshot frame 2: %s", string(raw2))
	}

	// 6. Post a new message via REST and verify live broadcast arrives on WS concurrently.
	type wsReadRes struct {
		raw []byte
		err error
	}
	readCh := make(chan wsReadRes, 1)
	go func() {
		_, raw, err := conn.ReadFrame()
		readCh <- wsReadRes{raw: raw, err: err}
	}()

	r = doAuth(http.MethodPost, "/api/sessions/s_ws/messages", map[string]string{
		"device": "mobile", "content": "run unit tests",
	})
	r.Body.Close()
	if r.StatusCode != http.StatusCreated {
		t.Fatalf("create message status = %d", r.StatusCode)
	}

	res := <-readCh
	if res.err != nil {
		t.Fatalf("ReadFrame live broadcast: %v", res.err)
	}
	var env3 model.Envelope
	if err := json.Unmarshal(res.raw, &env3); err != nil || env3.Payload.Kind != "message.created" || env3.Seq != 2 {
		t.Fatalf("unexpected live broadcast frame: %s", string(res.raw))
	}
}
