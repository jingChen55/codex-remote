package server

import (
	"bytes"
	"context"
	"encoding/json"
	"log"
	"net/http"
	"os/exec"
	"strconv"
	"strings"
	"time"

	"codex-remote/backend/internal/adapter"
	"codex-remote/backend/internal/model"
)

type codexPendingApproval struct {
	RPCID       json.RawMessage
	Method      string
	Permissions json.RawMessage
}

func (s *Server) resolveCodexPermission(mode string) (approvalPolicy string, threadSandbox string, turnSandbox map[string]any) {
	switch mode {
	case "read_only":
		return "untrusted", "read-only", map[string]any{"type": "readOnly"}
	case "full_access":
		return "never", "danger-full-access", map[string]any{"type": "dangerFullAccess"}
	case "workspace_write":
		return "on-request", "workspace-write", map[string]any{"type": "workspaceWrite"}
	default:
		if s.isStrictApproval() {
			return "on-request", "workspace-write", map[string]any{"type": "workspaceWrite"}
		}
		return "never", "workspace-write", map[string]any{"type": "workspaceWrite"}
	}
}

func (s *Server) resolveThreadID(sessionID string) string {
	if strings.HasPrefix(sessionID, "codex_") {
		return strings.TrimPrefix(sessionID, "codex_")
	}
	s.codexMu.Lock()
	defer s.codexMu.Unlock()
	return s.sessionToThread[sessionID]
}

func (s *Server) bindSessionThread(sessionID, threadID string) {
	s.codexMu.Lock()
	defer s.codexMu.Unlock()
	s.sessionToThread[sessionID] = threadID
	s.threadToSession[threadID] = sessionID
}

func (s *Server) resolveSessionID(threadID string) string {
	s.codexMu.Lock()
	sid := s.threadToSession[threadID]
	s.codexMu.Unlock()
	if sid != "" {
		return sid
	}
	candidate := "codex_" + threadID
	if _, ok := s.store.GetSession(candidate); ok {
		return candidate
	}
	return ""
}

// hydrateCodexHistory lazily loads real turns from codex app-server for synced codex_* sessions.
func (s *Server) hydrateCodexHistory(ctx context.Context, sessionID string) {
	if s.codex == nil || len(s.store.ListMessages(sessionID)) > 0 {
		return
	}
	threadID := s.resolveThreadID(sessionID)
	if threadID == "" {
		return
	}
	client, _, err := s.codex.EnsureStarted(ctx)
	if err != nil {
		return
	}
	raw, err := client.ReadThread(ctx, threadID)
	if err != nil {
		return
	}

	var parsed struct {
		Thread struct {
			Turns []struct {
				Items []json.RawMessage `json:"items"`
			} `json:"turns"`
		} `json:"thread"`
	}
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return
	}

	// Import up to the most recent 20 user/assistant text items so mobile loads fast,
	// while also extracting historical subagent / MCP / Skill usage for the control panel.
	var extracted []model.Message
	for _, turn := range parsed.Thread.Turns {
		for _, rawItem := range turn.Items {
			s.recordCodexItem(sessionID, rawItem, true, false)

			var item struct {
				ID      string `json:"id"`
				Type    string `json:"type"`
				Text    string `json:"text"`
				Content []struct {
					Type string `json:"type"`
					Text string `json:"text"`
				} `json:"content"`
				StartedAtMs int64 `json:"startedAtMs"`
			}
			if json.Unmarshal(rawItem, &item) != nil {
				continue
			}
			switch item.Type {
			case "userMessage":
				var parts []string
				for _, c := range item.Content {
					if t := strings.TrimSpace(c.Text); t != "" {
						parts = append(parts, t)
					}
				}
				if len(parts) > 0 {
					extracted = append(extracted, model.Message{
						ID:        "hist_" + item.ID,
						SessionID: sessionID,
						Role:      "user",
						Kind:      "text",
						Content:   strings.Join(parts, "\n"),
						CreatedAt: item.StartedAtMs,
					})
				}
			case "agentMessage":
				text := strings.TrimSpace(item.Text)
				if text == "" {
					var parts []string
					for _, c := range item.Content {
						if t := strings.TrimSpace(c.Text); t != "" {
							parts = append(parts, t)
						}
					}
					text = strings.Join(parts, "\n")
				}
				if text != "" {
					extracted = append(extracted, model.Message{
						ID:        "hist_" + item.ID,
						SessionID: sessionID,
						Role:      "assistant",
						Kind:      "text",
						Content:   text,
						CreatedAt: item.StartedAtMs,
					})
				}
			}
		}
	}
	if len(extracted) > 20 {
		extracted = extracted[len(extracted)-20:]
	}
	for _, msg := range extracted {
		_, _, _ = s.store.AppendMessage(msg)
	}
}

