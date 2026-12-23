package server

import (
	"encoding/json"
	"net/http"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"codex-remote/backend/internal/model"
)

var (
	skillPathRe    = regexp.MustCompile(`(?i)skills/([a-z0-9._-]+)/SKILL\.md`)
	skillMentionRe = regexp.MustCompile(`\$([a-z][a-z0-9_-]{2,48})`)
)

const maxStepOutputBytes = 4096

func (s *Server) ensureRuntimeLocked(sessionID string) *model.SessionRuntime {
	rt, ok := s.runtimeBySession[sessionID]
	if !ok {
		rt = &model.SessionRuntime{
			SessionID:  sessionID,
			Subagents:  []model.SubagentRun{},
			MCPCalls:   []model.ToolInvocation{},
			SkillCalls: []model.ToolInvocation{},
			Steps:      []model.ExecutionStep{},
			UpdatedAt:  time.Now().UnixMilli(),
		}
		s.runtimeBySession[sessionID] = rt
	}
	return rt
}

func cloneRuntime(rt *model.SessionRuntime) model.SessionRuntime {
	out := model.SessionRuntime{
		SessionID:  rt.SessionID,
		Subagents:  make([]model.SubagentRun, len(rt.Subagents)),
		MCPCalls:   make([]model.ToolInvocation, len(rt.MCPCalls)),
		SkillCalls: make([]model.ToolInvocation, len(rt.SkillCalls)),
		Steps:      make([]model.ExecutionStep, len(rt.Steps)),
		UpdatedAt:  rt.UpdatedAt,
	}
	copy(out.Subagents, rt.Subagents)
	copy(out.MCPCalls, rt.MCPCalls)
	copy(out.SkillCalls, rt.SkillCalls)
	copy(out.Steps, rt.Steps)
	return out
}

func (s *Server) getSessionRuntime(sessionID string) model.SessionRuntime {
	s.runtimeMu.Lock()
	defer s.runtimeMu.Unlock()
	return cloneRuntime(s.ensureRuntimeLocked(sessionID))
}

func (s *Server) broadcastRuntime(rt model.SessionRuntime) {
	s.BroadcastEvent(model.Envelope{
		V:         1,
		Type:      "event",
		Seq:       s.store.CurrentSeq() + 1,
		SessionID: rt.SessionID,
		Payload: model.EventData{
			Kind: "session.runtime",
			Data: rt,
		},
		TS: time.Now().UnixMilli(),
	})
}

func truncateText(s string, maxLen int) string {
	s = strings.TrimSpace(s)
	runes := []rune(s)
	if len(runes) <= maxLen {
		return s
	}
	return string(runes[:maxLen]) + "…"
}

func clampStepOutput(s string) string {
	if len(s) <= maxStepOutputBytes {
		return s
	}
	return "…(已截断前面输出)\n" + s[len(s)-maxStepOutputBytes:]
}

func normalizeStatus(raw string, completed bool) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "failed", "error", "errored", "cancelled", "canceled", "declined":
		return "failed"
	case "completed", "done", "succeeded", "success":
		return "completed"
	case "inprogress", "in_progress", "running", "pending":
		if completed {
			return "completed"
		}
		return "running"
	default:
		if completed {
			return "completed"
		}
		return "running"
	}
}

func upsertSubagent(list []model.SubagentRun, item model.SubagentRun) []model.SubagentRun {
	for i := range list {
		if list[i].ID == item.ID || (item.ThreadID != "" && list[i].ThreadID == item.ThreadID) {
			if item.Name != "" {
				list[i].Name = item.Name
			}
			if item.Prompt != "" {
				list[i].Prompt = item.Prompt
			}
			if item.ThreadID != "" {
				list[i].ThreadID = item.ThreadID
			}
			list[i].Status = item.Status
			if item.CompletedAt > 0 {
				list[i].CompletedAt = item.CompletedAt
			}
			return list
		}
	}
	out := append([]model.SubagentRun{item}, list...)
	if len(out) > 20 {
		out = out[:20]
	}
	return out
}

