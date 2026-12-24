package store

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"sort"
	"sync"
	"time"

	"codex-remote/backend/internal/model"
)

var (
	ErrNotFound         = errors.New("not found")
	ErrAlreadyDecided   = errors.New("approval already decided")
	ErrDuplicateRequest = errors.New("duplicate request id")
	ErrDeviceNotRevoked = errors.New("device must be revoked before deletion")
)

const (
	maxEventLogSize    = 2000
	maxMessagesPerSess = 500
	maxAuditLogEntries = 5000
)

type persistedState struct {
	Seq         int64                         `json:"seq"`
	AuditSeq    int64                         `json:"auditSeq"`
	Sessions    map[string]model.Session      `json:"sessions"`
	Messages    map[string][]model.Message    `json:"messages"`
	Approvals   map[string]model.Approval     `json:"approvals"`
	Drafts      map[string]model.Draft        `json:"drafts"`
	Attachments map[string]model.Attachment   `json:"attachments"`
	Devices     map[string]model.PairedDevice `json:"devices"`
	Agents      map[string]model.AgentProfile `json:"agents"`
	AuditLog    []model.AuditEntry            `json:"auditLog"`
	Events      []model.Envelope              `json:"events"`
}

// Store provides thread-safe, atomic-persisted state for sessions, messages, approvals, drafts, and audit logs.
type Store struct {
	mu            sync.RWMutex
	filePath      string
	state         persistedState
	reqIndex      map[string]string // create requestId -> approval ID
	decisionIndex map[string]string // decisionRequestId -> approval ID
}

// Open initializes a Store backed by a JSON snapshot file inside dataDir (empty dataDir runs in-memory).
func Open(dataDir string) (*Store, error) {
	s := &Store{
		state: persistedState{
			Sessions:    make(map[string]model.Session),
			Messages:    make(map[string][]model.Message),
			Approvals:   make(map[string]model.Approval),
			Drafts:      make(map[string]model.Draft),
			Attachments: make(map[string]model.Attachment),
			Devices:     make(map[string]model.PairedDevice),
			Agents:      make(map[string]model.AgentProfile),
		},
		reqIndex:      make(map[string]string),
		decisionIndex: make(map[string]string),
	}

	if dataDir != "" {
		if err := os.MkdirAll(dataDir, 0o700); err != nil {
			return nil, err
		}
		s.filePath = filepath.Join(dataDir, "agentd-state.json")
		if raw, err := os.ReadFile(s.filePath); err == nil && len(raw) > 0 {
			if err := json.Unmarshal(raw, &s.state); err != nil {
				return nil, err
			}
			if s.state.Sessions == nil {
				s.state.Sessions = make(map[string]model.Session)
			}
			if s.state.Messages == nil {
				s.state.Messages = make(map[string][]model.Message)
			}
			if s.state.Approvals == nil {
				s.state.Approvals = make(map[string]model.Approval)
			}
			if s.state.Drafts == nil {
				s.state.Drafts = make(map[string]model.Draft)
			}
			if s.state.Attachments == nil {
				s.state.Attachments = make(map[string]model.Attachment)
			}
			if s.state.Devices == nil {
				s.state.Devices = make(map[string]model.PairedDevice)
			}
			if s.state.Agents == nil {
				s.state.Agents = make(map[string]model.AgentProfile)
			}
			for id, ap := range s.state.Approvals {
				if ap.RequestID != "" {
					s.reqIndex[ap.RequestID] = id
				}
				if ap.DecisionRequestID != "" {
					s.decisionIndex[ap.DecisionRequestID] = id
				}
			}
		} else if err != nil && !errors.Is(err, os.ErrNotExist) {
			return nil, err
		}
	}

	return s, nil
}

func (s *Store) persistLocked() error {
	if s.filePath == "" {
		return nil
	}
	raw, err := json.MarshalIndent(s.state, "", "  ")
	if err != nil {
		return err
	}
	tmp := s.filePath + ".tmp"
	if err := os.WriteFile(tmp, raw, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, s.filePath)
}

func (s *Store) appendEventLocked(sessionID, kind string, data any) model.Envelope {
	s.state.Seq++
	env := model.Envelope{
		V:         1,
		Type:      "event",
		Seq:       s.state.Seq,
		SessionID: sessionID,
		Payload:   model.EventData{Kind: kind, Data: data},
		TS:        time.Now().UnixMilli(),
	}
	s.state.Events = append(s.state.Events, env)
	if len(s.state.Events) > maxEventLogSize {
		s.state.Events = s.state.Events[len(s.state.Events)-maxEventLogSize:]
	}
	return env
}