// dispatchToCodex sends a user message to the real host codex app-server asynchronously.
func (s *Server) dispatchToCodex(sess model.Session, content string) {
	if s.codex == nil || sess.Agent != "codex" || strings.TrimSpace(content) == "" {
		return
	}

	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()

		client, _, err := s.codex.EnsureStarted(ctx)
		if err != nil {
			log.Printf("[agentd] codex bridge unavailable: %v", err)
			s.emitCodexError(sess.ID, "Codex 桥接不可用："+err.Error())
			return
		}

		approvalPolicy, threadSandbox, turnSandbox := s.resolveCodexPermission(sess.PermissionMode)
		threadID := s.resolveThreadID(sess.ID)
		if threadID == "" {
			cwd := sess.Cwd
			if cwd == "" && len(s.cfg.AllowedWorkspaces) > 0 {
				cwd = s.cfg.AllowedWorkspaces[0]
			}
			rawThread, err := client.StartThread(ctx, cwd, sess.Model, sess.ReasoningEffort, approvalPolicy, threadSandbox)
			if err != nil {
				log.Printf("[agentd] codex thread/start failed: %v", err)
				s.emitCodexError(sess.ID, "启动 Codex 会话失败："+err.Error())
				return
			}
			var resp struct {
				Thread struct {
					ID string `json:"id"`
				} `json:"thread"`
				ID string `json:"id"`
			}
			if err := json.Unmarshal(rawThread, &resp); err == nil {
				threadID = resp.Thread.ID
				if threadID == "" {
					threadID = resp.ID
				}
			}
			if threadID == "" {
				s.emitCodexError(sess.ID, "启动 Codex 会话失败：未返回 threadId")
				return
			}
			s.bindSessionThread(sess.ID, threadID)
			s.codexMu.Lock()
			s.loadedThreads[threadID] = true
			s.codexMu.Unlock()
		} else {
			s.codexMu.Lock()
			loaded := s.loadedThreads[threadID]
			s.codexMu.Unlock()
			if !loaded {
				if _, rerr := client.ResumeThread(ctx, threadID); rerr != nil {
					log.Printf("[agentd] codex thread/resume failed: %v", rerr)
					s.emitCodexError(sess.ID, "加载历史 Codex 会话失败："+rerr.Error())
					return
				}
				s.bindSessionThread(sess.ID, threadID)
				s.codexMu.Lock()
				s.loadedThreads[threadID] = true
				s.codexMu.Unlock()
			}
		}

		if updated, env, err := s.store.UpdateSessionConfig(sess.ID, "", "", "running"); err == nil {
			_ = updated
			s.BroadcastEvent(env)
		}

		skillInputs := s.resolveSkillsForContent(ctx, client, content)
		if len(skillInputs) > 0 {
			for _, sk := range skillInputs {
				rawItem, _ := json.Marshal(map[string]any{
					"id":   "skill_req_" + sk.Name,
					"type": "skill",
					"name": sk.Name,
				})
				s.recordCodexItem(sess.ID, rawItem, false, true)
			}
		}

		rawTurn, err := client.StartTurn(ctx, threadID, content, sess.Model, sess.ReasoningEffort, approvalPolicy, turnSandbox, skillInputs...)
		if err != nil && strings.Contains(err.Error(), "thread not found") {
			if _, rerr := client.ResumeThread(ctx, threadID); rerr == nil {
				rawTurn, err = client.StartTurn(ctx, threadID, content, sess.Model, sess.ReasoningEffort, approvalPolicy, turnSandbox, skillInputs...)
			}
		}
		if err != nil {
			log.Printf("[agentd] codex turn/start failed: %v", err)
			if _, env, uerr := s.store.UpdateSessionConfig(sess.ID, "", "", "idle"); uerr == nil {
				s.BroadcastEvent(env)
			}
			s.emitCodexError(sess.ID, "发送给 Codex 失败："+err.Error())
			return
		}

		var turnResp struct {
			Turn struct {
				ID string `json:"id"`
			} `json:"turn"`
		}
		if json.Unmarshal(rawTurn, &turnResp) == nil && turnResp.Turn.ID != "" {
			s.codexMu.Lock()
			s.activeTurns[sess.ID] = turnResp.Turn.ID
			s.codexMu.Unlock()
		}
	}()
}

