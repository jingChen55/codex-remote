package server

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"codex-remote/backend/internal/adapter"
	"codex-remote/backend/internal/approval"
	"codex-remote/backend/internal/config"
	"codex-remote/backend/internal/model"
	"codex-remote/backend/internal/store"
	"codex-remote/backend/internal/tunnel"
	"codex-remote/backend/internal/ws"
)

const (
	maxBodyBytes      = 1 << 20 // 1 MiB
	maxMessageBytes   = 256 << 10
	maxAttachmentSize = 5 << 20 // 5 MiB
	maxTmuxCaptureLen = 1000
	clientSendQueue   = 64
	maxWSClients      = 64
	wsReadIdleTimeout = 90 * time.Second
)

var safeFilenameRe = regexp.MustCompile(`[^a-zA-Z0-9._-]+`)

type wsClient struct {
	conn   *ws.Conn
	sendCh chan model.Envelope
	mu     sync.Mutex
	closed bool
}

func (c *wsClient) enqueue(env model.Envelope) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed {
		return false
	}
	select {
	case c.sendCh <- env:
		return true
	default:
		return false
	}
}

func (c *wsClient) close() {
	c.mu.Lock()
	if c.closed {
		c.mu.Unlock()
		return
	}
	c.closed = true
	close(c.sendCh)
	c.mu.Unlock()
	_ = c.conn.Close()
}

// Server exposes REST and WebSocket endpoints for agentd.
type Server struct {
	cfg     config.Config
	store   *store.Store
	policy  approval.Policy
	tmux    *adapter.TmuxAdapter
	codex   *adapter.CodexBridge
	mux     *http.ServeMux
	origins map[string]struct{}

	hubMu   sync.RWMutex
	clients map[*wsClient]struct{}

	codexMu         sync.Mutex
	sessionToThread map[string]string               // sessionID -> codex threadId
	threadToSession map[string]string               // codex threadId -> sessionID
	loadedThreads   map[string]bool                 // codex threadId -> resumed/started in current app-server
	activeTurns     map[string]string               // sessionID -> active turnId
	codexApprovals  map[string]codexPendingApproval // approvalID -> pending codex app-server JSON-RPC request

	policyMu sync.RWMutex

	pairMu    sync.Mutex
	pairCodes map[string]*pairingChallenge

	runtimeMu        sync.Mutex
	runtimeBySession map[string]*model.SessionRuntime

	agentMu            sync.Mutex
	claudeSessions     map[string]string             // sessionID -> claude CLI session_id
	activeAgentCancels map[string]context.CancelFunc // sessionID -> cancel running non-codex CLI process

	tunnel *tunnel.Manager
}

// New constructs the HTTP/WS handler for agentd.
func New(cfg config.Config, st *store.Store, tmux *adapter.TmuxAdapter, codex *adapter.CodexBridge) *Server {
	origins := make(map[string]struct{}, len(cfg.CORSOrigins))
	for _, o := range cfg.CORSOrigins {
		origins[o] = struct{}{}
	}
	s := &Server{
		cfg:   cfg,
		store: st,
		policy: approval.Policy{
			AllowedWorkspaces: cfg.AllowedWorkspaces,
			StrictMode:        cfg.ApprovalStrict,
		},
		tmux:               tmux,
		codex:              codex,
		mux:                http.NewServeMux(),
		origins:            origins,
		clients:            make(map[*wsClient]struct{}),
		sessionToThread:    make(map[string]string),
		threadToSession:    make(map[string]string),
		loadedThreads:      make(map[string]bool),
		activeTurns:        make(map[string]string),
		codexApprovals:     make(map[string]codexPendingApproval),
		pairCodes:          make(map[string]*pairingChallenge),
		runtimeBySession:   make(map[string]*model.SessionRuntime),
		claudeSessions:     make(map[string]string),
		activeAgentCancels: make(map[string]context.CancelFunc),
		tunnel:             tunnel.NewManager(cfg.DataDir),
	}
	s.tunnel.SetHandler(s)
	if codex != nil {
		codex.SetServerRequestHandler(s.HandleCodexServerRequest)
	}
	s.registerRoutes()
	return s
}

// AutoStartTunnel starts the embedded tsnet Funnel tunnel if previously enabled.
func (s *Server) AutoStartTunnel() {
	if s.tunnel != nil {
		s.tunnel.AutoStartIfEnabled()
	}
}

// StopTunnel shuts down the embedded tsnet server cleanly on process exit without clearing auto-start config.
func (s *Server) StopTunnel() {
	if s.tunnel != nil {
		s.tunnel.Close()
	}
}

func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if origin := r.Header.Get("Origin"); origin != "" {
		_, allowed := s.origins[origin]
		if !allowed && s.tunnel != nil {
			if pub := s.tunnel.PublicURL(); pub != "" && origin == pub {
				allowed = true
			}
		}
		if allowed {
			w.Header().Set("Access-Control-Allow-Origin", origin)
			w.Header().Set("Vary", "Origin")
			w.Header().Set("Access-Control-Allow-Headers", "Authorization, Content-Type")
			w.Header().Set("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS")
		}
	}
	if r.Method == http.MethodOptions {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	s.mux.ServeHTTP(w, r)
}