// UpsertSession creates or updates a session and emits a session.updated event.
func (s *Store) UpsertSession(sess model.Session) (model.Session, model.Envelope, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	now := time.Now().UnixMilli()
	if sess.UpdatedAt == 0 {
		sess.UpdatedAt = now
	}
	if sess.State == "" {
		sess.State = "idle"
	}
	env := s.appendEventLocked(sess.ID, "session.updated", sess)
	sess.LastSeq = env.Seq
	s.state.Sessions[sess.ID] = sess
	if err := s.persistLocked(); err != nil {
		return model.Session{}, model.Envelope{}, err
	}
	return sess, env, nil
}

// ListSessions returns all sessions stably sorted by UpdatedAt desc, ID asc.
func (s *Store) ListSessions() []model.Session {
	s.mu.RLock()
	defer s.mu.RUnlock()

	out := make([]model.Session, 0, len(s.state.Sessions))
	for _, sess := range s.state.Sessions {
		out = append(out, sess)
	}
	sort.SliceStable(out, func(i, j int) bool {
		if out[i].UpdatedAt != out[j].UpdatedAt {
			return out[i].UpdatedAt > out[j].UpdatedAt
		}
		return out[i].ID < out[j].ID
	})
	return out
}

// GetSession fetches a session by ID.
func (s *Store) GetSession(id string) (model.Session, bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	sess, ok := s.state.Sessions[id]
	return sess, ok
}

// UpdateSessionConfig updates mutable session preferences (model, reasoningEffort, state) and broadcasts session.updated.
func (s *Store) UpdateSessionConfig(id, modelName, reasoningEffort, state string) (model.Session, model.Envelope, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	sess, ok := s.state.Sessions[id]
	if !ok {
		return model.Session{}, model.Envelope{}, ErrNotFound
	}
	if modelName != "" {
		sess.Model = modelName
	}
	if reasoningEffort != "" {
		sess.ReasoningEffort = reasoningEffort
	}
	if state != "" {
		sess.State = state
	}
	sess.UpdatedAt = time.Now().UnixMilli()
	env := s.appendEventLocked(sess.ID, "session.updated", sess)
	sess.LastSeq = env.Seq
	s.state.Sessions[id] = sess
	if err := s.persistLocked(); err != nil {
		return model.Session{}, model.Envelope{}, err
	}
	return sess, env, nil
}

// UpdateSessionPermissionMode updates a session's agent permission mode and broadcasts session.updated.
func (s *Store) UpdateSessionPermissionMode(id, permissionMode string) (model.Session, model.Envelope, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	sess, ok := s.state.Sessions[id]
	if !ok {
		return model.Session{}, model.Envelope{}, ErrNotFound
	}
	sess.PermissionMode = permissionMode
	sess.UpdatedAt = time.Now().UnixMilli()
	env := s.appendEventLocked(sess.ID, "session.updated", sess)
	sess.LastSeq = env.Seq
	s.state.Sessions[id] = sess
	if err := s.persistLocked(); err != nil {
		return model.Session{}, model.Envelope{}, err
	}
	return sess, env, nil
}

// UpdateSessionAgent switches the active agent on a session while preserving all chat history.
func (s *Store) UpdateSessionAgent(id, agentID string) (model.Session, model.Envelope, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	sess, ok := s.state.Sessions[id]
	if !ok {
		return model.Session{}, model.Envelope{}, ErrNotFound
	}
	if sess.Agent != agentID {
		sess.Agent = agentID
		sess.Model = ""
	}
	sess.UpdatedAt = time.Now().UnixMilli()
	env := s.appendEventLocked(sess.ID, "session.updated", sess)
	sess.LastSeq = env.Seq
	s.state.Sessions[id] = sess
	if err := s.persistLocked(); err != nil {
		return model.Session{}, model.Envelope{}, err
	}
	return sess, env, nil
}

// UpsertAgent creates or updates an AgentProfile and persists state.
func (s *Store) UpsertAgent(ag model.AgentProfile) (model.AgentProfile, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	if ag.CreatedAt == 0 {
		ag.CreatedAt = time.Now().UnixMilli()
	}
	s.state.Agents[ag.ID] = ag
	if err := s.persistLocked(); err != nil {
		return model.AgentProfile{}, err
	}
	return ag, nil
}

// GetAgent fetches an AgentProfile by ID.
func (s *Store) GetAgent(id string) (model.AgentProfile, bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	ag, ok := s.state.Agents[id]
	return ag, ok
}