// interruptCodexIfRunning cancels the active Codex turn when user clicks Stop.
func (s *Server) interruptCodexIfRunning(sessionID string) {
	if s.codex == nil {
		return
	}
	threadID := s.resolveThreadID(sessionID)
	s.codexMu.Lock()
	turnID := s.activeTurns[sessionID]
	delete(s.activeTurns, sessionID)
	s.codexMu.Unlock()
	if threadID == "" {
		return
	}
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		client, _, err := s.codex.EnsureStarted(ctx)
		if err != nil {
			return
		}
		_, _ = client.InterruptTurn(ctx, threadID, turnID)
	}()
}

// HandleCodexNotification translates real codex app-server streaming events into store updates + WS broadcasts.
func (s *Server) HandleCodexNotification(method string, params json.RawMessage) {
	switch method {
	case "turn/started":
		var p struct {
			ThreadID string `json:"threadId"`
		}
		if json.Unmarshal(params, &p) != nil || p.ThreadID == "" {
			return
		}
		if sid := s.resolveSessionID(p.ThreadID); sid != "" {
			s.broadcastActivity(sid, "正在思考…")
		}

	case "item/started":
		var p struct {
			ThreadID string          `json:"threadId"`
			Item     json.RawMessage `json:"item"`
		}
		if json.Unmarshal(params, &p) != nil || p.ThreadID == "" {
			return
		}
		if sid := s.resolveSessionID(p.ThreadID); sid != "" {
			s.recordCodexItem(sid, p.Item, false, true)
			var meta struct {
				Type   string `json:"type"`
				Server string `json:"server"`
				Tool   string `json:"tool"`
				Name   string `json:"name"`
			}
			if json.Unmarshal(p.Item, &meta) == nil {
				if label := describeItemActivity(meta.Type, meta.Server, meta.Tool, meta.Name); label != "" {
					s.broadcastActivity(sid, label)
				}
			}
		}

	case "item/commandExecution/outputDelta":
		var p struct {
			ThreadID string `json:"threadId"`
			ItemID   string `json:"itemId"`
			Delta    string `json:"delta"`
		}
		if json.Unmarshal(params, &p) != nil || p.Delta == "" {
			return
		}
		if sid := s.resolveSessionID(p.ThreadID); sid != "" {
			s.appendStepDelta(sid, p.ItemID, "command", "执行终端命令", p.Delta)
		}

	case "item/reasoning/summaryTextDelta", "item/reasoning/textDelta":
		var p struct {
			ThreadID string `json:"threadId"`
			ItemID   string `json:"itemId"`
			Delta    string `json:"delta"`
		}
		if json.Unmarshal(params, &p) != nil || p.Delta == "" {
			return
		}
		if sid := s.resolveSessionID(p.ThreadID); sid != "" {
			s.appendStepDelta(sid, p.ItemID, "reasoning", "思考过程", p.Delta)
		}

	case "item/fileChange/outputDelta":
		var p struct {
			ThreadID string `json:"threadId"`
			ItemID   string `json:"itemId"`
			Delta    string `json:"delta"`
		}
		if json.Unmarshal(params, &p) != nil || p.Delta == "" {
			return
		}
		if sid := s.resolveSessionID(p.ThreadID); sid != "" {
			s.appendStepDelta(sid, p.ItemID, "file", "修改代码文件", p.Delta)
		}

	case "item/plan/delta":
		var p struct {
			ThreadID string `json:"threadId"`
			ItemID   string `json:"itemId"`
			Delta    string `json:"delta"`
		}
		if json.Unmarshal(params, &p) != nil || p.Delta == "" {
			return
		}
		if sid := s.resolveSessionID(p.ThreadID); sid != "" {
			s.appendStepDelta(sid, p.ItemID, "plan", "执行计划", p.Delta)
		}

	case "item/mcpToolCall/progress":
		var p struct {
			ThreadID string `json:"threadId"`
			ItemID   string `json:"itemId"`
			Message  string `json:"message"`
		}
		if json.Unmarshal(params, &p) != nil || p.Message == "" {
			return
		}
		if sid := s.resolveSessionID(p.ThreadID); sid != "" {
			s.appendStepDelta(sid, p.ItemID, "mcp", "MCP 工具调用", p.Message+"\n")
			s.broadcastActivity(sid, "MCP："+truncateText(p.Message, 48))
		}

	case "item/agentMessage/delta", "turn/delta":
		var p struct {
			ThreadID string `json:"threadId"`
			ItemID   string `json:"itemId"`
			Delta    string `json:"delta"`
		}
		if json.Unmarshal(params, &p) != nil || p.Delta == "" {
			return
		}
		sid := s.resolveSessionID(p.ThreadID)
		if sid == "" {
			return
		}
		s.BroadcastEvent(model.Envelope{
			V:         1,
			Type:      "event",
			Seq:       s.store.CurrentSeq() + 1,
			SessionID: sid,
			Payload: model.EventData{
				Kind: "message.delta",
				Data: map[string]string{
					"sessionId": sid,
					"itemId":    p.ItemID,
					"delta":     p.Delta,
				},
			},
			TS: time.Now().UnixMilli(),
		})

	case "item/completed":
		var rawP struct {
			ThreadID string          `json:"threadId"`
			Item     json.RawMessage `json:"item"`
		}
		if json.Unmarshal(params, &rawP) != nil || rawP.ThreadID == "" {
			return
		}
		sid := s.resolveSessionID(rawP.ThreadID)
		if sid == "" {
			return
		}
		s.recordCodexItem(sid, rawP.Item, true, true)

		var item struct {
			ID      string `json:"id"`
			Type    string `json:"type"`
			Text    string `json:"text"`
			Content []struct {
				Text string `json:"text"`
			} `json:"content"`
		}
		if json.Unmarshal(rawP.Item, &item) != nil || item.Type != "agentMessage" {
			return
		}
		text := strings.TrimSpace(item.Text)
		if text == "" {
			var parts []string
			for _, c := range item.Content {
				if t := strings.TrimSpace(c.Text); t != "" {
					parts = append(parts, t)
				}
			}
			text = strings.Join(parts, "\n")
		}
		if text == "" {
			return
		}
		msgID := "codex_msg_" + item.ID
		if item.ID == "" {
			msgID = newID("msg")
		}
		if _, env, err := s.store.AppendMessage(model.Message{
			ID:        msgID,
			SessionID: sid,
			Role:      "assistant",
			Kind:      "text",
			Agent:     "codex",
			Content:   text,
		}); err == nil {
			s.BroadcastEvent(env)
		}

	case "turn/completed":
		var p struct {
			ThreadID string `json:"threadId"`
		}
		if json.Unmarshal(params, &p) != nil || p.ThreadID == "" {
			return
		}
		sid := s.resolveSessionID(p.ThreadID)
		if sid == "" {
			return
		}
		s.codexMu.Lock()
		delete(s.activeTurns, sid)
		s.codexMu.Unlock()
		s.finishSessionRuntime(sid)
		if _, env, err := s.store.UpdateSessionConfig(sid, "", "", "idle"); err == nil {
			s.BroadcastEvent(env)
		}
	}
}

