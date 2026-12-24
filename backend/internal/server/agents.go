package server

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	"codex-remote/backend/internal/model"
	"codex-remote/backend/internal/store"
)

type knownAgentSpec struct {
	ID          string
	Name        string
	Driver      string
	DefaultBin  string
	Args        []string
	Description string
}

var builtInAgentSpecs = []knownAgentSpec{
	{
		ID:          "codex",
		Name:        "Codex",
		Driver:      "codex",
		DefaultBin:  "codex",
		Description: "OpenAI Codex CLI（原生 app-server 协议、实时审批与 Diff）",
	},
	{
		ID:          "claude",
		Name:        "Claude Code",
		Driver:      "claude",
		DefaultBin:  "claude",
		Description: "Anthropic Claude Code CLI（流式输出与会话上下文续接）",
	},
	{
		ID:          "gemini",
		Name:        "Gemini CLI",
		Driver:      "cli",
		DefaultBin:  "gemini",
		Args:        []string{"-p", "{prompt}"},
		Description: "Google Gemini CLI 编程智能体",
	},
	{
		ID:          "opencode",
		Name:        "OpenCode",
		Driver:      "cli",
		DefaultBin:  "opencode",
		Args:        []string{"run", "{prompt}"},
		Description: "OpenCode 多模型终端编程智能体",
	},
	{
		ID:          "aider",
		Name:        "Aider",
		Driver:      "cli",
		DefaultBin:  "aider",
		Args:        []string{"--message", "{prompt}", "--yes", "--no-auto-commits"},
		Description: "Aider Git 结对编程助手",
	},
	{
		ID:          "qwen",
		Name:        "Qwen Code",
		Driver:      "cli",
		DefaultBin:  "qwen",
		Args:        []string{"-p", "{prompt}"},
		Description: "通义千问 Qwen Code CLI",
	},
}

func resolveBinaryPath(bin string) (string, bool) {
	bin = strings.TrimSpace(bin)
	if bin == "" {
		return "", false
	}
	if strings.Contains(bin, "/") {
		info, err := os.Stat(bin)
		if err == nil && !info.IsDir() {
			return bin, true
		}
		return bin, false
	}
	if found, err := exec.LookPath(bin); err == nil {
		return found, true
	}
	home, _ := os.UserHomeDir()
	candidates := []string{
		"/opt/homebrew/bin",
		"/usr/local/bin",
	}
	if home != "" {
		candidates = append([]string{
			filepath.Join(home, ".npm-global", "bin"),
			filepath.Join(home, ".local", "bin"),
			filepath.Join(home, ".cargo", "bin"),
		}, candidates...)
	}
	for _, dir := range candidates {
		p := filepath.Join(dir, bin)
		if info, err := os.Stat(p); err == nil && !info.IsDir() {
			return p, true
		}
	}
	return bin, false
}

// scanAndSyncAgents discovers installed CLI agents on the host and updates store without overwriting user toggles.
func (s *Server) scanAndSyncAgents() []model.AgentProfile {
	existing := make(map[string]model.AgentProfile)
	for _, ag := range s.store.ListAgents() {
		existing[ag.ID] = ag
	}

	for _, spec := range builtInAgentSpecs {
		binName := spec.DefaultBin
		if spec.ID == "codex" && s.cfg.CodexBin != "" {
			binName = s.cfg.CodexBin
		} else if spec.ID == "claude" && s.cfg.ClaudeBin != "" {
			binName = s.cfg.ClaudeBin
		}
		resolved, ok := resolveBinaryPath(binName)

		if prev, exists := existing[spec.ID]; exists {
			prev.Detected = ok
			if ok {
				prev.Binary = resolved
			} else if prev.Binary == "" {
				prev.Binary = binName
			}
			_, _ = s.store.UpsertAgent(prev)
		} else {
			_, _ = s.store.UpsertAgent(model.AgentProfile{
				ID:          spec.ID,
				Name:        spec.Name,
				Driver:      spec.Driver,
				Binary:      resolved,
				Args:        spec.Args,
				Description: spec.Description,
				Detected:    ok,
				Enabled:     ok, // auto-enable detected built-in agents on first discovery
				BuiltIn:     true,
			})
		}
	}

	// Re-check detected status for user-added custom agents.
	for _, ag := range existing {
		if ag.BuiltIn {
			continue
		}
		resolved, ok := resolveBinaryPath(ag.Binary)
		if ag.Detected != ok || (ok && resolved != ag.Binary) {
			ag.Detected = ok
			if ok {
				ag.Binary = resolved
			}
			_, _ = s.store.UpsertAgent(ag)
		}
	}

	return s.store.ListAgents()
}