func upsertInvocation(list []model.ToolInvocation, item model.ToolInvocation) []model.ToolInvocation {
	for i := range list {
		sameID := item.ID != "" && list[i].ID == item.ID
		sameSkill := item.Kind == "skill" && list[i].Name == item.Name
		sameMCP := item.Kind == "mcp" && list[i].Server == item.Server && list[i].Name == item.Name && (sameID || item.Status == "running" || list[i].Status == "running")
		if sameID || sameSkill || sameMCP {
			if !sameID && item.Status == "running" {
				list[i].Count++
			}
			if item.ID != "" {
				list[i].ID = item.ID
			}
			list[i].Status = item.Status
			if item.Detail != "" {
				list[i].Detail = item.Detail
			}
			if item.CompletedAt > 0 {
				list[i].CompletedAt = item.CompletedAt
			}
			if item.StartedAt > 0 && (list[i].StartedAt == 0 || item.Status == "running") {
				list[i].StartedAt = item.StartedAt
			}
			return list
		}
	}
	if item.Count <= 0 {
		item.Count = 1
	}
	out := append([]model.ToolInvocation{item}, list...)
	if len(out) > 30 {
		out = out[:30]
	}
	return out
}

func upsertStep(list []model.ExecutionStep, step model.ExecutionStep) []model.ExecutionStep {
	for i := range list {
		if step.ID != "" && list[i].ID == step.ID {
			if step.Title != "" {
				list[i].Title = step.Title
			}
			if step.Kind != "" {
				list[i].Kind = step.Kind
			}
			list[i].Status = step.Status
			if step.Output != "" {
				list[i].Output = clampStepOutput(step.Output)
			}
			if step.ExitCode != nil {
				list[i].ExitCode = step.ExitCode
			}
			if step.DurationMs > 0 {
				list[i].DurationMs = step.DurationMs
			}
			if step.CompletedAt > 0 {
				list[i].CompletedAt = step.CompletedAt
			}
			return list
		}
	}
	step.Output = clampStepOutput(step.Output)
	out := append(list, step)
	if len(out) > 30 {
		out = out[len(out)-30:]
	}
	return out
}

// appendStepDelta streams live command output, reasoning summary, plan, or MCP progress to clients.
func (s *Server) appendStepDelta(sessionID, itemID, kind, defaultTitle, delta string) {
	if sessionID == "" || delta == "" {
		return
	}
	if itemID == "" {
		itemID = kind + "_live"
	}
	now := time.Now().UnixMilli()

	s.runtimeMu.Lock()
	rt := s.ensureRuntimeLocked(sessionID)
	found := false
	for i := range rt.Steps {
		if rt.Steps[i].ID == itemID {
			rt.Steps[i].Output = clampStepOutput(rt.Steps[i].Output + delta)
			found = true
			break
		}
	}
	if !found {
		rt.Steps = upsertStep(rt.Steps, model.ExecutionStep{
			ID:        itemID,
			Kind:      kind,
			Title:     defaultTitle,
			Status:    "running",
			Output:    delta,
			StartedAt: now,
		})
	}
	if kind == "mcp" {
		for i := range rt.MCPCalls {
			if rt.MCPCalls[i].ID == itemID {
				rt.MCPCalls[i].Detail = truncateText(delta, 90)
				break
			}
		}
	}
	rt.UpdatedAt = now
	s.runtimeMu.Unlock()

	s.BroadcastEvent(model.Envelope{
		V:         1,
		Type:      "event",
		Seq:       s.store.CurrentSeq() + 1,
		SessionID: sessionID,
		Payload: model.EventData{
			Kind: "session.step.delta",
			Data: map[string]string{
				"sessionId": sessionID,
				"itemId":    itemID,
				"kind":      kind,
				"title":     defaultTitle,
				"delta":     delta,
			},
		},
		TS: now,
	})
}

