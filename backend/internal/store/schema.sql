-- Reference SQLite schema matching ARCHITECTURE.md & TECH_DESIGN.md.
-- Used as the canonical migration contract when switching from FileStore to SQLite.

CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    host_id TEXT NOT NULL,
    agent TEXT NOT NULL,
    project TEXT NOT NULL,
    cwd TEXT NOT NULL,
    title TEXT NOT NULL,
    branch TEXT NOT NULL DEFAULT 'main',
    state TEXT NOT NULL DEFAULT 'idle',
    model TEXT NOT NULL DEFAULT '',
    context_remaining REAL NOT NULL DEFAULT 1.0,
    last_seq INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS messages (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    role TEXT NOT NULL,
    kind TEXT NOT NULL,
    device TEXT NOT NULL DEFAULT '',
    content TEXT NOT NULL,
    diff_json TEXT,
    created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_messages_session_seq ON messages(session_id, seq);

CREATE TABLE IF NOT EXISTS approvals (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    command TEXT,
    target_path TEXT,
    reason TEXT NOT NULL,
    payload_json TEXT,
    risk TEXT NOT NULL,
    state TEXT NOT NULL,
    request_id TEXT UNIQUE NOT NULL,
    decided_by TEXT,
    created_at INTEGER NOT NULL,
    decided_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_approvals_session_state ON approvals(session_id, state);

CREATE TABLE IF NOT EXISTS mcp_servers (
    name TEXT PRIMARY KEY,
    transport TEXT NOT NULL,
    state TEXT NOT NULL,
    oauth_state TEXT NOT NULL DEFAULT '',
    updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS skills (
    name TEXT PRIMARY KEY,
    enabled INTEGER NOT NULL DEFAULT 0,
    source TEXT NOT NULL DEFAULT '',
    synced_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS drafts (
    session_key TEXT PRIMARY KEY,
    text TEXT NOT NULL,
    attachments_json TEXT,
    updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS audit_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    actor TEXT NOT NULL,
    action TEXT NOT NULL,
    target TEXT NOT NULL,
    result TEXT NOT NULL,
    ts INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_log_ts ON audit_log(ts);