// ListAgents returns all configured/scanned agents (built-ins first, then custom by CreatedAt).
func (s *Store) ListAgents() []model.AgentProfile {
	s.mu.RLock()
	defer s.mu.RUnlock()

	out := make([]model.AgentProfile, 0, len(s.state.Agents))
	for _, ag := range s.state.Agents {
		out = append(out, ag)
	}
	sort.SliceStable(out, func(i, j int) bool {
		if out[i].BuiltIn != out[j].BuiltIn {
			return out[i].BuiltIn
		}
		if out[i].Detected != out[j].Detected {
			return out[i].Detected
		}
		if out[i].CreatedAt != out[j].CreatedAt {
			return out[i].CreatedAt < out[j].CreatedAt
		}
		return out[i].ID < out[j].ID
	})
	return out
}

// DeleteAgent removes a custom (non-built-in) agent profile.
func (s *Store) DeleteAgent(id string) error {
	s.mu.Lock()
	defer s.mu.Unlock()

	ag, ok := s.state.Agents[id]
	if !ok {
		return ErrNotFound
	}
	if ag.BuiltIn {
		return errors.New("built-in agent cannot be deleted; disable it instead")
	}
	delete(s.state.Agents, id)
	return s.persistLocked()
}

// SaveAttachment records attachment metadata after the binary payload has been written to disk.
func (s *Store) SaveAttachment(att model.Attachment) (model.Attachment, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	if att.CreatedAt == 0 {
		att.CreatedAt = time.Now().UnixMilli()
	}
	s.state.Attachments[att.ID] = att
	if err := s.persistLocked(); err != nil {
		return model.Attachment{}, err
	}
	return att, nil
}

// GetAttachment fetches stored attachment metadata by ID.
func (s *Store) GetAttachment(id string) (model.Attachment, bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	att, ok := s.state.Attachments[id]
	return att, ok
}

// RegisterDevice stores a newly paired device (hashed token only) and appends an audit log entry.
func (s *Store) RegisterDevice(dev model.PairedDevice) (model.PairedDevice, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	now := time.Now().UnixMilli()
	if dev.CreatedAt == 0 {
		dev.CreatedAt = now
	}
	if dev.LastSeenAt == 0 {
		dev.LastSeenAt = now
	}
	s.state.Devices[dev.ID] = dev
	s.state.AuditSeq++
	s.state.AuditLog = append(s.state.AuditLog, model.AuditEntry{
		ID:     s.state.AuditSeq,
		Actor:  dev.Name,
		Action: "device.paired",
		Target: dev.ID + ":" + dev.Platform,
		Result: "paired",
		TS:     now,
	})
	if len(s.state.AuditLog) > maxAuditLogEntries {
		s.state.AuditLog = s.state.AuditLog[len(s.state.AuditLog)-maxAuditLogEntries:]
	}
	if err := s.persistLocked(); err != nil {
		return model.PairedDevice{}, err
	}
	return dev, nil
}

// ListDevices returns all paired devices sorted by CreatedAt desc.
func (s *Store) ListDevices() []model.PairedDevice {
	s.mu.RLock()
	defer s.mu.RUnlock()

	out := make([]model.PairedDevice, 0, len(s.state.Devices))
	for _, d := range s.state.Devices {
		out = append(out, d)
	}
	sort.SliceStable(out, func(i, j int) bool {
		if out[i].CreatedAt != out[j].CreatedAt {
			return out[i].CreatedAt > out[j].CreatedAt
		}
		return out[i].ID < out[j].ID
	})
	return out
}

// MatchDeviceTokenHash verifies whether tokenHash belongs to an active (non-revoked) paired device.
func (s *Store) MatchDeviceTokenHash(tokenHash string) (model.PairedDevice, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()

	for id, d := range s.state.Devices {
		if !d.Revoked && d.TokenHash != "" && d.TokenHash == tokenHash {
			d.LastSeenAt = time.Now().UnixMilli()
			s.state.Devices[id] = d
			return d, true
		}
	}
	return model.PairedDevice{}, false
}

// RevokeDevice marks a paired device as revoked and records an audit entry.
func (s *Store) RevokeDevice(id, actor string) (model.PairedDevice, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	d, ok := s.state.Devices[id]
	if !ok {
		return model.PairedDevice{}, ErrNotFound
	}
	d.Revoked = true
	s.state.Devices[id] = d

	now := time.Now().UnixMilli()
	s.state.AuditSeq++
	s.state.AuditLog = append(s.state.AuditLog, model.AuditEntry{
		ID:     s.state.AuditSeq,
		Actor:  actor,
		Action: "device.revoked",
		Target: d.ID + ":" + d.Name,
		Result: "revoked",
		TS:     now,
	})
	if len(s.state.AuditLog) > maxAuditLogEntries {
		s.state.AuditLog = s.state.AuditLog[len(s.state.AuditLog)-maxAuditLogEntries:]
	}
	if err := s.persistLocked(); err != nil {
		return model.PairedDevice{}, err
	}
	return d, nil
}