func (s *Server) handleListAgents(w http.ResponseWriter, r *http.Request) {
	list := s.store.ListAgents()
	if len(list) == 0 {
		list = s.scanAndSyncAgents()
	}
	writeJSON(w, http.StatusOK, map[string]any{"agents": list})
}

func (s *Server) handleScanAgents(w http.ResponseWriter, r *http.Request) {
	list := s.scanAndSyncAgents()
	writeJSON(w, http.StatusOK, map[string]any{"agents": list})
}

func (s *Server) handleCreateAgent(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Name        string   `json:"name"`
		Driver      string   `json:"driver"`
		Binary      string   `json:"binary"`
		Args        []string `json:"args"`
		Description string   `json:"description"`
		Enabled     *bool    `json:"enabled"`
	}
	if err := decodeJSONBody(w, r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid_json", err.Error())
		return
	}
	name := strings.TrimSpace(req.Name)
	binary := strings.TrimSpace(req.Binary)
	if name == "" || binary == "" {
		writeError(w, http.StatusBadRequest, "missing_fields", "name and binary are required")
		return
	}
	driver := strings.TrimSpace(req.Driver)
	if driver == "" {
		driver = "cli"
	}
	if driver != "codex" && driver != "claude" && driver != "cli" {
		writeError(w, http.StatusBadRequest, "invalid_driver", "driver must be codex, claude, or cli")
		return
	}

	resolved, detected := resolveBinaryPath(binary)
	enabled := true
	if req.Enabled != nil {
		enabled = *req.Enabled
	}
	args := req.Args
	if driver == "cli" && len(args) == 0 {
		args = []string{"{prompt}"}
	}

	ag, err := s.store.UpsertAgent(model.AgentProfile{
		ID:          newID("ag"),
		Name:        name,
		Driver:      driver,
		Binary:      resolved,
		Args:        args,
		Description: strings.TrimSpace(req.Description),
		Detected:    detected,
		Enabled:     enabled,
		BuiltIn:     false,
	})
	if err != nil {
		writeError(w, http.StatusInternalServerError, "store_error", err.Error())
		return
	}
	writeJSON(w, http.StatusCreated, ag)
}

func (s *Server) handlePatchAgent(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	ag, ok := s.store.GetAgent(id)
	if !ok {
		writeError(w, http.StatusNotFound, "agent_not_found", "agent does not exist")
		return
	}
	var req struct {
		Name        *string   `json:"name"`
		Binary      *string   `json:"binary"`
		Args        *[]string `json:"args"`
		Description *string   `json:"description"`
		Enabled     *bool     `json:"enabled"`
	}
	if err := decodeJSONBody(w, r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid_json", err.Error())
		return
	}
	if req.Name != nil && strings.TrimSpace(*req.Name) != "" {
		ag.Name = strings.TrimSpace(*req.Name)
	}
	if req.Binary != nil && strings.TrimSpace(*req.Binary) != "" {
		resolved, detected := resolveBinaryPath(*req.Binary)
		ag.Binary = resolved
		ag.Detected = detected
	}
	if req.Args != nil {
		ag.Args = *req.Args
	}
	if req.Description != nil {
		ag.Description = strings.TrimSpace(*req.Description)
	}
	if req.Enabled != nil {
		ag.Enabled = *req.Enabled
	}
	updated, err := s.store.UpsertAgent(ag)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "store_error", err.Error())
		return
	}
	writeJSON(w, http.StatusOK, updated)
}

func (s *Server) handleDeleteAgent(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if err := s.store.DeleteAgent(id); err != nil {
		if errors.Is(err, store.ErrNotFound) {
			writeError(w, http.StatusNotFound, "agent_not_found", "agent does not exist")
			return
		}
		writeError(w, http.StatusConflict, "cannot_delete_agent", err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"deleted": id})
}

type agentEffortOption struct {
	ReasoningEffort string `json:"reasoningEffort"`
	Description     string `json:"description,omitempty"`
}

type agentModelInfo struct {
	ID                        string              `json:"id"`
	Model                     string              `json:"model"`
	DisplayName               string              `json:"displayName"`
	Description               string              `json:"description,omitempty"`
	DefaultReasoningEffort    string              `json:"defaultReasoningEffort"`
	SupportedReasoningEfforts []agentEffortOption `json:"supportedReasoningEfforts"`
	IsDefault                 bool                `json:"isDefault"`
}

