export type PermissionMode = 'read_only' | 'workspace_write' | 'full_access';

export interface Session {
  id: string;
  hostId: string;
  agent: 'codex' | 'claude' | 'tmux' | string;
  project: string;
  cwd: string;
  title: string;
  branch: string;
  state: 'idle' | 'running' | 'approval' | 'archived' | string;
  model: string;
  reasoningEffort?: 'low' | 'medium' | 'high' | string;
  permissionMode?: PermissionMode | string;
  contextRemaining: number;
  lastSeq: number;
  updatedAt: number;
}

export interface Attachment {
  id: string;
  sessionId: string;
  name: string;
  mimeType: string;
  size: number;
  createdAt: number;
}

export interface AgentProfile {
  id: string;
  name: string;
  driver: 'codex' | 'claude' | 'cli' | string;
  binary: string;
  args?: string[];
  description?: string;
  detected: boolean;
  enabled: boolean;
  builtIn: boolean;
  createdAt: number;
}

export interface Message {
  id: string;
  sessionId: string;
  seq: number;
  role: 'user' | 'assistant' | 'tool' | 'system' | string;
  kind: 'text' | 'diff' | 'tool' | 'terminal' | string;
  agent?: string;
  device?: string;
  content: string;
  attachments?: Attachment[];
  diffJson?: unknown;
  createdAt: number;
}

export interface Approval {
  id: string;
  sessionId: string;
  kind: 'command' | 'file_write' | 'mcp_oauth' | string;
  command?: string;
  targetPath?: string;
  reason: string;
  risk: 'low' | 'medium' | 'high' | string;
  state: 'pending' | 'approved' | 'rejected' | 'expired' | string;
  requestId: string;
  decisionRequestId?: string;
  decidedBy?: string;
  createdAt: number;
  decidedAt?: number;
}

export interface Draft {
  sessionKey: string;
  text: string;
  updatedAt: number;
}

export interface AuditEntry {
  id: number;
  actor: string;
  action: string;
  target: string;
  result: string;
  ts: number;
}

export interface CodexModelEffort {
  reasoningEffort: string;
  description?: string;
}

export interface CodexModel {
  id: string;
  model: string;
  displayName: string;
  description: string;
  hidden: boolean;
  isDefault: boolean;
  defaultReasoningEffort: string;
  supportedReasoningEfforts: CodexModelEffort[];
}

export interface HostRoutes {
  lan?: string[];
  tailscale?: string[];
  tunnel?: string;
}

export interface HostStatus {
  status: string;
  bindAddr: string;
  seq: number;
  tmuxAvailable: boolean;
  codexBridge: boolean;
  strictMode: boolean;
  routes?: HostRoutes;
}

export interface TmuxSession {
  name: string;
  windows: number;
  attached: boolean;
}

export interface MCPServerInfo {
  name: string;
  status: 'running' | 'error' | 'auth_required' | string;
  toolsCount: number;
  error?: string;
  authStatus: string;
  version?: string;
}

export interface GitDiffFile {
  path: string;
  additions: number;
  deletions: number;
  patch: string;
}

export interface SubagentRun {
  id: string;
  name: string;
  prompt?: string;
  status: 'running' | 'completed' | 'failed' | string;
  threadId?: string;
  startedAt: number;
  completedAt?: number;
}

export interface ToolInvocation {
  id: string;
  kind: 'mcp' | 'skill' | string;
  server?: string;
  name: string;
  status: 'running' | 'completed' | 'failed' | string;
  detail?: string;
  count: number;
  startedAt: number;
  completedAt?: number;
}

export interface ExecutionStep {
  id: string;
  kind: 'reasoning' | 'command' | 'mcp' | 'file' | 'subagent' | 'skill' | 'plan' | string;
  title: string;
  status: 'running' | 'completed' | 'failed' | string;
  output?: string;
  exitCode?: number;
  durationMs?: number;
  startedAt: number;
  completedAt?: number;
}

export interface SessionRuntime {
  sessionId: string;
  subagents: SubagentRun[];
  mcpCalls: ToolInvocation[];
  skillCalls: ToolInvocation[];
  steps?: ExecutionStep[];
  updatedAt: number;
}

