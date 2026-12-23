package server

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"codex-remote/backend/internal/config"
	"codex-remote/backend/internal/model"
	"codex-remote/backend/internal/store"
)

func TestSessionRuntimeTelemetry(t *testing.T) {
	cfg := config.Config{
		AppEnv:            "test",
		BindAddr:          "127.0.0.1:7681",
		AllowedWorkspaces: []string{t.TempDir()},
		ApprovalStrict:    true,
		DeviceToken:       "test-token",
	}
	st, err := store.Open("")
	if err != nil {
		t.Fatalf("store.Open: %v", err)
	}
	srv := New(cfg, st, nil, nil)
	sess, _, err := srv.store.UpsertSession(model.Session{
		ID:      "codex_thr_1",
		Agent:   "codex",
		Project: "codex-remote",
		Title:   "Runtime test",
		Branch:  "main",
		State:   "running",
	})
	if err != nil {
		t.Fatalf("upsert session: %v", err)
	}
	srv.bindSessionThread(sess.ID, "thr_1")

	// 1. Subagent starts
	srv.HandleCodexNotification("item/started", json.RawMessage(`{
		"threadId": "thr_1",
		"item": {"id": "sub_1", "type": "collabAgentToolCall", "nickname": "CodeReviewer", "prompt": "Audit backend auth"}
	}`))

	// 2. MCP tool starts & completes
	srv.HandleCodexNotification("item/started", json.RawMessage(`{
		"threadId": "thr_1",
		"item": {"id": "mcp_1", "type": "mcpToolCall", "server": "chrome-devtools", "tool": "take_screenshot"}
	}`))
	srv.HandleCodexNotification("item/completed", json.RawMessage(`{
		"threadId": "thr_1",
		"item": {"id": "mcp_1", "type": "mcpToolCall", "server": "chrome-devtools", "tool": "take_screenshot", "status": "completed"}
	}`))

	// 3. Skill read via SKILL.md
	srv.HandleCodexNotification("item/completed", json.RawMessage(`{
		"threadId": "thr_1",
		"item": {"id": "cmd_1", "type": "commandExecution", "command": "cat /Users/k7/.agents/skills/lark-doc/SKILL.md"}
	}`))

	req := httptest.NewRequest(http.MethodGet, "/api/sessions/codex_thr_1/runtime", nil)
	req.Header.Set("Authorization", "Bearer test-token")
	rec := httptest.NewRecorder()
	srv.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d: %s", rec.Code, rec.Body.String())
	}

	var rt model.SessionRuntime
	if err := json.Unmarshal(rec.Body.Bytes(), &rt); err != nil {
		t.Fatalf("unmarshal runtime: %v", err)
	}
	if len(rt.Subagents) != 1 || rt.Subagents[0].Name != "CodeReviewer" || rt.Subagents[0].Status != "running" {
		t.Fatalf("unexpected subagents: %+v", rt.Subagents)
	}
	if len(rt.MCPCalls) != 1 || rt.MCPCalls[0].Server != "chrome-devtools" || rt.MCPCalls[0].Name != "take_screenshot" || rt.MCPCalls[0].Status != "completed" {
		t.Fatalf("unexpected mcpCalls: %+v", rt.MCPCalls)
	}
	if len(rt.SkillCalls) != 1 || rt.SkillCalls[0].Name != "lark-doc" {
		t.Fatalf("unexpected skillCalls: %+v", rt.SkillCalls)
	}

	// 4. Turn completes -> running subagent transitions to completed
	srv.HandleCodexNotification("turn/completed", json.RawMessage(`{"threadId": "thr_1"}`))
	after := srv.getSessionRuntime(sess.ID)
	if after.Subagents[0].Status != "completed" {
		t.Fatalf("expected subagent completed after turn/completed, got %s", after.Subagents[0].Status)
	}
}