// HandleCodexServerRequest intercepts real server-initiated approval prompts from codex app-server,
// persists them as pending Approvals, and broadcasts them to mobile/desktop clients in real time.
func (s *Server) HandleCodexServerRequest(id json.RawMessage, method string, params json.RawMessage) {
	var (
		threadID    string
		kind        = "command"
		command     string
		targetPath  string
		reason      string
		risk        = "high"
		permissions json.RawMessage
	)

	switch method {
	case "item/commandExecution/requestApproval":
		var p struct {
			ThreadID string `json:"threadId"`
			Command  string `json:"command"`
			Cwd      string `json:"cwd"`
			Reason   string `json:"reason"`
		}
		if json.Unmarshal(params, &p) != nil {
			return
		}
		threadID = p.ThreadID
		kind = "command"
		command = strings.TrimSpace(p.Command)
		targetPath = strings.TrimSpace(p.Cwd)
		reason = strings.TrimSpace(p.Reason)
		if reason == "" {
			reason = "Codex 请求执行终端命令"
		}
		verdict := s.policy.EvaluateCommand(command)
		risk = verdict.Risk

	case "item/fileChange/requestApproval":
		var p struct {
			ThreadID  string `json:"threadId"`
			GrantRoot string `json:"grantRoot"`
			Reason    string `json:"reason"`
		}
		if json.Unmarshal(params, &p) != nil {
			return
		}
		threadID = p.ThreadID
		kind = "file_write"
		targetPath = strings.TrimSpace(p.GrantRoot)
		if targetPath == "" {
			targetPath = "工作区文件修改"
		}
		reason = strings.TrimSpace(p.Reason)
		if reason == "" {
			reason = "Codex 请求修改工作区文件"
		}
		risk = "medium"

	case "item/permissions/requestApproval":
		var p struct {
			ThreadID    string          `json:"threadId"`
			Cwd         string          `json:"cwd"`
			Reason      string          `json:"reason"`
			Permissions json.RawMessage `json:"permissions"`
		}
		if json.Unmarshal(params, &p) != nil {
			return
		}
		threadID = p.ThreadID
		kind = "file_write"
		targetPath = strings.TrimSpace(p.Cwd)
		permissions = append(json.RawMessage(nil), p.Permissions...)
		reason = strings.TrimSpace(p.Reason)
		if reason == "" {
			reason = "Codex 请求额外文件系统或网络权限"
		}
		risk = "high"

	case "execCommandApproval":
		var p struct {
			ConversationID string   `json:"conversationId"`
			Command        []string `json:"command"`
			Cwd            string   `json:"cwd"`
			Reason         string   `json:"reason"`
		}
		if json.Unmarshal(params, &p) != nil {
			return
		}
		threadID = p.ConversationID
		kind = "command"
		command = strings.Join(p.Command, " ")
		targetPath = strings.TrimSpace(p.Cwd)
		reason = strings.TrimSpace(p.Reason)
		if reason == "" {
			reason = "Codex 请求执行终端命令"
		}
		risk = s.policy.EvaluateCommand(command).Risk

	case "applyPatchApproval":
		var p struct {
			ConversationID string                     `json:"conversationId"`
			FileChanges    map[string]json.RawMessage `json:"fileChanges"`
			GrantRoot      string                     `json:"grantRoot"`
			Reason         string                     `json:"reason"`
		}
		if json.Unmarshal(params, &p) != nil {
			return
		}
		threadID = p.ConversationID
		kind = "file_write"
		if len(p.FileChanges) > 0 {
			paths := make([]string, 0, len(p.FileChanges))
			for fp := range p.FileChanges {
				paths = append(paths, fp)
			}
			targetPath = strings.Join(paths, ", ")
		} else {
			targetPath = strings.TrimSpace(p.GrantRoot)
		}
		reason = strings.TrimSpace(p.Reason)
		if reason == "" {
			reason = "Codex 请求写入补丁变更"
		}
		risk = "medium"

	default:
		log.Printf("[agentd] ignoring unsupported codex server request: %s", method)
		return
	}

	sid := s.resolveSessionID(threadID)
	if sid == "" {
		// Fallback to any active session or thread-keyed session so approval is never lost.
		sid = "codex_" + threadID
	}

	ap, env, created, err := s.store.CreateApproval(model.Approval{
		ID:         newID("apr"),
		SessionID:  sid,
		Kind:       kind,
		Command:    command,
		TargetPath: targetPath,
		Reason:     reason,
		Risk:       risk,
		State:      "pending",
		RequestID:  "codex_rpc_" + strconv.FormatInt(time.Now().UnixNano(), 10) + "_" + string(id),
	})
	if err != nil {
		log.Printf("[agentd] failed to store codex approval request: %v", err)
		return
	}

	s.codexMu.Lock()
	s.codexApprovals[ap.ID] = codexPendingApproval{
		RPCID:       id,
		Method:      method,
		Permissions: permissions,
	}
	s.codexMu.Unlock()

	if created {
		s.BroadcastEvent(env)
	}
	if _, sessEnv, uerr := s.store.UpdateSessionConfig(sid, "", "", "approval"); uerr == nil {
		s.BroadcastEvent(sessEnv)
	}
	s.broadcastActivity(sid, "等待手机/桌面审批…")
}