export interface PairedDevice {
  id: string;
  name: string;
  platform: string;
  tokenPrefix: string;
  createdAt: number;
  lastSeenAt: number;
  revoked: boolean;
}

export interface PairingStartResponse {
  code: string;
  expiresAt: number;
  hostName: string;
  tailscaleIPs: string[];
  lanIPs: string[];
  endpoints: string[];
}

export interface TunnelStatus {
  state: 'stopped' | 'starting' | 'needs_login' | 'running' | 'error' | string;
  hostname: string;
  funnelEnabled: boolean;
  funnelActive: boolean;
  authUrl?: string;
  tailscaleIp?: string;
  dnsName?: string;
  publicUrl?: string;
  lastError?: string;
}

export interface Envelope {
  v: number;
  type: 'event' | 'snapshot' | 'pong' | 'error' | string;
  seq: number;
  sessionId?: string;
  payload: {
    kind: string;
    data?: unknown;
  };
  ts: number;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Runtime contract parser for host CodexModel entries from model/list. */
export function parseCodexModel(raw: unknown): CodexModel | null {
  if (!isRecord(raw) || typeof raw.id !== 'string' || raw.id === '') {
    return null;
  }
  const efforts: CodexModelEffort[] = Array.isArray(raw.supportedReasoningEfforts)
    ? raw.supportedReasoningEfforts
        .filter((e): e is Record<string, unknown> => isRecord(e) && typeof e.reasoningEffort === 'string')
        .map((e) => ({
          reasoningEffort: e.reasoningEffort as string,
          description: typeof e.description === 'string' ? e.description : undefined,
        }))
    : [];
  return {
    id: raw.id,
    model: typeof raw.model === 'string' ? raw.model : raw.id,
    displayName: typeof raw.displayName === 'string' && raw.displayName ? raw.displayName : raw.id,
    description: typeof raw.description === 'string' ? raw.description : '',
    hidden: raw.hidden === true,
    isDefault: raw.isDefault === true,
    defaultReasoningEffort:
      typeof raw.defaultReasoningEffort === 'string' && raw.defaultReasoningEffort
        ? raw.defaultReasoningEffort
        : (efforts[0]?.reasoningEffort ?? 'medium'),
    supportedReasoningEfforts: efforts,
  };
}

/** Runtime contract parser for Session objects coming from agentd. */
export function parseSession(raw: unknown): Session | null {
  if (!isRecord(raw) || typeof raw.id !== 'string' || raw.id === '') {
    return null;
  }
  return {
    id: raw.id,
    hostId: typeof raw.hostId === 'string' ? raw.hostId : 'local-host',
    agent: typeof raw.agent === 'string' ? raw.agent : 'codex',
    project: typeof raw.project === 'string' ? raw.project : '',
    cwd: typeof raw.cwd === 'string' ? raw.cwd : '',
    title: typeof raw.title === 'string' ? raw.title : raw.id,
    branch: typeof raw.branch === 'string' ? raw.branch : 'main',
    state: typeof raw.state === 'string' ? raw.state : 'idle',
    model: typeof raw.model === 'string' ? raw.model : '',
    reasoningEffort: typeof raw.reasoningEffort === 'string' ? raw.reasoningEffort : undefined,
    permissionMode: typeof raw.permissionMode === 'string' ? raw.permissionMode : undefined,
    contextRemaining: typeof raw.contextRemaining === 'number' ? raw.contextRemaining : 1,
    lastSeq: typeof raw.lastSeq === 'number' ? raw.lastSeq : 0,
    updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : Date.now(),
  };
}

export function parseAttachment(raw: unknown): Attachment | null {
  if (!isRecord(raw) || typeof raw.id !== 'string' || typeof raw.name !== 'string') {
    return null;
  }
  return {
    id: raw.id,
    sessionId: typeof raw.sessionId === 'string' ? raw.sessionId : '',
    name: raw.name,
    mimeType: typeof raw.mimeType === 'string' ? raw.mimeType : 'application/octet-stream',
    size: typeof raw.size === 'number' ? raw.size : 0,
    createdAt: typeof raw.createdAt === 'number' ? raw.createdAt : Date.now(),
  };
}

/** Runtime contract parser for Message objects coming from agentd. */
export function parseMessage(raw: unknown): Message | null {
  if (
    !isRecord(raw) ||
    typeof raw.id !== 'string' ||
    typeof raw.sessionId !== 'string' ||
    typeof raw.content !== 'string'
  ) {
    return null;
  }
  const attachments = Array.isArray(raw.attachments)
    ? raw.attachments.map(parseAttachment).filter((a): a is Attachment => a !== null)
    : undefined;
  return {
    id: raw.id,
    sessionId: raw.sessionId,
    seq: typeof raw.seq === 'number' ? raw.seq : 0,
    role: typeof raw.role === 'string' ? raw.role : 'assistant',
    kind: typeof raw.kind === 'string' ? raw.kind : 'text',
    agent: typeof raw.agent === 'string' ? raw.agent : undefined,
    device: typeof raw.device === 'string' ? raw.device : undefined,
    content: raw.content,
    attachments: attachments && attachments.length > 0 ? attachments : undefined,
    diffJson: raw.diffJson,
    createdAt: typeof raw.createdAt === 'number' ? raw.createdAt : Date.now(),
  };
}

/** Runtime contract parser for Approval objects coming from agentd. */
export function parseApproval(raw: unknown): Approval | null {
  if (
    !isRecord(raw) ||
    typeof raw.id !== 'string' ||
    typeof raw.sessionId !== 'string' ||
    typeof raw.state !== 'string'
  ) {
    return null;
  }
  return {
    id: raw.id,
    sessionId: raw.sessionId,
    kind: typeof raw.kind === 'string' ? raw.kind : 'command',
    command: typeof raw.command === 'string' ? raw.command : undefined,
    targetPath: typeof raw.targetPath === 'string' ? raw.targetPath : undefined,
    reason: typeof raw.reason === 'string' ? raw.reason : '',
    risk: typeof raw.risk === 'string' ? raw.risk : 'medium',
    state: raw.state,
    requestId: typeof raw.requestId === 'string' ? raw.requestId : '',
    decisionRequestId: typeof raw.decisionRequestId === 'string' ? raw.decisionRequestId : undefined,
    decidedBy: typeof raw.decidedBy === 'string' ? raw.decidedBy : undefined,
    createdAt: typeof raw.createdAt === 'number' ? raw.createdAt : Date.now(),
    decidedAt: typeof raw.decidedAt === 'number' ? raw.decidedAt : undefined,
  };
}

/** Runtime contract parser for WebSocket Envelope frames. */
export function parseEnvelope(raw: unknown): Envelope | null {
  if (!isRecord(raw) || typeof raw.type !== 'string' || typeof raw.v !== 'number') {
    return null;
  }
  const payload = isRecord(raw.payload)
    ? { kind: typeof raw.payload.kind === 'string' ? raw.payload.kind : '', data: raw.payload.data }
    : { kind: '' };

  return {
    v: raw.v,
    type: raw.type,
    seq: typeof raw.seq === 'number' ? raw.seq : 0,
    sessionId: typeof raw.sessionId === 'string' ? raw.sessionId : undefined,
    payload,
    ts: typeof raw.ts === 'number' ? raw.ts : Date.now(),
  };
}

/** Deduplicates and sorts session messages by seq/createdAt to guarantee zero duplicate rendering on reconnect. */
export function mergeMessages(existing: Message[], incoming: Message[]): Message[] {
  const map = new Map<string, Message>();
  for (const m of existing) {
    map.set(m.id, m);
  }
  for (const m of incoming) {
    map.set(m.id, m);
  }
  return Array.from(map.values()).sort((a, b) => {
    if (a.seq !== b.seq) return a.seq - b.seq;
    if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
    return a.id.localeCompare(b.id);
  });
}

/** Upserts a session into the list and keeps deterministic UpdatedAt desc, ID asc ordering. */
export function upsertSessionList(existing: Session[], incoming: Session): Session[] {
  const map = new Map<string, Session>();
  for (const s of existing) {
    map.set(s.id, s);
  }
  map.set(incoming.id, incoming);
  return Array.from(map.values()).sort((a, b) => {
    if (a.updatedAt !== b.updatedAt) return b.updatedAt - a.updatedAt;
    return a.id.localeCompare(b.id);
  });
}