func claudeEffortOptions(caps string) []agentEffortOption {
	opts := []agentEffortOption{
		{ReasoningEffort: "low"},
		{ReasoningEffort: "medium"},
		{ReasoningEffort: "high"},
	}
	if caps == "" || strings.Contains(caps, "xhigh_effort") {
		opts = append(opts, agentEffortOption{ReasoningEffort: "xhigh"})
	}
	if caps == "" || strings.Contains(caps, "max_effort") {
		opts = append(opts, agentEffortOption{ReasoningEffort: "max"})
	}
	return opts
}

// loadClaudeModels reads Claude Code's local ~/.claude/settings.json (including modelPicker.options and default model)
// and falls back to standard Claude Code aliases when no custom modelPicker is configured.
func loadClaudeModels() ([]agentModelInfo, string, string) {
	defaultEffort := "high"
	home, _ := os.UserHomeDir()
	var parsed struct {
		Model       string            `json:"model"`
		Env         map[string]string `json:"env"`
		ModelPicker struct {
			Options []struct {
				Label       string `json:"label"`
				Model       string `json:"model"`
				Description string `json:"description"`
			} `json:"options"`
		} `json:"modelPicker"`
	}

	if home != "" {
		if raw, err := os.ReadFile(filepath.Join(home, ".claude", "settings.json")); err == nil {
			_ = json.Unmarshal(raw, &parsed)
		}
	}

	capsMap := make(map[string]string)
	if rawCaps := parsed.Env["CLAUDE_CODE_MODEL_CAPABILITIES"]; rawCaps != "" {
		for _, entry := range strings.Split(rawCaps, ";") {
			entry = strings.TrimSpace(entry)
			if k, v, ok := strings.Cut(entry, "="); ok {
				capsMap[strings.TrimSpace(k)] = strings.TrimSpace(v)
			}
		}
	}

	defaultModel := strings.TrimSpace(parsed.Model)
	seen := make(map[string]bool)
	models := make([]agentModelInfo, 0, len(parsed.ModelPicker.Options)+4)

	addModel := func(id, display, desc string) {
		id = strings.TrimSpace(id)
		if id == "" || seen[id] {
			return
		}
		seen[id] = true
		if strings.TrimSpace(display) == "" {
			display = id
		}
		baseKey := strings.TrimSuffix(id, "[1m]")
		caps := capsMap[id]
		if caps == "" {
			caps = capsMap[baseKey]
		}
		models = append(models, agentModelInfo{
			ID:                        id,
			Model:                     id,
			DisplayName:               strings.TrimSpace(display),
			Description:               strings.TrimSpace(desc),
			DefaultReasoningEffort:    defaultEffort,
			SupportedReasoningEfforts: claudeEffortOptions(caps),
			IsDefault:                 defaultModel != "" && id == defaultModel,
		})
	}

	for _, opt := range parsed.ModelPicker.Options {
		addModel(opt.Model, opt.Label, opt.Description)
	}

	if defaultModel != "" && !seen[defaultModel] {
		addModel(defaultModel, defaultModel, "Claude Code 默认配置模型")
	}

	// Fallback standard Claude Code aliases if ~/.claude/settings.json has no modelPicker options.
	if len(models) == 0 {
		if defaultModel == "" {
			defaultModel = "sonnet"
		}
		addModel("sonnet", "Claude Sonnet", "Claude Code 默认主力模型（sonnet）")
		addModel("opus", "Claude Opus", "复杂架构与深度推理模型（opus）")
		addModel("haiku", "Claude Haiku", "轻量快速响应模型（haiku）")
	}

	if defaultModel == "" && len(models) > 0 {
		defaultModel = models[0].ID
		models[0].IsDefault = true
	}

	return models, defaultModel, defaultEffort
}