// respondCodexApproval forwards the user's approve/reject decision back to codex app-server.
func (s *Server) respondCodexApproval(approvalID, decision string) {
	s.codexMu.Lock()
	pending, ok := s.codexApprovals[approvalID]
	if ok {
		delete(s.codexApprovals, approvalID)
	}
	s.codexMu.Unlock()
	if !ok || s.codex == nil {
		return
	}

	approved := decision == "approved"
	var result any
	switch pending.Method {
	case "item/commandExecution/requestApproval", "item/fileChange/requestApproval":
		if approved {
			result = map[string]any{"decision": "accept"}
		} else {
			result = map[string]any{"decision": "decline"}
		}
	case "item/permissions/requestApproval":
		if approved && len(pending.Permissions) > 0 {
			result = map[string]any{
				"permissions": pending.Permissions,
				"scope":       "turn",
			}
		} else {
			result = map[string]any{
				"permissions": map[string]any{},
				"scope":       "turn",
			}
		}
	case "execCommandApproval", "applyPatchApproval":
		if approved {
			result = map[string]any{"decision": "approved"}
		} else {
			result = map[string]any{"decision": "abort"}
		}
	default:
		return
	}

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	client, _, err := s.codex.EnsureStarted(ctx)
	if err != nil {
		log.Printf("[agentd] failed to resolve codex client for approval %s: %v", approvalID, err)
		return
	}
	if err := client.Respond(pending.RPCID, result); err != nil {
		log.Printf("[agentd] failed to send approval response for %s: %v", approvalID, err)
	}
}

