package server

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"codex-remote/backend/internal/adapter"
	"codex-remote/backend/internal/config"
	"codex-remote/backend/internal/store"
)

func TestDevicePairingReplayAndRevoke(t *testing.T) {
	cfg := config.Config{
		AppEnv:            "test",
		BindAddr:          "127.0.0.1:7681",
		AllowedWorkspaces: []string{t.TempDir()},
		ApprovalStrict:    true,
		DeviceToken:       "host-bootstrap-token",
	}
	st, err := store.Open("")
	if err != nil {
		t.Fatalf("store.Open: %v", err)
	}
	srv := New(cfg, st, adapter.NewTmuxAdapter("nonexistent"), nil)

	call := func(method, path, token string, body any) *httptest.ResponseRecorder {
		t.Helper()
		var buf bytes.Buffer
		if body != nil {
			_ = json.NewEncoder(&buf).Encode(body)
		}
		req := httptest.NewRequest(method, path, &buf)
		if token != "" {
			req.Header.Set("Authorization", "Bearer "+token)
		}
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		srv.ServeHTTP(rec, req)
		return rec
	}

	// 1. Start pairing with host token.
	rec := call(http.MethodPost, "/api/pairing/start", "host-bootstrap-token", nil)
	if rec.Code != http.StatusCreated {
		t.Fatalf("pairing/start status=%d body=%s", rec.Code, rec.Body.String())
	}
	var started struct {
		Code string `json:"code"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &started)
	if len(started.Code) != 7 {
		t.Fatalf("unexpected pairing code: %q", started.Code)
	}

	// 2. Claim pairing code from mobile (no auth header needed) -> returns device token.
	rec = call(http.MethodPost, "/api/pairing/claim", "", map[string]string{
		"code":     started.Code,
		"name":     "iPhone 16 Pro",
		"platform": "iOS",
	})
	if rec.Code != http.StatusCreated {
		t.Fatalf("pairing/claim status=%d body=%s", rec.Code, rec.Body.String())
	}
	var claimed struct {
		Device struct {
			ID string `json:"id"`
		} `json:"device"`
		Token string `json:"token"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &claimed)
	if claimed.Token == "" || claimed.Device.ID == "" {
		t.Fatalf("expected non-empty token and device id: %+v", claimed)
	}

	// 3. Replay of same one-time code MUST be rejected with 401.
	rec = call(http.MethodPost, "/api/pairing/claim", "", map[string]string{
		"code": started.Code, "name": "Attacker",
	})
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 on replayed pairing code, got %d", rec.Code)
	}

	// 4. Paired device token works on protected API.
	rec = call(http.MethodGet, "/api/sessions", claimed.Token, nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 with paired device token, got %d", rec.Code)
	}

	// 5. Active device cannot be deleted before revoking (409).
	rec = call(http.MethodDelete, "/api/devices/"+claimed.Device.ID, "host-bootstrap-token", nil)
	if rec.Code != http.StatusConflict {
		t.Fatalf("expected 409 deleting active device, got %d", rec.Code)
	}

	// 6. Revoke device -> token must immediately fail with 401.
	rec = call(http.MethodPost, "/api/devices/"+claimed.Device.ID+"/revoke", "host-bootstrap-token", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("revoke status=%d body=%s", rec.Code, rec.Body.String())
	}
	rec = call(http.MethodGet, "/api/sessions", claimed.Token, nil)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 after device revocation, got %d", rec.Code)
	}

	// 7. Revoked device can be deleted (200) and disappears from list.
	rec = call(http.MethodDelete, "/api/devices/"+claimed.Device.ID, "host-bootstrap-token", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("delete revoked device status=%d body=%s", rec.Code, rec.Body.String())
	}
	rec = call(http.MethodGet, "/api/devices", "host-bootstrap-token", nil)
	if bytes.Contains(rec.Body.Bytes(), []byte(claimed.Device.ID)) {
		t.Fatalf("expected deleted device to be absent from list: %s", rec.Body.String())
	}
}