func (s *Server) registerRoutes() {
	s.mux.HandleFunc("GET /healthz", s.handleHealthz)
	s.mux.HandleFunc("GET /api/status", s.withAuth(s.handleStatus))
	s.mux.HandleFunc("PATCH /api/policy", s.withAuth(s.handlePatchPolicy))
	s.mux.HandleFunc("GET /ws", s.withWSAuth(s.handleWS))

	s.mux.HandleFunc("POST /api/pairing/start", s.withAuth(s.handlePairingStart))
	s.mux.HandleFunc("POST /api/pairing/claim", s.handlePairingClaim)
	s.mux.HandleFunc("GET /api/devices", s.withAuth(s.handleListDevices))
	s.mux.HandleFunc("POST /api/devices/{id}/revoke", s.withAuth(s.handleRevokeDevice))
	s.mux.HandleFunc("DELETE /api/devices/{id}", s.withAuth(s.handleDeleteDevice))

	s.mux.HandleFunc("GET /api/agents", s.withAuth(s.handleListAgents))
	s.mux.HandleFunc("POST /api/agents/scan", s.withAuth(s.handleScanAgents))
	s.mux.HandleFunc("POST /api/agents", s.withAuth(s.handleCreateAgent))
	s.mux.HandleFunc("GET /api/agents/{id}/models", s.withAuth(s.handleAgentModels))
	s.mux.HandleFunc("PATCH /api/agents/{id}", s.withAuth(s.handlePatchAgent))
	s.mux.HandleFunc("DELETE /api/agents/{id}", s.withAuth(s.handleDeleteAgent))

	s.mux.HandleFunc("GET /api/tunnel/status", s.withAuth(s.handleTunnelStatus))
	s.mux.HandleFunc("POST /api/tunnel/start", s.withAuth(s.handleTunnelStart))
	s.mux.HandleFunc("POST /api/tunnel/stop", s.withAuth(s.handleTunnelStop))
	s.mux.HandleFunc("GET /api/fs/dirs", s.withAuth(s.handleListDirs))

	s.mux.HandleFunc("GET /api/sessions", s.withAuth(s.handleListSessions))
	s.mux.HandleFunc("POST /api/sessions", s.withAuth(s.handleCreateSession))
	s.mux.HandleFunc("POST /api/sessions/{id}/fork", s.withAuth(s.handleForkSession))
	s.mux.HandleFunc("PATCH /api/sessions/{id}", s.withAuth(s.handlePatchSession))
	s.mux.HandleFunc("GET /api/sessions/{id}/messages", s.withAuth(s.handleListMessages))
	s.mux.HandleFunc("POST /api/sessions/{id}/messages", s.withAuth(s.handleCreateMessage))
	s.mux.HandleFunc("GET /api/sessions/{id}/diff", s.withAuth(s.handleSessionDiff))
	s.mux.HandleFunc("GET /api/sessions/{id}/runtime", s.withAuth(s.handleSessionRuntime))
	s.mux.HandleFunc("POST /api/sessions/{id}/attachments", s.withAuth(s.handleUploadAttachment))
	s.mux.HandleFunc("GET /api/attachments/{id}", s.withAuth(s.handleGetAttachment))
	s.mux.HandleFunc("GET /api/sessions/{id}/draft", s.withAuth(s.handleGetDraft))
	s.mux.HandleFunc("PUT /api/sessions/{id}/draft", s.withAuth(s.handleSaveDraft))

	s.mux.HandleFunc("GET /api/approvals", s.withAuth(s.handleListApprovals))
	s.mux.HandleFunc("POST /api/approvals", s.withAuth(s.handleCreateApproval))
	s.mux.HandleFunc("POST /api/approvals/{id}/decide", s.withAuth(s.handleDecideApproval))

	s.mux.HandleFunc("GET /api/audit", s.withAuth(s.handleListAudit))

	s.mux.HandleFunc("GET /api/tmux/sessions", s.withAuth(s.handleTmuxList))
	s.mux.HandleFunc("POST /api/tmux/sessions", s.withAuth(s.handleTmuxCreate))
	s.mux.HandleFunc("GET /api/tmux/sessions/{name}/capture", s.withAuth(s.handleTmuxCapture))
	s.mux.HandleFunc("POST /api/tmux/sessions/{name}/keys", s.withAuth(s.handleTmuxSendKeys))

	s.mux.HandleFunc("GET /api/codex/status", s.withAuth(s.handleCodexStatus))
	s.mux.HandleFunc("GET /api/codex/threads", s.withAuth(s.handleCodexThreads))
	s.mux.HandleFunc("GET /api/codex/skills", s.withAuth(s.handleCodexSkills))
	s.mux.HandleFunc("GET /api/codex/models", s.withAuth(s.handleCodexModels))
	s.mux.HandleFunc("GET /api/codex/mcp", s.withAuth(s.handleCodexMCP))
	s.mux.HandleFunc("POST /api/codex/mcp/reload", s.withAuth(s.handleCodexMCPReload))
	s.mux.HandleFunc("POST /api/codex/sync", s.withAuth(s.handleCodexSync))
}

func (s *Server) withAuth(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		requireAuth := s.cfg.DeviceToken != "" || tunnel.IsRemoteTunnel(r.Context())
		if requireAuth {
			token := strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")
			if !s.verifyToken(token) {
				writeError(w, http.StatusUnauthorized, "unauthorized", "invalid or missing device token")
				return
			}
		} else if token := strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer "); token != "" {
			// Always reject revoked or invalid bearer tokens when a client explicitly presents one.
			if !s.verifyToken(token) {
				writeError(w, http.StatusUnauthorized, "unauthorized", "device token revoked or invalid")
				return
			}
		}
		next(w, r)
	}
}

// withWSAuth authenticates WebSocket handshakes via Authorization header or Sec-WebSocket-Protocol token.
func (s *Server) withWSAuth(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		requireAuth := s.cfg.DeviceToken != "" || tunnel.IsRemoteTunnel(r.Context())
		if requireAuth {
			token := strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")
			if token == "" {
				for _, part := range strings.Split(r.Header.Get("Sec-WebSocket-Protocol"), ",") {
					p := strings.TrimSpace(part)
					if strings.HasPrefix(p, "codex-remote.token.") {
						token = strings.TrimPrefix(p, "codex-remote.token.")
						break
					}
				}
			}
			if !s.verifyToken(token) {
				writeError(w, http.StatusUnauthorized, "unauthorized", "invalid or missing device token")
				return
			}
		}
		next(w, r)
	}
}