func (s *Server) resolveSkillsForContent(ctx context.Context, client *adapter.CodexClient, content string) []adapter.SkillInput {
	matches := skillMentionRe.FindAllStringSubmatch(content, -1)
	if len(matches) == 0 {
		return nil
	}
	wanted := make(map[string]struct{}, len(matches))
	for _, m := range matches {
		if len(m) > 1 && m[1] != "" {
			wanted[strings.ToLower(m[1])] = struct{}{}
		}
	}
	if len(wanted) == 0 {
		return nil
	}
	raw, err := client.ListSkills(ctx)
	if err != nil {
		return nil
	}
	var parsed struct {
		Data []struct {
			Skills []struct {
				Name    string `json:"name"`
				Path    string `json:"path"`
				Enabled *bool  `json:"enabled"`
			} `json:"skills"`
		} `json:"data"`
	}
	if json.Unmarshal(raw, &parsed) != nil {
		return nil
	}
	var out []adapter.SkillInput
	seen := make(map[string]struct{})
	for _, grp := range parsed.Data {
		for _, sk := range grp.Skills {
			if sk.Name == "" || sk.Path == "" {
				continue
			}
			key := strings.ToLower(sk.Name)
			if _, ok := wanted[key]; !ok {
				continue
			}
			if _, dup := seen[key]; dup {
				continue
			}
			seen[key] = struct{}{}
			out = append(out, adapter.SkillInput{Name: sk.Name, Path: sk.Path})
		}
	}
	return out
}

func (s *Server) emitCodexError(sessionID, msg string) {
	if _, env, err := s.store.AppendMessage(model.Message{
		ID:        newID("err"),
		SessionID: sessionID,
		Role:      "assistant",
		Kind:      "text",
		Content:   "⚠ " + msg,
	}); err == nil {
		s.BroadcastEvent(env)
	}
}

func (s *Server) broadcastActivity(sessionID, label string) {
	s.BroadcastEvent(model.Envelope{
		V:         1,
		Type:      "event",
		Seq:       s.store.CurrentSeq() + 1,
		SessionID: sessionID,
		Payload: model.EventData{
			Kind: "session.activity",
			Data: map[string]string{
				"sessionId": sessionID,
				"label":     label,
			},
		},
		TS: time.Now().UnixMilli(),
	})
}

func describeItemActivity(itemType, serverName, toolName, name string) string {
	switch itemType {
	case "reasoning":
		return "正在深度思考…"
	case "commandExecution":
		return "正在执行终端命令…"
	case "fileChange":
		return "正在修改代码文件…"
	case "mcpToolCall":
		if serverName != "" && toolName != "" {
			return "正在调用 MCP：" + serverName + " / " + toolName
		}
		if toolName != "" {
			return "正在调用 MCP：" + toolName
		}
		return "正在调用 MCP 工具…"
	case "collabAgentToolCall", "subagent", "agentCall", "spawnAgent":
		target := name
		if target == "" {
			target = toolName
		}
		if target != "" {
			return "子 Agent 运行中：" + target
		}
		return "正在调度子 Agent…"
	case "skill", "skillInvocation":
		if name != "" {
			return "正在使用技能：" + name
		}
		return "正在加载技能…"
	case "agentMessage":
		return "正在生成回复…"
	default:
		return ""
	}
}

