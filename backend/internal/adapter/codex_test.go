package adapter

import (
	"bufio"
	"context"
	"encoding/json"
	"io"
	"sync"
	"testing"
	"time"
)

func TestCodexClientHandshakeAndNotification(t *testing.T) {
	c2sR, c2sW := io.Pipe()
	s2cR, s2cW := io.Pipe()

	var (
		notifyMu sync.Mutex
		notified string
	)
	client := newCodexClientWithPipes(nil, c2sW, s2cR, func(method string, params json.RawMessage) {
		notifyMu.Lock()
		notified = method
		notifyMu.Unlock()
	})

	// Fake codex app-server omitting "jsonrpc":"2.0" on response (matching codex-cli 0.179.0).
	go func() {
		defer s2cW.Close()
		scanner := bufio.NewScanner(c2sR)
		for scanner.Scan() {
			var req map[string]any
			if err := json.Unmarshal(scanner.Bytes(), &req); err != nil {
				continue
			}
			method, _ := req["method"].(string)
			switch method {
			case "initialize":
				_, _ = io.WriteString(s2cW, `{"id":1,"result":{"userAgent":"codex-remote/0.179.0"}}`+"\n")
			case "initialized":
				_, _ = io.WriteString(s2cW, `{"method":"turn/delta","params":{"delta":"hello"}}`+"\n")
			case "thread/list":
				_, _ = io.WriteString(s2cW, `{"id":2,"result":{"data":[]}}`+"\n")
			}
		}
	}()

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()

	res, err := client.Initialize(ctx, "codex-remote", "0.1.0")
	if err != nil {
		t.Fatalf("Initialize failed: %v", err)
	}
	if len(res) == 0 {
		t.Fatalf("empty initialize result")
	}

	if _, err := client.ListThreads(ctx, 5); err != nil {
		t.Fatalf("ListThreads failed: %v", err)
	}

	// Allow async notification delivery.
	time.Sleep(30 * time.Millisecond)
	notifyMu.Lock()
	gotMethod := notified
	notifyMu.Unlock()
	if gotMethod != "turn/delta" {
		t.Fatalf("expected notification turn/delta, got %q", gotMethod)
	}

	if err := client.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}
}

func TestCodexClientServerRequestApprovalResponse(t *testing.T) {
	c2sR, c2sW := io.Pipe()
	s2cR, s2cW := io.Pipe()

	client := newCodexClientWithPipes(nil, c2sW, s2cR, nil)
	gotReq := make(chan string, 1)
	client.SetServerRequestHandler(func(id json.RawMessage, method string, params json.RawMessage) {
		gotReq <- method
		_ = client.Respond(id, map[string]any{"decision": "accept"})
	})

	respLine := make(chan string, 1)
	go func() {
		scanner := bufio.NewScanner(c2sR)
		if scanner.Scan() {
			respLine <- scanner.Text()
		}
	}()

	_, _ = io.WriteString(s2cW, `{"id":99,"method":"item/commandExecution/requestApproval","params":{"threadId":"thr_1","command":"rm -rf /tmp/demo"}}`+"\n")

	select {
	case m := <-gotReq:
		if m != "item/commandExecution/requestApproval" {
			t.Fatalf("unexpected method: %q", m)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for server request callback")
	}

	select {
	case line := <-respLine:
		var parsed struct {
			ID     int64 `json:"id"`
			Result struct {
				Decision string `json:"decision"`
			} `json:"result"`
		}
		if err := json.Unmarshal([]byte(line), &parsed); err != nil {
			t.Fatalf("invalid json response %q: %v", line, err)
		}
		if parsed.ID != 99 || parsed.Result.Decision != "accept" {
			t.Fatalf("unexpected approval response: %+v", parsed)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for JSON-RPC response on stdin")
	}

	_ = s2cW.Close()
	_ = client.Close()
}
