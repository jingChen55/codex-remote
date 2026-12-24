import {
  AgentProfile,
  Approval,
  Attachment,
  AuditEntry,
  CodexModel,
  Draft,
  GitDiffFile,
  HostStatus,
  MCPServerInfo,
  Message,
  PairedDevice,
  PairingStartResponse,
  Session,
  SessionRuntime,
  TmuxSession,
  TunnelStatus,
  parseApproval,
  parseAttachment,
  parseCodexModel,
  parseMessage,
  parseSession,
} from '../types/protocol';

export interface ClientConfig {
  baseUrl: string; // "" for same-origin proxy, or "http://100.64.x.y:7681"
  token: string;
}

export class ApiError extends Error {
  status: number;
  code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export class AgentClient {
  private cfg: ClientConfig;

  constructor(cfg: ClientConfig) {
    this.cfg = {
      baseUrl: cfg.baseUrl.replace(/\/+$/, ''),
      token: cfg.token.trim(),
    };
  }

  private async request<T>(method: string, path: string, body?: unknown, timeoutMs?: number): Promise<T> {
    const headers: Record<string, string> = {};
    if (this.cfg.token) {
      headers['Authorization'] = `Bearer ${this.cfg.token}`;
    }
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }

    const controller = timeoutMs ? new AbortController() : null;
    const timer = controller && timeoutMs ? window.setTimeout(() => controller.abort(), timeoutMs) : null;
    let res: Response;
    try {
      res = await fetch(`${this.cfg.baseUrl}${path}`, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: controller?.signal,
      });
    } finally {
      if (timer !== null) window.clearTimeout(timer);
    }

    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const errObj = (data as { error?: { code?: string; message?: string } }).error;
      throw new ApiError(
        res.status,
        errObj?.code ?? 'http_error',
        errObj?.message ?? `HTTP ${res.status}`,
      );
    }
    return data as T;
  }

  async getStatus(): Promise<HostStatus> {
    return this.request<HostStatus>('GET', '/api/status');
  }

  async updatePolicy(strictMode: boolean): Promise<{ strictMode: boolean }> {
    return this.request<{ strictMode: boolean }>('PATCH', '/api/policy', { strictMode });
  }

  async listSessions(): Promise<{ sessions: Session[]; seq: number }> {
    const res = await this.request<{ sessions?: unknown[]; seq?: number }>('GET', '/api/sessions');
    const sessions = (res.sessions ?? [])
      .map(parseSession)
      .filter((s): s is Session => s !== null);
    return { sessions, seq: typeof res.seq === 'number' ? res.seq : 0 };
  }

  async createSession(input: {
    title: string;
    project?: string;
    cwd?: string;
    agent?: string;
    branch?: string;
  }): Promise<Session> {
    const raw = await this.request<unknown>('POST', '/api/sessions', input);
    const parsed = parseSession(raw);
    if (!parsed) throw new ApiError(500, 'contract_error', 'invalid session response');
    return parsed;
  }

  async forkSession(sessionId: string, upToMessageId?: string): Promise<Session> {
    const raw = await this.request<unknown>(
      'POST',
      `/api/sessions/${encodeURIComponent(sessionId)}/fork`,
      upToMessageId ? { upToMessageId } : {},
    );
    const parsed = parseSession(raw);
    if (!parsed) throw new ApiError(500, 'contract_error', 'invalid forked session response');
    return parsed;
  }

  async syncCodex(): Promise<{ synced: number; sessions: Session[] }> {
    const res = await this.request<{ synced?: number; sessions?: unknown[] }>('POST', '/api/codex/sync');
    const sessions = (res.sessions ?? [])
      .map(parseSession)
      .filter((s): s is Session => s !== null);
    return { synced: typeof res.synced === 'number' ? res.synced : sessions.length, sessions };
  }

  async getCodexSkills(): Promise<unknown> {
    return this.request<unknown>('GET', '/api/codex/skills');
  }

  async getCodexMCP(): Promise<MCPServerInfo[]> {
    const res = await this.request<{ servers?: MCPServerInfo[] }>('GET', '/api/codex/mcp');
    return res.servers ?? [];
  }

  async reloadCodexMCP(): Promise<void> {
    await this.request('POST', '/api/codex/mcp/reload');
  }

  async getSessionDiff(sessionId: string): Promise<{ cwd: string; files: GitDiffFile[] }> {
    const res = await this.request<{ cwd?: string; files?: GitDiffFile[] }>(
      'GET',
      `/api/sessions/${encodeURIComponent(sessionId)}/diff`,
    );
    return { cwd: res.cwd ?? '', files: res.files ?? [] };
  }

  async getCodexModels(): Promise<{
    models: CodexModel[];
    defaultModel: string;
    defaultReasoningEffort: string;
  }> {
    const res = await this.request<{
      data?: unknown[];
      defaultModel?: string;
      defaultReasoningEffort?: string;
    }>('GET', '/api/codex/models');
    const models = (res.data ?? [])
      .map(parseCodexModel)
      .filter((m): m is CodexModel => m !== null && !m.hidden);
    return {
      models,
      defaultModel: typeof res.defaultModel === 'string' ? res.defaultModel : '',
      defaultReasoningEffort: typeof res.defaultReasoningEffort === 'string' ? res.defaultReasoningEffort : '',
    };
  }

  async listMessages(sessionId: string): Promise<Message[]> {
    const res = await this.request<{ messages?: unknown[] }>(
      'GET',
      `/api/sessions/${encodeURIComponent(sessionId)}/messages`,
    );
    return (res.messages ?? [])
      .map(parseMessage)
      .filter((m): m is Message => m !== null);
  }

  async getSessionRuntime(sessionId: string): Promise<SessionRuntime> {
    return this.request<SessionRuntime>('GET', `/api/sessions/${encodeURIComponent(sessionId)}/runtime`);
  }

  async updateSession(
    sessionId: string,
    patch: { agent?: string; model?: string; reasoningEffort?: string; permissionMode?: string; state?: string },
  ): Promise<Session> {
    const raw = await this.request<unknown>('PATCH', `/api/sessions/${encodeURIComponent(sessionId)}`, patch);
    const parsed = parseSession(raw);
    if (!parsed) throw new ApiError(500, 'contract_error', 'invalid session response');
    return parsed;
  }

  async uploadAttachment(sessionId: string, file: File): Promise<Attachment> {
    const form = new FormData();
    form.append('file', file);
    const headers: Record<string, string> = {};
    if (this.cfg.token) {
      headers['Authorization'] = `Bearer ${this.cfg.token}`;
    }
    const res = await fetch(`${this.cfg.baseUrl}/api/sessions/${encodeURIComponent(sessionId)}/attachments`, {
      method: 'POST',
      headers,
      body: form,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const errObj = (data as { error?: { code?: string; message?: string } }).error;
      throw new ApiError(res.status, errObj?.code ?? 'upload_error', errObj?.message ?? `HTTP ${res.status}`);
    }
    const parsed = parseAttachment(data);
    if (!parsed) throw new ApiError(500, 'contract_error', 'invalid attachment response');
    return parsed;
  }

  attachmentUrl(attachmentId: string): string {
    return `${this.cfg.baseUrl}/api/attachments/${encodeURIComponent(attachmentId)}`;
  }

  async sendMessage(sessionId: string, content: string, device: string, attachmentIds?: string[]): Promise<Message> {
    const raw = await this.request<unknown>(
      'POST',
      `/api/sessions/${encodeURIComponent(sessionId)}/messages`,
      { role: 'user', kind: 'text', device, content, attachmentIds },
    );
    const parsed = parseMessage(raw);
    if (!parsed) throw new ApiError(500, 'contract_error', 'invalid message response');
    return parsed;
  }

  async getDraft(sessionId: string): Promise<Draft> {
    return this.request<Draft>('GET', `/api/sessions/${encodeURIComponent(sessionId)}/draft`);
  }

  async saveDraft(sessionId: string, text: string): Promise<Draft> {
    return this.request<Draft>('PUT', `/api/sessions/${encodeURIComponent(sessionId)}/draft`, { text });
  }

  async listApprovals(state = ''): Promise<Approval[]> {
    const q = state ? `?state=${encodeURIComponent(state)}` : '';
    const res = await this.request<{ approvals?: unknown[] }>('GET', `/api/approvals${q}`);
    return (res.approvals ?? [])
      .map(parseApproval)
      .filter((a): a is Approval => a !== null);
  }

  async createApproval(input: {
    sessionId: string;
    kind: 'command' | 'file_write';
    command?: string;
    targetPath?: string;
    reason?: string;
    requestId: string;
  }): Promise<Approval> {
    const raw = await this.request<unknown>('POST', '/api/approvals', input);
    const parsed = parseApproval(raw);
    if (!parsed) throw new ApiError(500, 'contract_error', 'invalid approval response');
    return parsed;
  }

  async decideApproval(
    approvalId: string,
    decision: 'approved' | 'rejected',
    actor: string,
    requestId: string,
  ): Promise<Approval> {
    const raw = await this.request<unknown>(
      'POST',
      `/api/approvals/${encodeURIComponent(approvalId)}/decide`,
      { decision, actor, requestId },
    );
    const parsed = parseApproval(raw);
    if (!parsed) throw new ApiError(500, 'contract_error', 'invalid approval response');
    return parsed;
  }

  async listAudit(limit = 50): Promise<AuditEntry[]> {
    const res = await this.request<{ entries?: AuditEntry[] }>('GET', `/api/audit?limit=${limit}`);
    return res.entries ?? [];
  }

  async startPairing(): Promise<PairingStartResponse> {
    return this.request<PairingStartResponse>('POST', '/api/pairing/start');
  }

  async claimPairing(
    code: string,
    name: string,
    platform: string,
    timeoutMs = 8000,
  ): Promise<{ device: PairedDevice; token: string }> {
    return this.request<{ device: PairedDevice; token: string }>(
      'POST',
      '/api/pairing/claim',
      {
        code,
        name,
        platform,
      },
      timeoutMs,
    );
  }

  async listDevices(): Promise<PairedDevice[]> {
    const res = await this.request<{ devices?: PairedDevice[] }>('GET', '/api/devices');
    return res.devices ?? [];
  }

  async revokeDevice(id: string): Promise<PairedDevice> {
    return this.request<PairedDevice>('POST', `/api/devices/${encodeURIComponent(id)}/revoke`);
  }

  async getTunnelStatus(): Promise<TunnelStatus> {
    return this.request<TunnelStatus>('GET', '/api/tunnel/status');
  }

  async startTunnel(opts?: { hostname?: string; authKey?: string; funnel?: boolean }): Promise<TunnelStatus> {
    return this.request<TunnelStatus>('POST', '/api/tunnel/start', opts ?? { funnel: true });
  }

  async stopTunnel(): Promise<TunnelStatus> {
    return this.request<TunnelStatus>('POST', '/api/tunnel/stop');
  }

  async listDirs(path?: string): Promise<{
    current: string;
    parent: string;
    home: string;
    isGit: boolean;
    dirs: Array<{ name: string; path: string; isGit: boolean }>;
  }> {
    const q = path ? `?path=${encodeURIComponent(path)}` : '';
    return this.request('GET', `/api/fs/dirs${q}`);
  }

  async deleteDevice(id: string): Promise<void> {
    await this.request('DELETE', `/api/devices/${encodeURIComponent(id)}`);
  }

  async listAgents(): Promise<AgentProfile[]> {
    const res = await this.request<{ agents?: AgentProfile[] }>('GET', '/api/agents');
    return res.agents ?? [];
  }

  async scanAgents(): Promise<AgentProfile[]> {
    const res = await this.request<{ agents?: AgentProfile[] }>('POST', '/api/agents/scan');
    return res.agents ?? [];
  }

  async createAgent(input: {
    name: string;
    binary: string;
    args?: string[];
    driver?: string;
    description?: string;
    enabled?: boolean;
  }): Promise<AgentProfile> {
    return this.request<AgentProfile>('POST', '/api/agents', input);
  }

  async updateAgent(
    id: string,
    patch: { name?: string; binary?: string; args?: string[]; description?: string; enabled?: boolean },
  ): Promise<AgentProfile> {
    return this.request<AgentProfile>('PATCH', `/api/agents/${encodeURIComponent(id)}`, patch);
  }

  async deleteAgent(id: string): Promise<void> {
    await this.request('DELETE', `/api/agents/${encodeURIComponent(id)}`);
  }

  async getAgentModels(id: string): Promise<{
    models: CodexModel[];
    defaultModel: string;
    defaultReasoningEffort: string;
  }> {
    const res = await this.request<{
      models?: CodexModel[];
      defaultModel?: string;
      defaultReasoningEffort?: string;
    }>('GET', `/api/agents/${encodeURIComponent(id)}/models`);
    return {
      models: res.models ?? [],
      defaultModel: res.defaultModel ?? '',
      defaultReasoningEffort: res.defaultReasoningEffort ?? '',
    };
  }

  async listTmuxSessions(): Promise<TmuxSession[]> {
    const res = await this.request<{ sessions?: TmuxSession[] }>('GET', '/api/tmux/sessions');
    return res.sessions ?? [];
  }

  async captureTmux(name: string, lines = 120): Promise<string> {
    const res = await this.request<{ output?: string }>(
      'GET',
      `/api/tmux/sessions/${encodeURIComponent(name)}/capture?lines=${lines}`,
    );
    return res.output ?? '';
  }

  async sendTmuxKeys(name: string, keys: string, enter: boolean, approvalId?: string): Promise<void> {
    await this.request('POST', `/api/tmux/sessions/${encodeURIComponent(name)}/keys`, {
      keys,
      enter,
      approvalId,
    });
  }
}
