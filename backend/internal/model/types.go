package model

import "encoding/json"

// Session represents a Codex, Claude Code, or tmux coding session on the host.
type Session struct {
	ID               string  `json:"id"`
	HostID           string  `json:"hostId"`
	Agent            string  `json:"agent"` // "codex" | "claude" | "tmux"
	Project          string  `json:"project"`
	Cwd              string  `json:"cwd"`
	Title            string  `json:"title"`
	Branch           string  `json:"branch"`
	State            string  `json:"state"` // "idle" | "running" | "approval" | "archived"
	Model            string  `json:"model"`
	ReasoningEffort  string  `json:"reasoningEffort,omitempty"` // "low" | "medium" | "high"
	PermissionMode   string  `json:"permissionMode,omitempty"`  // "read_only" | "workspace_write" | "full_access"
	ContextRemaining float64 `json:"contextRemaining"`          // 0.0 - 1.0
	LastSeq          int64   `json:"lastSeq"`
	UpdatedAt        int64   `json:"updatedAt"`
}

// Attachment represents an uploaded image or file attached to a session message.
type Attachment struct {
	ID          string `json:"id"`
	SessionID   string `json:"sessionId"`
	Name        string `json:"name"`
	MimeType    string `json:"mimeType"`
	Size        int64  `json:"size"`
	StoragePath string `json:"-"`
	CreatedAt   int64  `json:"createdAt"`
}

// Message represents a single chat turn, tool call, or diff event inside a session.
type Message struct {
	ID          string          `json:"id"`
	SessionID   string          `json:"sessionId"`
	Seq         int64           `json:"seq"`
	Role        string          `json:"role"` // "user" | "assistant" | "tool" | "system"
	Kind        string          `json:"kind"` // "text" | "diff" | "tool" | "terminal"
	Agent       string          `json:"agent,omitempty"`
	Device      string          `json:"device,omitempty"`
	Content     string          `json:"content"`
	Attachments []Attachment    `json:"attachments,omitempty"`
	DiffJSON    json.RawMessage `json:"diffJson,omitempty"`
	CreatedAt   int64           `json:"createdAt"`
}

// AgentProfile represents a discovered or user-configured CLI coding agent (Codex, Claude Code, Gemini, custom CLI).
type AgentProfile struct {
	ID          string   `json:"id"`
	Name        string   `json:"name"`
	Driver      string   `json:"driver"` // "codex" | "claude" | "cli"
	Binary      string   `json:"binary"`
	Args        []string `json:"args,omitempty"`
	Description string   `json:"description,omitempty"`
	Detected    bool     `json:"detected"`
	Enabled     bool     `json:"enabled"`
	BuiltIn     bool     `json:"builtIn"`
	CreatedAt   int64    `json:"createdAt"`
}

// Approval tracks a human-in-the-loop authorization request.
// RequestID is immutable (create idempotency); DecisionRequestID tracks decision idempotency separately.
type Approval struct {
	ID                string          `json:"id"`
	SessionID         string          `json:"sessionId"`
	Kind              string          `json:"kind"` // "command" | "file_write" | "mcp_oauth"
	Command           string          `json:"command,omitempty"`
	TargetPath        string          `json:"targetPath,omitempty"`
	Reason            string          `json:"reason"`
	PayloadJSON       json.RawMessage `json:"payloadJson,omitempty"`
	Risk              string          `json:"risk"`  // "low" | "medium" | "high"
	State             string          `json:"state"` // "pending" | "approved" | "rejected" | "expired"
	RequestID         string          `json:"requestId"`
	DecisionRequestID string          `json:"decisionRequestId,omitempty"`
	DecidedBy         string          `json:"decidedBy,omitempty"`
	CreatedAt         int64           `json:"createdAt"`
	DecidedAt         int64           `json:"decidedAt,omitempty"`
}

// Draft persists unsent composer text per session for disconnect/reconnect continuity.
type Draft struct {
	SessionKey string `json:"sessionKey"`
	Text       string `json:"text"`
	UpdatedAt  int64  `json:"updatedAt"`
}