// CloseAllClients non-blockingly disconnects all WebSocket subscribers during shutdown.
func (s *Server) CloseAllClients() {
	s.hubMu.Lock()
	conns := make([]*wsClient, 0, len(s.clients))
	for c := range s.clients {
		conns = append(conns, c)
		delete(s.clients, c)
	}
	s.hubMu.Unlock()

	var wg sync.WaitGroup
	for _, c := range conns {
		wg.Add(1)
		go func(cl *wsClient) {
			defer wg.Done()
			cl.close()
		}(c)
	}
	done := make(chan struct{})
	go func() {
		wg.Wait()
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(1 * time.Second):
	}
}

// BroadcastEvent delivers an event to all connected WebSocket clients without blocking HTTP handlers.
func (s *Server) BroadcastEvent(env model.Envelope) {
	if env.Seq == 0 {
		return
	}
	s.hubMu.RLock()
	conns := make([]*wsClient, 0, len(s.clients))
	for c := range s.clients {
		conns = append(conns, c)
	}
	s.hubMu.RUnlock()

	for _, c := range conns {
		select {
		case c.sendCh <- env:
		default:
			// Slow consumer queue full: disconnect rather than stalling broadcast or HTTP requests.
			s.removeClient(c)
			go c.close()
		}
	}
}

func (s *Server) addClient(c *wsClient) bool {
	s.hubMu.Lock()
	defer s.hubMu.Unlock()
	if len(s.clients) >= maxWSClients {
		return false
	}
	s.clients[c] = struct{}{}
	return true
}

func (s *Server) removeClient(c *wsClient) {
	s.hubMu.Lock()
	delete(s.clients, c)
	s.hubMu.Unlock()
}

func (s *Server) handleHealthz(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
}

func (s *Server) isStrictApproval() bool {
	s.policyMu.RLock()
	defer s.policyMu.RUnlock()
	return s.policy.StrictMode
}

func (s *Server) setStrictApproval(strict bool) {
	s.policyMu.Lock()
	s.policy.StrictMode = strict
	s.cfg.ApprovalStrict = strict
	s.policyMu.Unlock()
}

func (s *Server) handleStatus(w http.ResponseWriter, r *http.Request) {
	_, tailscaleIPs, lanIPs := discoverHostEndpoints("0.0.0.0:7682")
	tunnelURL := ""
	if s.tunnel != nil {
		tunnelURL = s.tunnel.PublicURL()
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"status":        "ok",
		"bindAddr":      s.cfg.BindAddr,
		"seq":           s.store.CurrentSeq(),
		"tmuxAvailable": s.tmux != nil && s.tmux.Available(),
		"codexBridge":   s.codex != nil,
		"strictMode":    s.isStrictApproval(),
		"routes": map[string]any{
			"lan":       lanIPs,
			"tailscale": tailscaleIPs,
			"tunnel":    tunnelURL,
		},
	})
}

func (s *Server) handlePatchPolicy(w http.ResponseWriter, r *http.Request) {
	var req struct {
		StrictMode *bool `json:"strictMode"`
	}
	if err := decodeJSONBody(w, r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid_json", err.Error())
		return
	}
	if req.StrictMode != nil {
		s.setStrictApproval(*req.StrictMode)
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"strictMode": s.isStrictApproval(),
	})
}

func (s *Server) handleWS(w http.ResponseWriter, r *http.Request) {
	conn, err := ws.Upgrade(w, r)
	if err != nil {
		return
	}
	client := &wsClient{
		conn:   conn,
		sendCh: make(chan model.Envelope, clientSendQueue),
	}
	if !s.addClient(client) {
		_ = conn.Close()
		return
	}

	// Dedicated writer goroutine isolates slow clients from broadcasters
	// and emits periodic RFC 6455 Ping frames to keep Funnel/NAT edges alive.
	go func() {
		pingTicker := time.NewTicker(30 * time.Second)
		defer func() {
			pingTicker.Stop()
			s.removeClient(client)
			client.close()
		}()
		for {
			select {
			case env, ok := <-client.sendCh:
				if !ok {
					return
				}
				if err := client.conn.WriteJSON(env); err != nil {
					return
				}
			case <-pingTicker.C:
				if err := client.conn.WriteFrame(ws.OpPing, nil); err != nil {
					return
				}
			}
		}
	}()

	defer func() {
		s.removeClient(client)
		client.close()
	}()

	for {
		_ = conn.SetReadDeadline(time.Now().Add(wsReadIdleTimeout))
		op, payload, err := conn.ReadFrame()
		if err != nil {
			return
		}
		switch op {
		case ws.OpClose:
			return
		case ws.OpPing:
			_ = conn.WriteFrame(ws.OpPong, payload)
		case ws.OpText:
			var frame model.ClientFrame
			if err := json.Unmarshal(payload, &frame); err != nil {
				s.enqueueClient(client, model.Envelope{
					V:    1,
					Type: "error",
					Seq:  s.store.CurrentSeq(),
					Payload: model.EventData{
						Kind: "protocol.invalid_json",
						Data: map[string]string{"message": err.Error()},
					},
					TS: time.Now().UnixMilli(),
				})
				continue
			}
			switch frame.Type {
			case "ping":
				s.enqueueClient(client, model.Envelope{
					V:    1,
					Type: "pong",
					Seq:  s.store.CurrentSeq(),
					TS:   time.Now().UnixMilli(),
				})
			case "hello":
				missed, currentSeq, truncated := s.store.EventsSince(frame.LastSeq)
				if len(missed) > clientSendQueue/2 {
					truncated = true
					missed = nil
				}
				for _, ev := range missed {
					if !s.enqueueClient(client, ev) {
						return
					}
				}
				snapData := map[string]any{
					"sessions":  s.store.ListSessions(),
					"approvals": s.store.ListApprovals("pending"),
					"truncated": truncated,
				}
				if truncated {
					snapData["recentMessages"] = s.store.AllRecentMessages()
				}
				s.enqueueClient(client, model.Envelope{
					V:    1,
					Type: "snapshot",
					Seq:  currentSeq,
					Payload: model.EventData{
						Kind: "sync.ready",
						Data: snapData,
					},
					TS: time.Now().UnixMilli(),
				})
			default:
				s.enqueueClient(client, model.Envelope{
					V:    1,
					Type: "error",
					Seq:  s.store.CurrentSeq(),
					Payload: model.EventData{
						Kind: "protocol.unknown_type",
						Data: map[string]string{"type": frame.Type},
					},
					TS: time.Now().UnixMilli(),
				})
			}
		}
	}
}