// recordCodexItem inspects a raw codex app-server ThreadItem (from item/started, item/completed, or thread/read)
// and updates subagent, MCP tool, Skill, and live execution step telemetry for the session.
func (s *Server) recordCodexItem(sessionID string, rawItem json.RawMessage, completed bool, broadcast bool) {
	if sessionID == "" || len(rawItem) == 0 {
		return
	}

	var item struct {
		ID                string          `json:"id"`
		Type              string          `json:"type"`
		Status            string          `json:"status"`
		Server            string          `json:"server"`
		ServerName        string          `json:"serverName"`
		Tool              string          `json:"tool"`
		ToolName          string          `json:"toolName"`
		Name              string          `json:"name"`
		Role              string          `json:"role"`
		AgentRole         string          `json:"agentRole"`
		Nickname          string          `json:"nickname"`
		AgentPath         string          `json:"agentPath"`
		AgentThreadID     string          `json:"agentThreadId"`
		Kind              json.RawMessage `json:"kind"`
		Prompt            string          `json:"prompt"`
		Model             string          `json:"model"`
		Command           string          `json:"command"`
		AggregatedOutput  string          `json:"aggregatedOutput"`
		ExitCode          *int            `json:"exitCode"`
		DurationMs        int64           `json:"durationMs"`
		Path              string          `json:"path"`
		Text              string          `json:"text"`
		Summary           []string        `json:"summary"`
		ReceiverThreadIDs []string        `json:"receiverThreadIds"`
		ThreadID          string          `json:"threadId"`
		StartedAtMs       int64           `json:"startedAtMs"`
		CompletedAtMs     int64           `json:"completedAtMs"`
		Error             json.RawMessage `json:"error"`
		Result            json.RawMessage `json:"result"`
		CommandActions    []struct {
			Type    string `json:"type"`
			Path    string `json:"path"`
			Command string `json:"command"`
		} `json:"commandActions"`
		Changes []struct {
			Path string `json:"path"`
		} `json:"changes"`
		Content []struct {
			Type string `json:"type"`
			Text string `json:"text"`
			Name string `json:"name"`
			Path string `json:"path"`
		} `json:"content"`
	}
	if err := json.Unmarshal(rawItem, &item); err != nil {
		return
	}

	now := time.Now().UnixMilli()
	startedAt := item.StartedAtMs
	if startedAt == 0 {
		startedAt = now
	}
	completedAt := item.CompletedAtMs
	if completed && completedAt == 0 {
		completedAt = now
	}
	status := normalizeStatus(item.Status, completed)

	var detailErr string
	if len(item.Error) > 0 && string(item.Error) != "null" {
		var strErr string
		if json.Unmarshal(item.Error, &strErr) == nil && strErr != "" {
			detailErr = truncateText(strErr, 120)
		} else {
			var objErr struct {
				Message string `json:"message"`
			}
			if json.Unmarshal(item.Error, &objErr) == nil && objErr.Message != "" {
				detailErr = truncateText(objErr.Message, 120)
			}
		}
		if detailErr != "" && status != "failed" {
			status = "failed"
		}
	}

	changed := false
	s.runtimeMu.Lock()
	rt := s.ensureRuntimeLocked(sessionID)

	itemTypeLower := strings.ToLower(item.Type)
	switch {
	case itemTypeLower == "mcptoolcall":
		srv := item.Server
		if srv == "" {
			srv = item.ServerName
		}
		tool := item.Tool
		if tool == "" {
			tool = item.ToolName
		}
		if tool == "" {
			tool = item.Name
		}
		if srv == "" {
			srv = "mcp"
		}
		if tool == "" {
			tool = "tool_call"
		}
		rt.MCPCalls = upsertInvocation(rt.MCPCalls, model.ToolInvocation{
			ID:          item.ID,
			Kind:        "mcp",
			Server:      srv,
			Name:        tool,
			Status:      status,
			Detail:      detailErr,
			Count:       1,
			StartedAt:   startedAt,
			CompletedAt: completedAt,
		})
		outText := detailErr
		if outText == "" && completed && len(item.Result) > 0 && string(item.Result) != "null" {
			outText = truncateText(string(item.Result), 300)
		}
		rt.Steps = upsertStep(rt.Steps, model.ExecutionStep{
			ID:          item.ID,
			Kind:        "mcp",
			Title:       "MCP · " + srv + " / " + tool,
			Status:      status,
			Output:      outText,
			DurationMs:  item.DurationMs,
			StartedAt:   startedAt,
			CompletedAt: completedAt,
		})
		changed = true

	case itemTypeLower == "subagentactivity":
		name := strings.TrimPrefix(strings.TrimSpace(item.AgentPath), "/")
		if name == "" {
			name = "Subagent"
		}
		prompt := strings.TrimSpace(string(item.Kind))
		if item.Model != "" {
			prompt = item.Model
		}
		id := item.AgentThreadID
		if id == "" {
			id = item.ID
		}
		rt.Subagents = upsertSubagent(rt.Subagents, model.SubagentRun{
			ID:          id,
			Name:        name,
			Prompt:      truncateText(prompt, 120),
			Status:      status,
			ThreadID:    item.AgentThreadID,
			StartedAt:   startedAt,
			CompletedAt: completedAt,
		})
		rt.Steps = upsertStep(rt.Steps, model.ExecutionStep{
			ID:          item.ID,
			Kind:        "subagent",
			Title:       "子 Agent · " + name,
			Status:      status,
			Output:      prompt,
			StartedAt:   startedAt,
			CompletedAt: completedAt,
		})
		changed = true

	case itemTypeLower == "collabagenttoolcall" ||
		itemTypeLower == "subagent" ||
		itemTypeLower == "agentcall" ||
		itemTypeLower == "spawnagent" ||
		itemTypeLower == "agentspawn" ||
		(strings.Contains(itemTypeLower, "agent") && itemTypeLower != "agentmessage"):
		name := item.Nickname
		if name == "" {
			name = item.AgentRole
		}
		if name == "" {
			name = item.Role
		}
		if name == "" {
			name = item.Name
		}
		if name == "" && item.Tool != "" {
			name = item.Tool
		}
		if name == "" {
			name = "Subagent"
		}
		tid := item.ThreadID
		if tid == "" && len(item.ReceiverThreadIDs) > 0 {
			tid = item.ReceiverThreadIDs[0]
		}
		id := item.ID
		if id == "" {
			id = tid
		}
		if id == "" {
			id = "sub_" + name
		}
		rt.Subagents = upsertSubagent(rt.Subagents, model.SubagentRun{
			ID:          id,
			Name:        name,
			Prompt:      truncateText(item.Prompt, 120),
			Status:      status,
			ThreadID:    tid,
			StartedAt:   startedAt,
			CompletedAt: completedAt,
		})
		rt.Steps = upsertStep(rt.Steps, model.ExecutionStep{
			ID:          id,
			Kind:        "subagent",
			Title:       "子 Agent · " + name,
			Status:      status,
			Output:      truncateText(item.Prompt, 240),
			StartedAt:   startedAt,
			CompletedAt: completedAt,
		})
		changed = true

	case itemTypeLower == "commandexecution":
		cmdTitle := truncateText(item.Command, 96)
		if cmdTitle == "" {
			cmdTitle = "执行终端命令"
		}
		rt.Steps = upsertStep(rt.Steps, model.ExecutionStep{
			ID:          item.ID,
			Kind:        "command",
			Title:       cmdTitle,
			Status:      status,
			Output:      item.AggregatedOutput,
			ExitCode:    item.ExitCode,
			DurationMs:  item.DurationMs,
			StartedAt:   startedAt,
			CompletedAt: completedAt,
		})
		// Detect Skill usage via SKILL.md reads in command or parsed commandActions.
		combined := item.Command
		for _, ca := range item.CommandActions {
			if ca.Path != "" {
				combined += " " + ca.Path
			}
			if ca.Command != "" {
				combined += " " + ca.Command
			}
		}
		for _, m := range skillPathRe.FindAllStringSubmatch(combined, -1) {
			if len(m) > 1 && m[1] != "" {
				rt.SkillCalls = upsertInvocation(rt.SkillCalls, model.ToolInvocation{
					ID:          item.ID + ":" + m[1],
					Kind:        "skill",
					Name:        m[1],
					Status:      status,
					Detail:      "已加载 SKILL.md",
					Count:       1,
					StartedAt:   startedAt,
					CompletedAt: completedAt,
				})
			}
		}
		changed = true

	case itemTypeLower == "filechange":
		var paths []string
		for _, ch := range item.Changes {
			if ch.Path != "" {
				paths = append(paths, filepath.Base(ch.Path))
			}
		}
		title := "修改代码文件"
		if len(paths) > 0 {
			title = "修改文件 · " + strings.Join(paths, ", ")
		}
		rt.Steps = upsertStep(rt.Steps, model.ExecutionStep{
			ID:          item.ID,
			Kind:        "file",
			Title:       truncateText(title, 96),
			Status:      status,
			StartedAt:   startedAt,
			CompletedAt: completedAt,
		})
		changed = true

	case itemTypeLower == "reasoning":
		summaryText := strings.Join(item.Summary, "\n")
		rt.Steps = upsertStep(rt.Steps, model.ExecutionStep{
			ID:          item.ID,
			Kind:        "reasoning",
			Title:       "思考过程",
			Status:      status,
			Output:      summaryText,
			StartedAt:   startedAt,
			CompletedAt: completedAt,
		})
		changed = true

	case itemTypeLower == "plan":
		rt.Steps = upsertStep(rt.Steps, model.ExecutionStep{
			ID:          item.ID,
			Kind:        "plan",
			Title:       "执行计划",
			Status:      status,
			Output:      item.Text,
			StartedAt:   startedAt,
			CompletedAt: completedAt,
		})
		changed = true

	case itemTypeLower == "skill" || itemTypeLower == "skillinvocation":
		name := item.Name
		if name == "" {
			name = item.Tool
		}
		if name != "" {
			rt.SkillCalls = upsertInvocation(rt.SkillCalls, model.ToolInvocation{
				ID:          item.ID,
				Kind:        "skill",
				Name:        name,
				Status:      status,
				Detail:      detailErr,
				Count:       1,
				StartedAt:   startedAt,
				CompletedAt: completedAt,
			})
			changed = true
		}

	case itemTypeLower == "usermessage":
		var combined strings.Builder
		combined.WriteString(item.Text)
		for _, c := range item.Content {
			if strings.EqualFold(c.Type, "skill") && c.Name != "" {
				rt.SkillCalls = upsertInvocation(rt.SkillCalls, model.ToolInvocation{
					ID:          "skill:" + c.Name,
					Kind:        "skill",
					Name:        c.Name,
					Status:      "completed",
					Detail:      "技能已激活",
					Count:       1,
					StartedAt:   startedAt,
					CompletedAt: startedAt,
				})
				changed = true
			}
			if c.Text != "" {
				combined.WriteByte(' ')
				combined.WriteString(c.Text)
			}
			if c.Path != "" {
				combined.WriteByte(' ')
				combined.WriteString(c.Path)
			}
		}
		textStr := combined.String()
		for _, m := range skillPathRe.FindAllStringSubmatch(textStr, -1) {
			if len(m) > 1 && m[1] != "" {
				rt.SkillCalls = upsertInvocation(rt.SkillCalls, model.ToolInvocation{
					ID:          "path:" + m[1],
					Kind:        "skill",
					Name:        m[1],
					Status:      "completed",
					Detail:      "已加载 SKILL.md",
					Count:       1,
					StartedAt:   startedAt,
					CompletedAt: startedAt,
				})
				changed = true
			}
		}
		for _, m := range skillMentionRe.FindAllStringSubmatch(textStr, -1) {
			if len(m) > 1 && m[1] != "" {
				rt.SkillCalls = upsertInvocation(rt.SkillCalls, model.ToolInvocation{
					ID:          "mention:" + m[1],
					Kind:        "skill",
					Name:        m[1],
					Status:      "completed",
					Detail:      "会话指令触发",
					Count:       1,
					StartedAt:   startedAt,
					CompletedAt: startedAt,
				})
				changed = true
			}
		}
	}

	var snapshot model.SessionRuntime
	if changed {
		rt.UpdatedAt = now
		snapshot = cloneRuntime(rt)
	}
	s.runtimeMu.Unlock()

	if changed && broadcast {
		s.broadcastRuntime(snapshot)
	}
}

