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

func TestAgentsCRUDAndSessionSwitchPreservesHistory(t *testing.T) {
	cfg := config.Config{
		AppEnv:            "test",
		BindAddr:          "127.0.0.1:7681",
		AllowedWorkspaces: []string{t.TempDir()},
		ApprovalStrict:    true,
	}
	st, err := store.Open("")
	if err != nil {
		t.Fatalf("store.Open: %v", err)
	}
	srv := New(cfg, st, adapter.NewTmuxAdapter("nonexistent"), nil)

	call := func(method, path string, body any) *httptest.ResponseRecorder {
		t.Helper()
		var buf bytes.Buffer
		if body != nil {
			_ = json.NewEncoder(&buf).Encode(body)
		}
		req := httptest.NewRequest(method, path, &buf)
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		srv.ServeHTTP(rec, req)
		return rec
	}

	// 1. Scan & list agents
	rec := call(http.MethodPost, "/api/agents/scan", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("scan status=%d body=%s", rec.Code, rec.Body.String())
	}

	// 2. Add a custom CLI agent (disabled initially)
	disabled := false
	rec = call(http.MethodPost, "/api/agents", map[string]any{
		"name":    "EchoBot",
		"driver":  "cli",
		"binary":  "echo",
		"args":    []string{"{prompt}"},
		"enabled": disabled,
	})
	if rec.Code != http.StatusCreated {
		t.Fatalf("create agent status=%d body=%s", rec.Code, rec.Body.String())
	}
	var custom struct {
		ID      string `json:"id"`
		Enabled bool   `json:"enabled"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &custom)
	if custom.ID == "" || custom.Enabled {
		t.Fatalf("unexpected custom agent: %+v", custom)
	}

	// 3. Create session & add an existing message
	rec = call(http.MethodPost, "/api/sessions", map[string]string{
		"title":   "多 Agent 切换测试",
		"project": "codex-remote",
		"agent":   "codex",
	})
	if rec.Code != http.StatusCreated {
		t.Fatalf("create session status=%d", rec.Code)
	}
	var sess struct {
		ID string `json:"id"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &sess)
	rec = call(http.MethodPost, "/api/sessions/"+sess.ID+"/messages", map[string]string{
		"role":    "user",
		"kind":    "text",
		"content": "第一条历史消息",
	})
	if rec.Code != http.StatusCreated {
		t.Fatalf("create msg status=%d", rec.Code)
	}

	// 4. Switching to disabled agent must be rejected (409)
	rec = call(http.MethodPatch, "/api/sessions/"+sess.ID, map[string]string{"agent": custom.ID})
	if rec.Code != http.StatusConflict {
		t.Fatalf("expected 409 switching to disabled agent, got %d", rec.Code)
	}

	// 5. Enable custom agent -> switch session agent -> messages must remain intact
	rec = call(http.MethodPatch, "/api/agents/"+custom.ID, map[string]any{"enabled": true})
	if rec.Code != http.StatusOK {
		t.Fatalf("enable agent status=%d", rec.Code)
	}
	rec = call(http.MethodPatch, "/api/sessions/"+sess.ID, map[string]string{"agent": custom.ID})
	if rec.Code != http.StatusOK {
		t.Fatalf("switch agent status=%d body=%s", rec.Code, rec.Body.String())
	}
	rec = call(http.MethodGet, "/api/sessions/"+sess.ID+"/messages", nil)
	if !bytes.Contains(rec.Body.Bytes(), []byte("第一条历史消息")) {
		t.Fatalf("chat history lost after agent switch: %s", rec.Body.String())
	}

	// 6. Built-in agent cannot be deleted (409); custom agent can be deleted (200)
	rec = call(http.MethodDelete, "/api/agents/codex", nil)
	if rec.Code != http.StatusConflict {
		t.Fatalf("expected 409 deleting built-in agent, got %d", rec.Code)
	}
	rec = call(http.MethodDelete, "/api/agents/"+custom.ID, nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("delete custom agent status=%d", rec.Code)
	}
}
