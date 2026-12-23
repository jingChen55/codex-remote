package server

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"codex-remote/backend/internal/config"
	"codex-remote/backend/internal/store"
	"codex-remote/backend/internal/tunnel"
)

func TestRemoteTunnelFailClosedAuth(t *testing.T) {
	cfg := config.Config{
		AppEnv:            "development",
		BindAddr:          "127.0.0.1:7681",
		AllowedWorkspaces: []string{t.TempDir()},
		ApprovalStrict:    true,
		DeviceToken:       "", // loopback dev mode has empty static token
		DataDir:           t.TempDir(),
	}
	st, err := store.Open(cfg.DataDir)
	if err != nil {
		t.Fatalf("store.Open: %v", err)
	}
	srv := New(cfg, st, nil, nil)

	// 1. Localhost request without token works in loopback dev mode
	localReq := httptest.NewRequest(http.MethodGet, "/api/tunnel/status", nil)
	localRec := httptest.NewRecorder()
	srv.ServeHTTP(localRec, localReq)
	if localRec.Code != http.StatusOK {
		t.Fatalf("expected 200 on loopback, got %d", localRec.Code)
	}

	// 2. Remote tsnet Funnel request WITHOUT token MUST be rejected with 401 (Fail-Closed!)
	remoteReq := tunnel.WithRemoteTunnel(httptest.NewRequest(http.MethodGet, "/api/sessions", nil))
	remoteRec := httptest.NewRecorder()
	srv.ServeHTTP(remoteRec, remoteReq)
	if remoteRec.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 on remote tunnel without token, got %d", remoteRec.Code)
	}

	// 3. Pair a phone via one-time pairing code (allowed over remote tunnel)
	startReq := httptest.NewRequest(http.MethodPost, "/api/pairing/start", nil)
	startRec := httptest.NewRecorder()
	srv.ServeHTTP(startRec, startReq)
	if startRec.Code != http.StatusCreated {
		t.Fatalf("pairing start expected 201, got %d", startRec.Code)
	}
	var startResp struct {
		Code string `json:"code"`
	}
	if err := json.Unmarshal(startRec.Body.Bytes(), &startResp); err != nil {
		t.Fatalf("unmarshal pairing start: %v", err)
	}

	claimBody, _ := json.Marshal(map[string]string{
		"code":     startResp.Code,
		"name":     "4G Phone",
		"platform": "Android",
	})
	claimReq := tunnel.WithRemoteTunnel(httptest.NewRequest(http.MethodPost, "/api/pairing/claim", bytes.NewReader(claimBody)))
	claimRec := httptest.NewRecorder()
	srv.ServeHTTP(claimRec, claimReq)
	if claimRec.Code != http.StatusCreated {
		t.Fatalf("remote pairing claim expected 201, got %d: %s", claimRec.Code, claimRec.Body.String())
	}
	var claimResp struct {
		Token string `json:"token"`
	}
	if err := json.Unmarshal(claimRec.Body.Bytes(), &claimResp); err != nil || claimResp.Token == "" {
		t.Fatalf("expected device token, got %s", claimRec.Body.String())
	}

	// 4. Remote tunnel request WITH paired device token succeeds!
	authedRemote := tunnel.WithRemoteTunnel(httptest.NewRequest(http.MethodGet, "/api/sessions", nil))
	authedRemote.Header.Set("Authorization", "Bearer "+claimResp.Token)
	authedRec := httptest.NewRecorder()
	srv.ServeHTTP(authedRec, authedRemote)
	if authedRec.Code != http.StatusOK {
		t.Fatalf("expected 200 on remote tunnel with valid paired token, got %d", authedRec.Code)
	}

	// 5. Remote tunnel CANNOT toggle tunnel start/stop (local-only guard)
	stopRemote := tunnel.WithRemoteTunnel(httptest.NewRequest(http.MethodPost, "/api/tunnel/stop", nil))
	stopRemote.Header.Set("Authorization", "Bearer "+claimResp.Token)
	stopRec := httptest.NewRecorder()
	srv.ServeHTTP(stopRec, stopRemote)
	if stopRec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for remote tunnel stop, got %d", stopRec.Code)
	}
}