// handleCodexMCP returns real host MCP server statuses from codex app-server.
func (s *Server) handleCodexMCP(w http.ResponseWriter, r *http.Request) {
	if s.codex == nil {
		writeError(w, http.StatusServiceUnavailable, "codex_unconfigured", "codex bridge is not configured")
		return
	}
	client, _, err := s.codex.EnsureStarted(r.Context())
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, "codex_unavailable", err.Error())
		return
	}
	raw, err := client.ListMCPServers(r.Context())
	if err != nil {
		writeError(w, http.StatusBadGateway, "codex_rpc_error", err.Error())
		return
	}

	var parsed struct {
		Data []struct {
			Name       string         `json:"name"`
			AuthStatus string         `json:"authStatus"`
			ToolsError string         `json:"toolsError"`
			Tools      map[string]any `json:"tools"`
			ServerInfo *struct {
				Version string `json:"version"`
			} `json:"serverInfo"`
		} `json:"data"`
	}
	if err := json.Unmarshal(raw, &parsed); err != nil {
		writeError(w, http.StatusBadGateway, "codex_parse_error", err.Error())
		return
	}

	type mcpSummary struct {
		Name       string `json:"name"`
		Status     string `json:"status"` // "running" | "error" | "auth_required"
		ToolsCount int    `json:"toolsCount"`
		Error      string `json:"error,omitempty"`
		AuthStatus string `json:"authStatus"`
		Version    string `json:"version,omitempty"`
	}
	out := make([]mcpSummary, 0, len(parsed.Data))
	for _, m := range parsed.Data {
		status := "running"
		if m.ToolsError != "" {
			status = "error"
		} else if m.AuthStatus == "notLoggedIn" {
			status = "auth_required"
		}
		ver := ""
		if m.ServerInfo != nil {
			ver = m.ServerInfo.Version
		}
		out = append(out, mcpSummary{
			Name:       m.Name,
			Status:     status,
			ToolsCount: len(m.Tools),
			Error:      m.ToolsError,
			AuthStatus: m.AuthStatus,
			Version:    ver,
		})
	}
	writeJSON(w, http.StatusOK, map[string]any{"servers": out})
}

// handleCodexMCPReload triggers real config/mcpServer/reload on the host codex app-server.
func (s *Server) handleCodexMCPReload(w http.ResponseWriter, r *http.Request) {
	if s.codex == nil {
		writeError(w, http.StatusServiceUnavailable, "codex_unconfigured", "codex bridge is not configured")
		return
	}
	client, _, err := s.codex.EnsureStarted(r.Context())
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, "codex_unavailable", err.Error())
		return
	}
	if _, err := client.ReloadMCPServers(r.Context()); err != nil {
		writeError(w, http.StatusBadGateway, "codex_rpc_error", err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"reloaded": true})
}

// handleSessionDiff returns real read-only git diff files for a session's allowed workspace cwd.
func (s *Server) handleSessionDiff(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	sess, ok := s.store.GetSession(id)
	if !ok {
		writeError(w, http.StatusNotFound, "session_not_found", "session does not exist")
		return
	}
	cwd := sess.Cwd
	if cwd == "" && len(s.cfg.AllowedWorkspaces) > 0 {
		cwd = s.cfg.AllowedWorkspaces[0]
	}
	if _, err := s.policy.EvaluateFileWrite(cwd); err != nil {
		writeError(w, http.StatusForbidden, "outside_workspace", "session cwd is outside allowed workspaces")
		return
	}

	ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
	defer cancel()

	numstatCmd := exec.CommandContext(ctx, "git", "-C", cwd, "diff", "--numstat")
	var numOut bytes.Buffer
	numstatCmd.Stdout = &numOut
	if err := numstatCmd.Run(); err != nil {
		writeJSON(w, http.StatusOK, map[string]any{"cwd": cwd, "files": []any{}})
		return
	}

	type diffFile struct {
		Path      string `json:"path"`
		Additions int    `json:"additions"`
		Deletions int    `json:"deletions"`
		Patch     string `json:"patch"`
	}
	var files []diffFile
	for _, line := range strings.Split(strings.TrimSpace(numOut.String()), "\n") {
		if line == "" {
			continue
		}
		parts := strings.Split(line, "\t")
		if len(parts) < 3 {
			continue
		}
		add, _ := strconv.Atoi(parts[0])
		del, _ := strconv.Atoi(parts[1])
		fpath := parts[2]

		patchCmd := exec.CommandContext(ctx, "git", "-C", cwd, "diff", "--", fpath)
		var patchOut bytes.Buffer
		patchCmd.Stdout = &patchOut
		_ = patchCmd.Run()
		patch := patchOut.String()
		if len(patch) > 16*1024 {
			patch = patch[:16*1024] + "\n... (truncated)"
		}
		files = append(files, diffFile{
			Path:      fpath,
			Additions: add,
			Deletions: del,
			Patch:     patch,
		})
		if len(files) >= 20 {
			break
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"cwd": cwd, "files": files})
}