func (s *Server) enqueueClient(c *wsClient, env model.Envelope) bool {
	if c.enqueue(env) {
		return true
	}
	s.removeClient(c)
	go c.close()
	return false
}

func decodeJSONBody(w http.ResponseWriter, r *http.Request, dst any) error {
	r.Body = http.MaxBytesReader(w, r.Body, maxBodyBytes)
	return json.NewDecoder(r.Body).Decode(dst)
}

func (s *Server) handleListSessions(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{
		"sessions": s.store.ListSessions(),
		"seq":      s.store.CurrentSeq(),
	})
}

func (s *Server) handleCreateSession(w http.ResponseWriter, r *http.Request) {
	var req struct {
		ID      string `json:"id"`
		HostID  string `json:"hostId"`
		Agent   string `json:"agent"`
		Project string `json:"project"`
		Cwd     string `json:"cwd"`
		Title   string `json:"title"`
		Branch  string `json:"branch"`
		Model   string `json:"model"`
	}
	if err := decodeJSONBody(w, r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid_json", err.Error())
		return
	}
	if req.ID == "" {
		req.ID = newID("sess")
	}
	if req.Agent == "" {
		req.Agent = "codex"
	}
	if req.Title == "" {
		req.Title = req.ID
	}
	if req.Cwd != "" {
		req.Cwd = filepath.Clean(req.Cwd)
		if req.Project == "" {
			req.Project = filepath.Base(req.Cwd)
		}
		if req.Branch == "" {
			req.Branch = detectGitBranch(req.Cwd)
		}
	}
	if req.Branch == "" {
		req.Branch = "main"
	}
	sess, env, err := s.store.UpsertSession(model.Session{
		ID:               req.ID,
		HostID:           req.HostID,
		Agent:            req.Agent,
		Project:          req.Project,
		Cwd:              req.Cwd,
		Title:            req.Title,
		Branch:           req.Branch,
		State:            "idle",
		Model:            req.Model,
		ContextRemaining: 1.0,
	})
	if err != nil {
		writeError(w, http.StatusInternalServerError, "store_error", err.Error())
		return
	}
	s.BroadcastEvent(env)
	writeJSON(w, http.StatusCreated, sess)
}

func (s *Server) handlePatchSession(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	var req struct {
		Agent           string `json:"agent"`
		Model           string `json:"model"`
		ReasoningEffort string `json:"reasoningEffort"`
		PermissionMode  string `json:"permissionMode"`
		State           string `json:"state"`
	}
	if err := decodeJSONBody(w, r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid_json", err.Error())
		return
	}
	if req.ReasoningEffort != "" && !isValidReasoningEffort(req.ReasoningEffort) {
		writeError(w, http.StatusBadRequest, "invalid_effort", "unsupported reasoningEffort value")
		return
	}
	if req.PermissionMode != "" &&
		req.PermissionMode != "read_only" &&
		req.PermissionMode != "workspace_write" &&
		req.PermissionMode != "full_access" {
		writeError(w, http.StatusBadRequest, "invalid_permission_mode", "unsupported permissionMode value")
		return
	}
	if req.State != "" && req.State != "idle" && req.State != "running" && req.State != "approval" && req.State != "archived" {
		writeError(w, http.StatusBadRequest, "invalid_state", "invalid session state")
		return
	}
	if req.Agent != "" {
		if len(s.store.ListAgents()) == 0 {
			s.scanAndSyncAgents()
		}
		ag, ok := s.store.GetAgent(req.Agent)
		if !ok {
			writeError(w, http.StatusBadRequest, "unknown_agent", "agent does not exist")
			return
		}
		if !ag.Enabled {
			writeError(w, http.StatusConflict, "agent_disabled", "agent is disabled")
			return
		}
	}
	sess, env, err := s.store.UpdateSessionConfig(id, strings.TrimSpace(req.Model), req.ReasoningEffort, req.State)
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			writeError(w, http.StatusNotFound, "session_not_found", "session does not exist")
			return
		}
		writeError(w, http.StatusInternalServerError, "store_error", err.Error())
		return
	}
	s.BroadcastEvent(env)
	if req.Agent != "" && req.Agent != sess.Agent {
		if updated, aEnv, aerr := s.store.UpdateSessionAgent(id, req.Agent); aerr == nil {
			sess = updated
			s.BroadcastEvent(aEnv)
		}
		// When switching agents without specifying a model, align session model with the target agent's default.
		if strings.TrimSpace(req.Model) == "" {
			var nextModel string
			if ag, ok := s.store.GetAgent(req.Agent); ok && ag.Driver == "claude" {
				_, defModel, _ := loadClaudeModels()
				nextModel = defModel
			}
			if nextModel != "" {
				if updated, mEnv, merr := s.store.UpdateSessionConfig(id, nextModel, "", ""); merr == nil {
					sess = updated
					s.BroadcastEvent(mEnv)
				}
			}
		}
	}
	if req.PermissionMode != "" {
		if updated, pEnv, perr := s.store.UpdateSessionPermissionMode(id, req.PermissionMode); perr == nil {
			sess = updated
			s.BroadcastEvent(pEnv)
		}
	}
	if req.State == "idle" {
		s.interruptAgentIfRunning(id)
	}
	writeJSON(w, http.StatusOK, sess)
}