// finishSessionRuntime marks any in-progress subagent/MCP/skill/step items as completed when a turn finishes.
func (s *Server) finishSessionRuntime(sessionID string) {
	now := time.Now().UnixMilli()
	changed := false

	s.runtimeMu.Lock()
	rt, ok := s.runtimeBySession[sessionID]
	if ok {
		for i := range rt.Subagents {
			if rt.Subagents[i].Status == "running" {
				rt.Subagents[i].Status = "completed"
				rt.Subagents[i].CompletedAt = now
				changed = true
			}
		}
		for i := range rt.MCPCalls {
			if rt.MCPCalls[i].Status == "running" {
				rt.MCPCalls[i].Status = "completed"
				rt.MCPCalls[i].CompletedAt = now
				changed = true
			}
		}
		for i := range rt.SkillCalls {
			if rt.SkillCalls[i].Status == "running" {
				rt.SkillCalls[i].Status = "completed"
				rt.SkillCalls[i].CompletedAt = now
				changed = true
			}
		}
		for i := range rt.Steps {
			if rt.Steps[i].Status == "running" {
				rt.Steps[i].Status = "completed"
				rt.Steps[i].CompletedAt = now
				changed = true
			}
		}
		if changed {
			rt.UpdatedAt = now
		}
	}
	var snapshot model.SessionRuntime
	if changed {
		snapshot = cloneRuntime(rt)
	}
	s.runtimeMu.Unlock()

	if changed {
		s.broadcastRuntime(snapshot)
	}
}

// handleSessionRuntime serves GET /api/sessions/{id}/runtime.
func (s *Server) handleSessionRuntime(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if _, ok := s.store.GetSession(id); !ok {
		writeError(w, http.StatusNotFound, "session_not_found", "session does not exist")
		return
	}
	writeJSON(w, http.StatusOK, s.getSessionRuntime(id))
}