// handleForkSession forks an existing session (and its underlying Codex thread when present)
// up to an optional message ID so users can branch a conversation from any point.
func (s *Server) handleForkSession(w http.ResponseWriter, r *http.Request) {
	srcID := r.PathValue("id")
	src, ok := s.store.GetSession(srcID)
	if !ok {
		writeError(w, http.StatusNotFound, "session_not_found", "session does not exist")
		return
	}

	var req struct {
		UpToMessageID string `json:"upToMessageId"`
		Title         string `json:"title"`
	}
	_ = decodeJSONBody(w, r, &req)

	newTitle := strings.TrimSpace(req.Title)
	if newTitle == "" {
		base := strings.TrimSuffix(src.Title, " (分叉)")
		newTitle = base + " (分叉)"
	}

	newSessID := newID("sess")
	var forkedThreadID string

	if s.codex != nil && src.Agent == "codex" {
		if srcThreadID := s.resolveThreadID(srcID); srcThreadID != "" {
			ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
			defer cancel()
			if client, _, err := s.codex.EnsureStarted(ctx); err == nil {
				approvalPolicy, sandboxMode, _ := s.resolveCodexPermission(src.PermissionMode)
				if rawFork, ferr := client.ForkThread(ctx, srcThreadID, src.Cwd, src.Model, approvalPolicy, sandboxMode); ferr == nil {
					var parsed struct {
						Thread struct {
							ID string `json:"id"`
						} `json:"thread"`
						ID string `json:"id"`
					}
					if json.Unmarshal(rawFork, &parsed) == nil {
						forkedThreadID = parsed.Thread.ID
						if forkedThreadID == "" {
							forkedThreadID = parsed.ID
						}
					}
				} else {
					log.Printf("[agentd] codex thread/fork fallback for %s: %v", srcID, ferr)
				}
			}
		}
	}

	if forkedThreadID != "" {
		newSessID = "codex_" + forkedThreadID
	}

	forked, env, err := s.store.UpsertSession(model.Session{
		ID:               newSessID,
		HostID:           src.HostID,
		Agent:            src.Agent,
		Project:          src.Project,
		Cwd:              src.Cwd,
		Title:            newTitle,
		Branch:           src.Branch,
		State:            "idle",
		Model:            src.Model,
		ReasoningEffort:  src.ReasoningEffort,
		PermissionMode:   src.PermissionMode,
		ContextRemaining: src.ContextRemaining,
	})
	if err != nil {
		writeError(w, http.StatusInternalServerError, "store_error", err.Error())
		return
	}

	if forkedThreadID != "" {
		s.bindSessionThread(forked.ID, forkedThreadID)
		s.codexMu.Lock()
		s.loadedThreads[forkedThreadID] = true
		s.codexMu.Unlock()
	}

	// Copy conversation history up to the chosen message (inclusive).
	srcMsgs := s.store.ListMessages(srcID)
	for _, m := range srcMsgs {
		_, _, _ = s.store.AppendMessage(model.Message{
			ID:          newID("msg"),
			SessionID:   forked.ID,
			Role:        m.Role,
			Kind:        m.Kind,
			Device:      m.Device,
			Content:     m.Content,
			Attachments: m.Attachments,
			DiffJSON:    m.DiffJSON,
			CreatedAt:   m.CreatedAt,
		})
		if req.UpToMessageID != "" && m.ID == req.UpToMessageID {
			break
		}
	}

	s.BroadcastEvent(env)
	writeJSON(w, http.StatusCreated, forked)
}