func (s *Server) handleUploadAttachment(w http.ResponseWriter, r *http.Request) {
	sessionID := r.PathValue("id")
	if _, ok := s.store.GetSession(sessionID); !ok {
		writeError(w, http.StatusNotFound, "session_not_found", "session does not exist")
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, maxAttachmentSize+64*1024)
	if err := r.ParseMultipartForm(maxAttachmentSize); err != nil {
		writeError(w, http.StatusRequestEntityTooLarge, "file_too_large", "attachment exceeds 5MB limit or invalid multipart form")
		return
	}
	file, header, err := r.FormFile("file")
	if err != nil {
		writeError(w, http.StatusBadRequest, "missing_file", "form field 'file' is required")
		return
	}
	defer file.Close()

	data, err := io.ReadAll(io.LimitReader(file, maxAttachmentSize+1))
	if err != nil {
		writeError(w, http.StatusBadRequest, "read_error", err.Error())
		return
	}
	if int64(len(data)) > maxAttachmentSize {
		writeError(w, http.StatusRequestEntityTooLarge, "file_too_large", "attachment exceeds 5MB limit")
		return
	}

	attID := newID("att")
	cleanName := safeFilenameRe.ReplaceAllString(filepath.Base(header.Filename), "_")
	if cleanName == "" || cleanName == "." || cleanName == ".." {
		cleanName = "upload.bin"
	}
	mimeType := header.Header.Get("Content-Type")
	if mimeType == "" {
		mimeType = http.DetectContentType(data)
	}

	baseDir := s.cfg.DataDir
	if baseDir == "" {
		baseDir = os.TempDir()
	}
	attDir := filepath.Join(baseDir, "attachments", safeFilenameRe.ReplaceAllString(sessionID, "_"))
	if err := os.MkdirAll(attDir, 0o700); err != nil {
		writeError(w, http.StatusInternalServerError, "storage_error", err.Error())
		return
	}
	storagePath := filepath.Join(attDir, attID+"_"+cleanName)
	if err := os.WriteFile(storagePath, data, 0o600); err != nil {
		writeError(w, http.StatusInternalServerError, "storage_error", err.Error())
		return
	}

	att, err := s.store.SaveAttachment(model.Attachment{
		ID:          attID,
		SessionID:   sessionID,
		Name:        cleanName,
		MimeType:    mimeType,
		Size:        int64(len(data)),
		StoragePath: storagePath,
	})
	if err != nil {
		writeError(w, http.StatusInternalServerError, "store_error", err.Error())
		return
	}
	writeJSON(w, http.StatusCreated, att)
}

func (s *Server) handleGetAttachment(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	att, ok := s.store.GetAttachment(id)
	if !ok || att.StoragePath == "" {
		writeError(w, http.StatusNotFound, "attachment_not_found", "attachment does not exist")
		return
	}
	data, err := os.ReadFile(att.StoragePath)
	if err != nil {
		writeError(w, http.StatusNotFound, "attachment_missing", "attachment file unavailable")
		return
	}
	w.Header().Set("Content-Type", att.MimeType)
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Content-Disposition", `inline; filename="`+att.Name+`"`)
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(data)
}

func (s *Server) handleListMessages(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if _, ok := s.store.GetSession(id); !ok {
		writeError(w, http.StatusNotFound, "session_not_found", "session does not exist")
		return
	}
	s.hydrateCodexHistory(r.Context(), id)
	writeJSON(w, http.StatusOK, map[string]any{
		"messages": s.store.ListMessages(id),
	})
}

func (s *Server) handleCreateMessage(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	var req struct {
		Role          string   `json:"role"`
		Kind          string   `json:"kind"`
		Device        string   `json:"device"`
		Content       string   `json:"content"`
		AttachmentIDs []string `json:"attachmentIds"`
	}
	if err := decodeJSONBody(w, r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid_json", err.Error())
		return
	}
	if strings.TrimSpace(req.Content) == "" && len(req.AttachmentIDs) == 0 {
		writeError(w, http.StatusBadRequest, "empty_content", "content or attachmentIds is required")
		return
	}
	if len(req.Content) > maxMessageBytes {
		writeError(w, http.StatusRequestEntityTooLarge, "content_too_large", "message content exceeds 256KB limit")
		return
	}
	var attachments []model.Attachment
	for _, attID := range req.AttachmentIDs {
		if att, ok := s.store.GetAttachment(attID); ok && att.SessionID == id {
			attachments = append(attachments, att)
		}
	}
	if req.Role == "" {
		req.Role = "user"
	}
	if req.Kind == "" {
		req.Kind = "text"
	}
	msg, env, err := s.store.AppendMessage(model.Message{
		ID:          newID("msg"),
		SessionID:   id,
		Role:        req.Role,
		Kind:        req.Kind,
		Device:      req.Device,
		Content:     req.Content,
		Attachments: attachments,
	})
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			writeError(w, http.StatusNotFound, "session_not_found", "session does not exist")
			return
		}
		writeError(w, http.StatusInternalServerError, "store_error", err.Error())
		return
	}
	s.BroadcastEvent(env)
	if req.Role == "user" {
		if sess, ok := s.store.GetSession(id); ok {
			s.dispatchToAgent(sess, req.Content)
		}
	}
	writeJSON(w, http.StatusCreated, msg)
}

func (s *Server) handleGetDraft(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	draft, ok := s.store.GetDraft(id)
	if !ok {
		writeJSON(w, http.StatusOK, model.Draft{SessionKey: id, Text: ""})
		return
	}
	writeJSON(w, http.StatusOK, draft)
}