// AuditEntry is an append-only record of sensitive operations and approval decisions.
type AuditEntry struct {
	ID     int64  `json:"id"`
	Actor  string `json:"actor"`
	Action string `json:"action"`
	Target string `json:"target"`
	Result string `json:"result"`
	TS     int64  `json:"ts"`
}

// PairedDevice represents a mobile or desktop device bound via one-time pairing code.
// Plaintext token is NEVER stored; only TokenHash (SHA-256 hex) is persisted.
type PairedDevice struct {
	ID          string `json:"id"`
	Name        string `json:"name"`
	Platform    string `json:"platform"`
	TokenHash   string `json:"tokenHash,omitempty"`
	TokenPrefix string `json:"tokenPrefix"`
	CreatedAt   int64  `json:"createdAt"`
	LastSeenAt  int64  `json:"lastSeenAt"`
	Revoked     bool   `json:"revoked"`
}

// Envelope is the canonical WebSocket message frame defined in ARCHITECTURE.md.
type Envelope struct {
	V         int       `json:"v"`
	Type      string    `json:"type"` // "event" | "snapshot" | "pong" | "error"
	Seq       int64     `json:"seq"`
	SessionID string    `json:"sessionId,omitempty"`
	Payload   EventData `json:"payload"`
	TS        int64     `json:"ts"`
}

// EventData carries the event kind and structured payload.
type EventData struct {
	Kind string `json:"kind"`
	Data any    `json:"data,omitempty"`
}

// ClientFrame is an inbound WebSocket message from mobile/desktop clients.
type ClientFrame struct {
	Type      string `json:"type"` // "hello" | "ping"
	LastSeq   int64  `json:"lastSeq,omitempty"`
	RequestID string `json:"requestId,omitempty"`
}

// SubagentRun tracks a subagent spawned or messaged within a Codex session.
type SubagentRun struct {
	ID          string `json:"id"`
	Name        string `json:"name"`
	Prompt      string `json:"prompt,omitempty"`
	Status      string `json:"status"` // "running" | "completed" | "failed"
	ThreadID    string `json:"threadId,omitempty"`
	StartedAt   int64  `json:"startedAt"`
	CompletedAt int64  `json:"completedAt,omitempty"`
}

// ToolInvocation tracks an MCP tool call or Skill activation inside a session.
type ToolInvocation struct {
	ID          string `json:"id"`
	Kind        string `json:"kind"` // "mcp" | "skill"
	Server      string `json:"server,omitempty"`
	Name        string `json:"name"`
	Status      string `json:"status"` // "running" | "completed" | "failed"
	Detail      string `json:"detail,omitempty"`
	Count       int    `json:"count"`
	StartedAt   int64  `json:"startedAt"`
	CompletedAt int64  `json:"completedAt,omitempty"`
}

// ExecutionStep represents a live or completed reasoning, command, file, MCP, skill, or subagent step.
type ExecutionStep struct {
	ID          string `json:"id"`
	Kind        string `json:"kind"` // "reasoning" | "command" | "mcp" | "file" | "subagent" | "skill" | "plan"
	Title       string `json:"title"`
	Status      string `json:"status"` // "running" | "completed" | "failed"
	Output      string `json:"output,omitempty"`
	ExitCode    *int   `json:"exitCode,omitempty"`
	DurationMs  int64  `json:"durationMs,omitempty"`
	StartedAt   int64  `json:"startedAt"`
	CompletedAt int64  `json:"completedAt,omitempty"`
}

// SessionRuntime aggregates live subagent, MCP, Skill, and execution step activity for one session.
type SessionRuntime struct {
	SessionID  string           `json:"sessionId"`
	Subagents  []SubagentRun    `json:"subagents"`
	MCPCalls   []ToolInvocation `json:"mcpCalls"`
	SkillCalls []ToolInvocation `json:"skillCalls"`
	Steps      []ExecutionStep  `json:"steps"`
	UpdatedAt  int64            `json:"updatedAt"`
}