func (s *Server) handleAgentModels(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if len(s.store.ListAgents()) == 0 {
		s.scanAndSyncAgents()
	}
	ag, ok := s.store.GetAgent(id)
	if !ok {
		writeError(w, http.StatusNotFound, "agent_not_found", "agent does not exist")
		return
	}
	switch ag.Driver {
	case "codex":
		s.handleCodexModels(w, r)
	case "claude":
		models, defModel, defEffort := loadClaudeModels()
		writeJSON(w, http.StatusOK, map[string]any{
			"agent":                  ag.ID,
			"models":                 models,
			"defaultModel":           defModel,
			"defaultReasoningEffort": defEffort,
		})
	default:
		writeJSON(w, http.StatusOK, map[string]any{
			"agent":                  ag.ID,
			"models":                 []agentModelInfo{},
			"defaultModel":           "",
			"defaultReasoningEffort": "",
		})
	}
}

// buildCrossAgentContext formats recent conversation turns so a newly switched agent continues seamlessly without losing chat history.
func (s *Server) buildCrossAgentContext(sessionID, currentPrompt string) string {
	msgs := s.store.ListMessages(sessionID)
	if len(msgs) <= 1 {
		return ""
	}
	// Exclude the very last user message if it matches currentPrompt.
	history := msgs
	if len(history) > 0 && history[len(history)-1].Role == "user" && history[len(history)-1].Content == currentPrompt {
		history = history[:len(history)-1]
	}
	if len(history) == 0 {
		return ""
	}
	if len(history) > 10 {
		history = history[len(history)-10:]
	}
	var b strings.Builder
	b.WriteString("以下是同一会话中此前与其他 Agent 的对话记录，请自然承接上下文继续回答用户：\n")
	for _, m := range history {
		roleLabel := "用户"
		if m.Role == "assistant" {
			if m.Agent != "" {
				roleLabel = "助手(" + m.Agent + ")"
			} else {
				roleLabel = "助手"
			}
		}
		text := strings.TrimSpace(m.Content)
		if len(text) > 1200 {
			text = text[:1200] + "…"
		}
		fmt.Fprintf(&b, "- %s: %s\n", roleLabel, text)
	}
	return b.String()
}

// dispatchToAgent routes a user turn to the session's active agent (Codex, Claude Code, or custom CLI).
func (s *Server) dispatchToAgent(sess model.Session, content string) {
	if strings.TrimSpace(content) == "" {
		return
	}
	if len(s.store.ListAgents()) == 0 {
		s.scanAndSyncAgents()
	}

	agentID := sess.Agent
	if agentID == "" {
		agentID = "codex"
	}
	ag, ok := s.store.GetAgent(agentID)
	if !ok {
		// Backward compatibility: default to Codex if unknown ID.
		if agentID == "codex" {
			s.dispatchToCodex(sess, content)
			return
		}
		s.emitCodexError(sess.ID, "未找到已配置的 Agent："+agentID)
		return
	}
	if !ag.Enabled {
		s.emitCodexError(sess.ID, fmt.Sprintf("Agent「%s」当前已关闭，请在设备/Agent 设置中开启后再发送。", ag.Name))
		return
	}

	switch ag.Driver {
	case "codex":
		s.dispatchToCodex(sess, content)
	case "claude":
		s.dispatchToClaude(sess, ag, content)
	default:
		s.dispatchToCustomCLI(sess, ag, content)
	}
}

func (s *Server) registerActiveCancel(sessionID string, cancel context.CancelFunc) {
	s.agentMu.Lock()
	if prev, ok := s.activeAgentCancels[sessionID]; ok {
		prev()
	}
	s.activeAgentCancels[sessionID] = cancel
	s.agentMu.Unlock()
}

func (s *Server) clearActiveCancel(sessionID string) {
	s.agentMu.Lock()
	delete(s.activeAgentCancels, sessionID)
	s.agentMu.Unlock()
}

func (s *Server) interruptAgentIfRunning(sessionID string) {
	s.interruptCodexIfRunning(sessionID)
	s.agentMu.Lock()
	cancel, ok := s.activeAgentCancels[sessionID]
	delete(s.activeAgentCancels, sessionID)
	s.agentMu.Unlock()
	if ok && cancel != nil {
		cancel()
	}
}

func (s *Server) emitStreamDelta(sessionID, delta string) {
	if delta == "" {
		return
	}
	s.BroadcastEvent(model.Envelope{
		V:         1,
		Type:      "event",
		Seq:       s.store.CurrentSeq() + 1,
		SessionID: sessionID,
		Payload: model.EventData{
			Kind: "message.delta",
			Data: map[string]string{
				"sessionId": sessionID,
				"delta":     delta,
			},
		},
		TS: time.Now().UnixMilli(),
	})
}