func (s *Server) handleSaveDraft(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	var req struct {
		Text string `json:"text"`
	}
	if err := decodeJSONBody(w, r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid_json", err.Error())
		return
	}
	draft, err := s.store.SaveDraft(id, req.Text)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "store_error", err.Error())
		return
	}
	writeJSON(w, http.StatusOK, draft)
}

func (s *Server) handleListApprovals(w http.ResponseWriter, r *http.Request) {
	stateFilter := r.URL.Query().Get("state")
	writeJSON(w, http.StatusOK, map[string]any{
		"approvals": s.store.ListApprovals(stateFilter),
	})
}

func (s *Server) handleCreateApproval(w http.ResponseWriter, r *http.Request) {
	var req struct {
		SessionID  string `json:"sessionId"`
		Kind       string `json:"kind"`
		Command    string `json:"command"`
		TargetPath string `json:"targetPath"`
		Reason     string `json:"reason"`
		RequestID  string `json:"requestId"`
	}
	if err := decodeJSONBody(w, r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid_json", err.Error())
		return
	}
	if req.SessionID == "" {
		writeError(w, http.StatusBadRequest, "missing_session", "sessionId is required")
		return
	}
	if req.RequestID == "" {
		req.RequestID = newID("req")
	}

	risk := "medium"
	reason := req.Reason
	initialState := "pending"
	switch req.Kind {
	case "file_write":
		verdict, err := s.policy.EvaluateFileWrite(req.TargetPath)
		if err != nil {
			writeError(w, http.StatusForbidden, "outside_workspace", verdict.Reason)
			return
		}
		risk = verdict.Risk
		if reason == "" {
			reason = verdict.Reason
		}
		if !verdict.RequireApproval {
			initialState = "approved"
		}
	default:
		req.Kind = "command"
		verdict := s.policy.EvaluateCommand(req.Command)
		risk = verdict.Risk
		if reason == "" {
			reason = verdict.Reason
		}
		if !verdict.RequireApproval {
			initialState = "approved"
		}
	}

	ap, env, created, err := s.store.CreateApproval(model.Approval{
		ID:         newID("apr"),
		SessionID:  req.SessionID,
		Kind:       req.Kind,
		Command:    req.Command,
		TargetPath: req.TargetPath,
		Reason:     reason,
		Risk:       risk,
		State:      initialState,
		RequestID:  req.RequestID,
	})
	if err != nil {
		writeError(w, http.StatusInternalServerError, "store_error", err.Error())
		return
	}
	if created {
		s.BroadcastEvent(env)
		writeJSON(w, http.StatusCreated, ap)
		return
	}
	writeJSON(w, http.StatusOK, ap)
}

func (s *Server) handleDecideApproval(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	var req struct {
		Decision  string `json:"decision"` // "approved" | "rejected"
		Actor     string `json:"actor"`
		RequestID string `json:"requestId"`
	}
	if err := decodeJSONBody(w, r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid_json", err.Error())
		return
	}
	if req.Decision != "approved" && req.Decision != "rejected" {
		writeError(w, http.StatusBadRequest, "invalid_decision", "decision must be approved or rejected")
		return
	}
	if req.Actor == "" {
		req.Actor = "mobile"
	}

	ap, env, err := s.store.DecideApproval(id, req.Decision, req.Actor, req.RequestID)
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			writeError(w, http.StatusNotFound, "approval_not_found", "approval does not exist")
			return
		}
		if errors.Is(err, store.ErrAlreadyDecided) {
			writeError(w, http.StatusConflict, "already_decided", "approval was already decided")
			return
		}
		if errors.Is(err, store.ErrDuplicateRequest) {
			writeError(w, http.StatusConflict, "duplicate_request_id", "decision requestId already bound to another approval")
			return
		}
		writeError(w, http.StatusInternalServerError, "store_error", err.Error())
		return
	}
	s.BroadcastEvent(env)
	s.respondCodexApproval(ap.ID, req.Decision)
	if sess, ok := s.store.GetSession(ap.SessionID); ok {
		s.codexMu.Lock()
		_, hasActiveTurn := s.activeTurns[ap.SessionID]
		s.codexMu.Unlock()
		nextState := "idle"
		if hasActiveTurn {
			nextState = "running"
		}
		if updatedSess, sessEnv, uerr := s.store.UpdateSessionConfig(sess.ID, "", "", nextState); uerr == nil {
			_ = updatedSess
			s.BroadcastEvent(sessEnv)
		}
	}
	writeJSON(w, http.StatusOK, ap)
}

func (s *Server) handleListAudit(w http.ResponseWriter, r *http.Request) {
	limit := 50
	if raw := r.URL.Query().Get("limit"); raw != "" {
		if n, err := strconv.Atoi(raw); err == nil && n > 0 {
			if n > 500 {
				n = 500
			}
			limit = n
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"entries": s.store.ListAudit(limit),
	})
}

func (s *Server) handleTmuxList(w http.ResponseWriter, r *http.Request) {
	list, err := s.tmux.ListSessions(r.Context())
	if err != nil {
		status := http.StatusInternalServerError
		if errors.Is(err, adapter.ErrTmuxUnavailable) {
			status = http.StatusServiceUnavailable
		}
		writeError(w, status, "tmux_error", err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"sessions": list})
}