// DeleteDevice removes a revoked paired device from storage and records an audit entry.
func (s *Store) DeleteDevice(id, actor string) error {
	s.mu.Lock()
	defer s.mu.Unlock()

	d, ok := s.state.Devices[id]
	if !ok {
		return ErrNotFound
	}
	if !d.Revoked {
		return ErrDeviceNotRevoked
	}
	delete(s.state.Devices, id)

	now := time.Now().UnixMilli()
	s.state.AuditSeq++
	s.state.AuditLog = append(s.state.AuditLog, model.AuditEntry{
		ID:     s.state.AuditSeq,
		Actor:  actor,
		Action: "device.deleted",
		Target: d.ID + ":" + d.Name,
		Result: "deleted",
		TS:     now,
	})
	if len(s.state.AuditLog) > maxAuditLogEntries {
		s.state.AuditLog = s.state.AuditLog[len(s.state.AuditLog)-maxAuditLogEntries:]
	}
	return s.persistLocked()
}

// AppendMessage appends a message to a session (with bounded history) and emits a message.created event.
func (s *Store) AppendMessage(msg model.Message) (model.Message, model.Envelope, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	sess, ok := s.state.Sessions[msg.SessionID]
	if !ok {
		return model.Message{}, model.Envelope{}, ErrNotFound
	}
	if msg.CreatedAt == 0 {
		msg.CreatedAt = time.Now().UnixMilli()
	}
	env := s.appendEventLocked(msg.SessionID, "message.created", nil)
	msg.Seq = env.Seq
	env.Payload.Data = msg
	s.state.Events[len(s.state.Events)-1] = env

	msgs := append(s.state.Messages[msg.SessionID], msg)
	if len(msgs) > maxMessagesPerSess {
		msgs = msgs[len(msgs)-maxMessagesPerSess:]
	}
	s.state.Messages[msg.SessionID] = msgs
	sess.LastSeq = env.Seq
	sess.UpdatedAt = msg.CreatedAt
	s.state.Sessions[msg.SessionID] = sess

	if err := s.persistLocked(); err != nil {
		return model.Message{}, model.Envelope{}, err
	}
	return msg, env, nil
}

// ListMessages returns messages for a session.
func (s *Store) ListMessages(sessionID string) []model.Message {
	s.mu.RLock()
	defer s.mu.RUnlock()

	src := s.state.Messages[sessionID]
	out := make([]model.Message, len(src))
	copy(out, src)
	return out
}

// AllRecentMessages returns a snapshot map of recent messages per session (used when reconnect catch-up is truncated).
func (s *Store) AllRecentMessages() map[string][]model.Message {
	s.mu.RLock()
	defer s.mu.RUnlock()

	out := make(map[string][]model.Message, len(s.state.Messages))
	for sid, msgs := range s.state.Messages {
		cp := make([]model.Message, len(msgs))
		copy(cp, msgs)
		out[sid] = cp
	}
	return out
}

// CreateApproval records a pending approval request with immutable requestId idempotency.
func (s *Store) CreateApproval(ap model.Approval) (model.Approval, model.Envelope, bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	if ap.RequestID != "" {
		if existingID, exists := s.reqIndex[ap.RequestID]; exists {
			return s.state.Approvals[existingID], model.Envelope{}, false, nil
		}
	}
	if ap.CreatedAt == 0 {
		ap.CreatedAt = time.Now().UnixMilli()
	}
	if ap.State == "" {
		ap.State = "pending"
	}
	s.state.Approvals[ap.ID] = ap
	if ap.RequestID != "" {
		s.reqIndex[ap.RequestID] = ap.ID
	}
	if ap.State == "pending" {
		if sess, ok := s.state.Sessions[ap.SessionID]; ok {
			sess.State = "approval"
			sess.UpdatedAt = ap.CreatedAt
			s.state.Sessions[ap.SessionID] = sess
		}
	}
	env := s.appendEventLocked(ap.SessionID, "approval.created", ap)
	if err := s.persistLocked(); err != nil {
		return model.Approval{}, model.Envelope{}, false, err
	}
	return ap, env, true, nil
}