func (s *Server) dispatchToClaude(sess model.Session, ag model.AgentProfile, content string) {
	bin, ok := resolveBinaryPath(ag.Binary)
	if !ok {
		s.emitCodexError(sess.ID, fmt.Sprintf("未在宿主机找到 %s（%s），请先安装或修正路径。", ag.Name, ag.Binary))
		return
	}

	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Minute)
		s.registerActiveCancel(sess.ID, cancel)
		defer func() {
			s.clearActiveCancel(sess.ID)
			cancel()
			if _, env, err := s.store.UpdateSessionConfig(sess.ID, "", "", "idle"); err == nil {
				s.BroadcastEvent(env)
			}
		}()

		if _, env, err := s.store.UpdateSessionConfig(sess.ID, "", "", "running"); err == nil {
			s.BroadcastEvent(env)
		}
		s.broadcastActivity(sess.ID, fmt.Sprintf("%s 正在思考…", ag.Name))

		args := []string{
			"-p", content,
			"--output-format", "stream-json",
			"--verbose",
			"--include-partial-messages",
		}
		if m := strings.TrimSpace(sess.Model); m != "" {
			args = append(args, "--model", m)
		}
		switch sess.ReasoningEffort {
		case "low", "medium", "high", "xhigh", "max":
			args = append(args, "--effort", sess.ReasoningEffort)
		}

		// Map session permission mode to Claude Code CLI permission flags.
		switch sess.PermissionMode {
		case "read_only":
			args = append(args, "--permission-mode", "plan")
		case "full_access":
			args = append(args, "--dangerously-skip-permissions")
		default:
			args = append(args, "--permission-mode", "acceptEdits")
		}

		s.agentMu.Lock()
		claudeSessID := s.claudeSessions[sess.ID]
		s.agentMu.Unlock()

		if claudeSessID != "" {
			args = append(args, "--resume", claudeSessID)
		} else if handoff := s.buildCrossAgentContext(sess.ID, content); handoff != "" {
			args = append(args, "--append-system-prompt", handoff)
		}

		cmd := exec.CommandContext(ctx, bin, args...)
		if sess.Cwd != "" {
			cmd.Dir = sess.Cwd
		} else if len(s.cfg.AllowedWorkspaces) > 0 {
			cmd.Dir = s.cfg.AllowedWorkspaces[0]
		}

		stdout, err := cmd.StdoutPipe()
		if err != nil {
			s.emitCodexError(sess.ID, ag.Name+" 启动失败："+err.Error())
			return
		}
		var stderrBuf strings.Builder
		cmd.Stderr = &stderrBuf

		if err := cmd.Start(); err != nil {
			s.emitCodexError(sess.ID, ag.Name+" 启动失败："+err.Error())
			return
		}

		var streamed strings.Builder
		var finalResult string
		scanner := bufio.NewScanner(stdout)
		scanner.Buffer(make([]byte, 64*1024), 4*1024*1024)
		for scanner.Scan() {
			line := strings.TrimSpace(scanner.Text())
			if line == "" {
				continue
			}
			var ev struct {
				Type      string `json:"type"`
				SessionID string `json:"session_id"`
				Result    string `json:"result"`
				Event     *struct {
					Type  string `json:"type"`
					Delta *struct {
						Type string `json:"type"`
						Text string `json:"text"`
					} `json:"delta"`
				} `json:"event"`
				Message *struct {
					Content []struct {
						Type string `json:"type"`
						Text string `json:"text"`
					} `json:"content"`
				} `json:"message"`
			}
			if json.Unmarshal([]byte(line), &ev) != nil {
				continue
			}
			if ev.SessionID != "" {
				s.agentMu.Lock()
				s.claudeSessions[sess.ID] = ev.SessionID
				s.agentMu.Unlock()
			}
			if ev.Type == "stream_event" && ev.Event != nil && ev.Event.Delta != nil && ev.Event.Delta.Text != "" {
				streamed.WriteString(ev.Event.Delta.Text)
				s.emitStreamDelta(sess.ID, ev.Event.Delta.Text)
			} else if ev.Type == "result" && strings.TrimSpace(ev.Result) != "" {
				finalResult = strings.TrimSpace(ev.Result)
			} else if ev.Type == "assistant" && ev.Message != nil && streamed.Len() == 0 {
				var parts []string
				for _, c := range ev.Message.Content {
					if c.Type == "text" && c.Text != "" {
						parts = append(parts, c.Text)
					}
				}
				if joined := strings.TrimSpace(strings.Join(parts, "\n")); joined != "" {
					finalResult = joined
				}
			}
		}

		waitErr := cmd.Wait()
		reply := strings.TrimSpace(streamed.String())
		if reply == "" {
			reply = finalResult
		}
		if reply == "" && waitErr != nil {
			if ctx.Err() == context.Canceled {
				return
			}
			errText := strings.TrimSpace(stderrBuf.String())
			if errText == "" {
				errText = waitErr.Error()
			}
			log.Printf("[agentd] claude error: %s", errText)
			s.emitCodexError(sess.ID, ag.Name+" 执行失败："+errText)
			return
		}
		if reply == "" {
			reply = "（" + ag.Name + " 已完成执行，无文本输出）"
		}

		if _, env, err := s.store.AppendMessage(model.Message{
			ID:        newID("msg"),
			SessionID: sess.ID,
			Role:      "assistant",
			Kind:      "text",
			Agent:     ag.ID,
			Content:   reply,
		}); err == nil {
			s.BroadcastEvent(env)
		}
	}()
}