func (s *Server) handleTmuxCreate(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Name    string `json:"name"`
		Cwd     string `json:"cwd"`
		Command string `json:"command"`
	}
	if err := decodeJSONBody(w, r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid_json", err.Error())
		return
	}
	if req.Cwd != "" {
		if _, err := s.policy.EvaluateFileWrite(req.Cwd); err != nil {
			writeError(w, http.StatusForbidden, "outside_workspace", "cwd is outside allowed workspaces")
			return
		}
	}
	if strings.TrimSpace(req.Command) != "" {
		v := s.policy.EvaluateCommand(req.Command)
		if v.Risk == "high" {
			writeError(w, http.StatusForbidden, "approval_required", v.Reason)
			return
		}
	}
	if err := s.tmux.CreateSession(r.Context(), req.Name, req.Cwd, req.Command); err != nil {
		status := http.StatusInternalServerError
		if errors.Is(err, adapter.ErrTmuxUnavailable) {
			status = http.StatusServiceUnavailable
		}
		writeError(w, status, "tmux_error", err.Error())
		return
	}
	writeJSON(w, http.StatusCreated, map[string]any{"name": req.Name})
}

func (s *Server) handleTmuxCapture(w http.ResponseWriter, r *http.Request) {
	name := r.PathValue("name")
	lines := 120
	if raw := r.URL.Query().Get("lines"); raw != "" {
		if n, err := strconv.Atoi(raw); err == nil && n > 0 {
			if n > maxTmuxCaptureLen {
				n = maxTmuxCaptureLen
			}
			lines = n
		}
	}
	out, err := s.tmux.CapturePane(r.Context(), name, lines)
	if err != nil {
		status := http.StatusInternalServerError
		if errors.Is(err, adapter.ErrTmuxUnavailable) {
			status = http.StatusServiceUnavailable
		}
		writeError(w, status, "tmux_error", err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"name": name, "output": out})
}

func (s *Server) handleTmuxSendKeys(w http.ResponseWriter, r *http.Request) {
	name := r.PathValue("name")
	var req struct {
		Keys       string `json:"keys"`
		Enter      bool   `json:"enter"`
		ApprovalID string `json:"approvalId"`
	}
	if err := decodeJSONBody(w, r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid_json", err.Error())
		return
	}
	// Enforce approval policy before executing shell commands in tmux.
	if req.Enter && !isSafeControlKey(req.Keys) {
		v := s.policy.EvaluateCommand(req.Keys)
		if v.RequireApproval {
			if !s.isApprovalGranted(req.ApprovalID, req.Keys) {
				writeError(w, http.StatusForbidden, "approval_required", v.Reason)
				return
			}
		}
	}
	if err := s.tmux.SendKeys(r.Context(), name, req.Keys, req.Enter); err != nil {
		status := http.StatusInternalServerError
		if errors.Is(err, adapter.ErrTmuxUnavailable) {
			status = http.StatusServiceUnavailable
		}
		writeError(w, status, "tmux_error", err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func isSafeControlKey(keys string) bool {
	switch keys {
	case "C-c", "C-d", "Escape", "Tab", "Up", "Down":
		return true
	default:
		return false
	}
}

func (s *Server) isApprovalGranted(approvalID, command string) bool {
	if approvalID == "" {
		return false
	}
	for _, ap := range s.store.ListApprovals("approved") {
		if ap.ID == approvalID && ap.Command == command {
			return true
		}
	}
	return false
}

// ===== Codex App Server Bridge Endpoints =====

func (s *Server) handleCodexStatus(w http.ResponseWriter, r *http.Request) {
	if s.codex == nil {
		writeError(w, http.StatusServiceUnavailable, "codex_unconfigured", "codex bridge is not configured")
		return
	}
	_, info, err := s.codex.EnsureStarted(r.Context())
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, "codex_unavailable", err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"status": "connected",
		"info":   json.RawMessage(info),
	})
}

func (s *Server) handleCodexThreads(w http.ResponseWriter, r *http.Request) {
	if s.codex == nil {
		writeError(w, http.StatusServiceUnavailable, "codex_unconfigured", "codex bridge is not configured")
		return
	}
	limit := 20
	if raw := r.URL.Query().Get("limit"); raw != "" {
		if n, err := strconv.Atoi(raw); err == nil && n > 0 && n <= 100 {
			limit = n
		}
	}
	client, _, err := s.codex.EnsureStarted(r.Context())
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, "codex_unavailable", err.Error())
		return
	}
	raw, err := client.ListThreads(r.Context(), limit)
	if err != nil {
		writeError(w, http.StatusBadGateway, "codex_rpc_error", err.Error())
		return
	}
	writeJSON(w, http.StatusOK, json.RawMessage(raw))
}

func (s *Server) handleCodexSkills(w http.ResponseWriter, r *http.Request) {
	if s.codex == nil {
		writeError(w, http.StatusServiceUnavailable, "codex_unconfigured", "codex bridge is not configured")
		return
	}
	client, _, err := s.codex.EnsureStarted(r.Context())
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, "codex_unavailable", err.Error())
		return
	}
	raw, err := client.ListSkills(r.Context())
	if err != nil {
		writeError(w, http.StatusBadGateway, "codex_rpc_error", err.Error())
		return
	}

	var parsed struct {
		Data []struct {
			Cwd    string `json:"cwd"`
			Skills []struct {
				Name        string `json:"name"`
				Description string `json:"description"`
				Scope       string `json:"scope"`
				Enabled     bool   `json:"enabled"`
				Interface   *struct {
					DisplayName      string `json:"displayName"`
					ShortDescription string `json:"shortDescription"`
				} `json:"interface"`
			} `json:"skills"`
		} `json:"data"`
	}
	if err := json.Unmarshal(raw, &parsed); err != nil {
		writeJSON(w, http.StatusOK, json.RawMessage(raw))
		return
	}

	type flatSkill struct {
		Name        string `json:"name"`
		DisplayName string `json:"displayName"`
		Description string `json:"description"`
		Scope       string `json:"scope"`
		Enabled     bool   `json:"enabled"`
	}
	seen := make(map[string]struct{})
	skills := make([]flatSkill, 0)
	for _, group := range parsed.Data {
		for _, sk := range group.Skills {
			if sk.Name == "" {
				continue
			}
			if _, dup := seen[sk.Name]; dup {
				continue
			}
			seen[sk.Name] = struct{}{}
			display := sk.Name
			desc := sk.Description
			if sk.Interface != nil {
				if sk.Interface.DisplayName != "" {
					display = sk.Interface.DisplayName
				}
				if sk.Interface.ShortDescription != "" {
					desc = sk.Interface.ShortDescription
				}
			}
			skills = append(skills, flatSkill{
				Name:        sk.Name,
				DisplayName: display,
				Description: desc,
				Scope:       sk.Scope,
				Enabled:     sk.Enabled,
			})
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"data": skills})
}