// DecideApproval transitions a pending approval to approved or rejected and writes an audit entry.
// RequestID remains immutable; decisionRequestID is tracked in a separate decisionIndex for idempotency.
func (s *Store) DecideApproval(approvalID, decision, actor, decisionRequestID string) (model.Approval, model.Envelope, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	ap, ok := s.state.Approvals[approvalID]
	if !ok {
		return model.Approval{}, model.Envelope{}, ErrNotFound
	}
	if decisionRequestID != "" {
		if existingID, exists := s.decisionIndex[decisionRequestID]; exists {
			if existingID == approvalID {
				return s.state.Approvals[existingID], model.Envelope{}, nil
			}
			return model.Approval{}, model.Envelope{}, ErrDuplicateRequest
		}
	}
	if ap.State != "pending" {
		return ap, model.Envelope{}, ErrAlreadyDecided
	}

	now := time.Now().UnixMilli()
	ap.State = decision
	ap.DecidedBy = actor
	ap.DecidedAt = now
	if decisionRequestID != "" {
		ap.DecisionRequestID = decisionRequestID
		s.decisionIndex[decisionRequestID] = ap.ID
	}
	s.state.Approvals[approvalID] = ap

	if sess, ok := s.state.Sessions[ap.SessionID]; ok {
		sess.State = "idle"
		sess.UpdatedAt = now
		s.state.Sessions[ap.SessionID] = sess
	}

	s.state.AuditSeq++
	s.state.AuditLog = append(s.state.AuditLog, model.AuditEntry{
		ID:     s.state.AuditSeq,
		Actor:  actor,
		Action: "approval." + decision,
		Target: ap.ID + ":" + ap.Command + ap.TargetPath,
		Result: decision,
		TS:     now,
	})
	if len(s.state.AuditLog) > maxAuditLogEntries {
		s.state.AuditLog = s.state.AuditLog[len(s.state.AuditLog)-maxAuditLogEntries:]
	}

	env := s.appendEventLocked(ap.SessionID, "approval.decided", ap)
	if err := s.persistLocked(); err != nil {
		return model.Approval{}, model.Envelope{}, err
	}
	return ap, env, nil
}

// ListApprovals returns approvals filtered optionally by state.
func (s *Store) ListApprovals(stateFilter string) []model.Approval {
	s.mu.RLock()
	defer s.mu.RUnlock()

	out := make([]model.Approval, 0, len(s.state.Approvals))
	for _, ap := range s.state.Approvals {
		if stateFilter != "" && ap.State != stateFilter {
			continue
		}
		out = append(out, ap)
	}
	sort.SliceStable(out, func(i, j int) bool {
		if out[i].CreatedAt != out[j].CreatedAt {
			return out[i].CreatedAt > out[j].CreatedAt
		}
		return out[i].ID < out[j].ID
	})
	return out
}

// SaveDraft persists unsent draft text per sessionKey.
func (s *Store) SaveDraft(sessionKey, text string) (model.Draft, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	d := model.Draft{
		SessionKey: sessionKey,
		Text:       text,
		UpdatedAt:  time.Now().UnixMilli(),
	}
	s.state.Drafts[sessionKey] = d
	if err := s.persistLocked(); err != nil {
		return model.Draft{}, err
	}
	return d, nil
}

// GetDraft retrieves the saved draft for a sessionKey.
func (s *Store) GetDraft(sessionKey string) (model.Draft, bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	d, ok := s.state.Drafts[sessionKey]
	return d, ok
}

// ListAudit returns recent append-only audit entries (newest first).
func (s *Store) ListAudit(limit int) []model.AuditEntry {
	s.mu.RLock()
	defer s.mu.RUnlock()

	n := len(s.state.AuditLog)
	if limit <= 0 || limit > n {
		limit = n
	}
	out := make([]model.AuditEntry, 0, limit)
	for i := n - 1; i >= n-limit; i-- {
		out = append(out, s.state.AuditLog[i])
	}
	return out
}

// EventsSince returns events with Seq > lastSeq, the latest seq, and whether the window was truncated.
func (s *Store) EventsSince(lastSeq int64) ([]model.Envelope, int64, bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()

	truncated := false
	if len(s.state.Events) > 0 && lastSeq < s.state.Events[0].Seq-1 {
		truncated = true
	}

	var out []model.Envelope
	for _, ev := range s.state.Events {
		if ev.Seq > lastSeq {
			out = append(out, ev)
		}
	}
	return out, s.state.Seq, truncated
}

// CurrentSeq returns the latest event sequence number.
func (s *Store) CurrentSeq() int64 {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.state.Seq
}