func (s *Server) dispatchToCustomCLI(sess model.Session, ag model.AgentProfile, content string) {
	bin, ok := resolveBinaryPath(ag.Binary)
	if !ok {
		s.emitCodexError(sess.ID, fmt.Sprintf("未在宿主机找到 %s（%s），请确认已安装。", ag.Name, ag.Binary))
		return
	}

	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Minute)
		s.registerActiveCancel(sess.ID, cancel)
		defer func() {
			s.clearActiveCancel(sess.ID)
			cancel()
			if _, env, err := s.store.UpdateSessionConfig(sess.ID, "", "", "idle"); err == nil {
				s.BroadcastEvent(env)
			}
		}()

		if _, env, err := s.store.UpdateSessionConfig(sess.ID, "", "", "running"); err == nil {
			s.BroadcastEvent(env)
		}
		s.broadcastActivity(sess.ID, fmt.Sprintf("%s 正在执行…", ag.Name))

		prompt := content
		if handoff := s.buildCrossAgentContext(sess.ID, content); handoff != "" {
			prompt = handoff + "\n当前用户消息：\n" + content
		}

		args := make([]string, 0, len(ag.Args)+1)
		replaced := false
		for _, a := range ag.Args {
			if strings.Contains(a, "{prompt}") {
				args = append(args, strings.ReplaceAll(a, "{prompt}", prompt))
				replaced = true
			} else {
				args = append(args, a)
			}
		}
		if !replaced {
			args = append(args, prompt)
		}

		cmd := exec.CommandContext(ctx, bin, args...)
		if sess.Cwd != "" {
			cmd.Dir = sess.Cwd
		} else if len(s.cfg.AllowedWorkspaces) > 0 {
			cmd.Dir = s.cfg.AllowedWorkspaces[0]
		}

		stdout, err := cmd.StdoutPipe()
		if err != nil {
			s.emitCodexError(sess.ID, ag.Name+" 启动失败："+err.Error())
			return
		}
		var stderrBuf strings.Builder
		cmd.Stderr = &stderrBuf

		if err := cmd.Start(); err != nil {
			s.emitCodexError(sess.ID, ag.Name+" 启动失败："+err.Error())
			return
		}

		var outBuf strings.Builder
		buf := make([]byte, 2048)
		for {
			n, rerr := stdout.Read(buf)
			if n > 0 {
				chunk := string(buf[:n])
				outBuf.WriteString(chunk)
				s.emitStreamDelta(sess.ID, chunk)
			}
			if rerr != nil {
				break
			}
		}

		waitErr := cmd.Wait()
		reply := strings.TrimSpace(outBuf.String())
		if reply == "" && waitErr != nil {
			if ctx.Err() == context.Canceled {
				return
			}
			errText := strings.TrimSpace(stderrBuf.String())
			if errText == "" {
				errText = waitErr.Error()
			}
			s.emitCodexError(sess.ID, ag.Name+" 执行失败："+errText)
			return
		}
		if reply == "" {
			reply = "（" + ag.Name + " 已完成执行）"
		}

		if _, env, err := s.store.AppendMessage(model.Message{
			ID:        newID("msg"),
			SessionID: sess.ID,
			Role:      "assistant",
			Kind:      "text",
			Agent:     ag.ID,
			Content:   reply,
		}); err == nil {
			s.BroadcastEvent(env)
		}
	}()
}