func isValidReasoningEffort(v string) bool {
	switch v {
	case "none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra", "persistent":
		return true
	default:
		return false
	}
}

func (s *Server) handleCodexModels(w http.ResponseWriter, r *http.Request) {
	if s.codex == nil {
		writeError(w, http.StatusServiceUnavailable, "codex_unconfigured", "codex bridge is not configured")
		return
	}
	client, _, err := s.codex.EnsureStarted(r.Context())
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, "codex_unavailable", err.Error())
		return
	}
	rawModels, err := client.ListModels(r.Context())
	if err != nil {
		writeError(w, http.StatusBadGateway, "codex_rpc_error", err.Error())
		return
	}
	var defaultModel, defaultEffort string
	if rawCfg, cerr := client.ReadConfig(r.Context()); cerr == nil {
		var parsedCfg struct {
			Config struct {
				Model           string `json:"model"`
				ReasoningEffort string `json:"model_reasoning_effort"`
			} `json:"config"`
		}
		if json.Unmarshal(rawCfg, &parsedCfg) == nil {
			defaultModel = parsedCfg.Config.Model
			defaultEffort = parsedCfg.Config.ReasoningEffort
		}
	}
	var parsedModels struct {
		Data json.RawMessage `json:"data"`
	}
	_ = json.Unmarshal(rawModels, &parsedModels)
	if len(parsedModels.Data) == 0 {
		parsedModels.Data = json.RawMessage("[]")
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"data":                   parsedModels.Data,
		"defaultModel":           defaultModel,
		"defaultReasoningEffort": defaultEffort,
	})
}

func (s *Server) handleCodexSync(w http.ResponseWriter, r *http.Request) {
	if s.codex == nil {
		writeError(w, http.StatusServiceUnavailable, "codex_unconfigured", "codex bridge is not configured")
		return
	}
	client, _, err := s.codex.EnsureStarted(r.Context())
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, "codex_unavailable", err.Error())
		return
	}
	raw, err := client.ListThreads(r.Context(), 20)
	if err != nil {
		writeError(w, http.StatusBadGateway, "codex_rpc_error", err.Error())
		return
	}

	var parsed struct {
		Data []struct {
			ID              string `json:"id"`
			Name            string `json:"name"`
			Preview         string `json:"preview"`
			Title           string `json:"title"`
			Cwd             string `json:"cwd"`
			Model           string `json:"model"`
			ReasoningEffort string `json:"reasoningEffort"`
			UpdatedAt       int64  `json:"updatedAt"`
			GitInfo         *struct {
				Branch string `json:"branch"`
			} `json:"gitInfo"`
		} `json:"data"`
	}
	if err := json.Unmarshal(raw, &parsed); err != nil {
		writeError(w, http.StatusBadGateway, "codex_parse_error", err.Error())
		return
	}

	synced := make([]model.Session, 0, len(parsed.Data))
	for _, th := range parsed.Data {
		if th.ID == "" {
			continue
		}
		title := strings.TrimSpace(th.Name)
		if title == "" {
			title = strings.TrimSpace(th.Title)
		}
		if title == "" {
			title = extractCleanPreview(th.Preview)
		}
		if title == "" {
			title = th.ID
		}
		if len([]rune(title)) > 48 {
			title = string([]rune(title)[:48]) + "…"
		}
		project := filepath.Base(th.Cwd)
		if project == "." || project == "/" || project == "" {
			project = "codex"
		}
		branch := "main"
		if th.GitInfo != nil && th.GitInfo.Branch != "" {
			branch = th.GitInfo.Branch
		}
		updatedMs := th.UpdatedAt
		// codex app-server returns Unix seconds (10 digits); normalize to milliseconds.
		if updatedMs > 0 && updatedMs < 1_000_000_000_000 {
			updatedMs *= 1000
		}
		sess, env, err := s.store.UpsertSession(model.Session{
			ID:               "codex_" + th.ID,
			HostID:           "local-host",
			Agent:            "codex",
			Project:          project,
			Cwd:              th.Cwd,
			Title:            title,
			Branch:           branch,
			State:            "idle",
			Model:            th.Model,
			ReasoningEffort:  th.ReasoningEffort,
			ContextRemaining: 1.0,
			UpdatedAt:        updatedMs,
		})
		if err != nil {
			continue
		}
		s.BroadcastEvent(env)
		synced = append(synced, sess)
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"synced":   len(synced),
		"sessions": synced,
	})
}

func extractCleanPreview(preview string) string {
	p := strings.TrimSpace(preview)
	if p == "" {
		return ""
	}
	if idx := strings.LastIndex(p, "User message:"); idx != -1 {
		tail := strings.TrimSpace(p[idx+len("User message:"):])
		if tail != "" {
			return strings.Split(tail, "\n")[0]
		}
	}
	return strings.TrimSpace(strings.Split(p, "\n")[0])
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func writeError(w http.ResponseWriter, status int, code, message string) {
	writeJSON(w, status, map[string]any{
		"error": map[string]string{
			"code":    code,
			"message": message,
		},
	})
}

func newID(prefix string) string {
	var b [6]byte
	_, _ = rand.Read(b[:])
	return prefix + "_" + hex.EncodeToString(b[:])
}
