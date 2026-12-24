import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AgentClient, ApiError } from '../api/client';
import { AgentSocket, WsState } from '../api/ws';
import {
  AgentProfile,
  Approval,
  AuditEntry,
  CodexModel,
  Envelope,
  GitDiffFile,
  HostStatus,
  MCPServerInfo,
  Message,
  PairedDevice,
  Session,
  SessionRuntime,
  TmuxSession,
  TunnelStatus,
  mergeMessages,
  parseApproval,
  parseMessage,
  parseSession,
  upsertSessionList,
} from '../types/protocol';

const STORAGE_CONN_KEY = 'codex_remote_conn_v1';
const STORAGE_DRAFT_PREFIX = 'codex_remote_draft_v1:';

export interface ConnectionSettings {
  baseUrl: string;
  token: string;
  deviceLabel: string;
  autoDraftSync: boolean;
  lanUrls?: string[];
  tunnelUrl?: string;
}

export function classifyRoute(url: string): 'lan' | 'tunnel' | 'usb' | 'other' {
  const u = (url || '').trim().toLowerCase();
  if (!u || u.includes('127.0.0.1') || u.includes('localhost')) return 'usb';
  if (u.startsWith('https://') || u.includes('.ts.net')) return 'tunnel';
  if (/^http:\/\/(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(u)) return 'lan';
  return 'other';
}

function isMobileClient(): boolean {
  if (typeof navigator === 'undefined') return false;
  return /iPhone|iPad|Android/i.test(navigator.userAgent);
}

async function probeHealth(url: string, timeoutMs: number): Promise<boolean> {
  const clean = url.trim().replace(/\/+$/, '');
  if (!clean) return false;
  const ctrl = new AbortController();
  const timer = window.setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(`${clean}/healthz`, { method: 'GET', signal: ctrl.signal });
    return res.ok;
  } catch {
    return false;
  } finally {
    window.clearTimeout(timer);
  }
}

function loadConnSettings(): ConnectionSettings {
  try {
    const raw = localStorage.getItem(STORAGE_CONN_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<ConnectionSettings>;
      return {
        baseUrl: typeof parsed.baseUrl === 'string' ? parsed.baseUrl : '',
        token: typeof parsed.token === 'string' ? parsed.token : '',
        deviceLabel: typeof parsed.deviceLabel === 'string' && parsed.deviceLabel ? parsed.deviceLabel : detectDeviceLabel(),
        autoDraftSync: parsed.autoDraftSync !== false,
        lanUrls: Array.isArray(parsed.lanUrls) ? parsed.lanUrls.filter((x): x is string => typeof x === 'string') : [],
        tunnelUrl: typeof parsed.tunnelUrl === 'string' ? parsed.tunnelUrl : '',
      };
    }
  } catch {
    // ignore
  }
  const isNativeWebView =
    typeof window !== 'undefined' &&
    (window.location.origin === 'http://localhost' ||
      window.location.protocol === 'capacitor:' ||
      window.location.protocol === 'file:');
  return {
    baseUrl: isNativeWebView ? 'http://127.0.0.1:7681' : '',
    token: '',
    deviceLabel: detectDeviceLabel(),
    autoDraftSync: true,
    lanUrls: [],
    tunnelUrl: '',
  };
}

function detectDeviceLabel(): string {
  const ua = navigator.userAgent;
  if (/iPhone|iPad|Android/i.test(ua)) return '手机端';
  return '桌面端';
}

export function loadLocalDraft(sessionId: string): string {
  try {
    return localStorage.getItem(STORAGE_DRAFT_PREFIX + sessionId) ?? '';
  } catch {
    return '';
  }
}

export function saveLocalDraft(sessionId: string, text: string): void {
  try {
    if (text === '') {
      localStorage.removeItem(STORAGE_DRAFT_PREFIX + sessionId);
    } else {
      localStorage.setItem(STORAGE_DRAFT_PREFIX + sessionId, text);
    }
  } catch {
    // ignore storage quota errors
  }
}

export function useAgentStore() {
  const [conn, setConn] = useState<ConnectionSettings>(loadConnSettings);
  const [wsState, setWsState] = useState<WsState>('connecting');
  const [rttMs, setRttMs] = useState<number | undefined>(undefined);
  const [hostStatus, setHostStatus] = useState<HostStatus | null>(null);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);

  const [sessions, setSessions] = useState<Session[]>([]);
  const [messagesBySession, setMessagesBySession] = useState<Record<string, Message[]>>({});
  const [streamingBySession, setStreamingBySession] = useState<Record<string, string>>({});
  const [activityBySession, setActivityBySession] = useState<Record<string, string>>({});
  const [runtimeBySession, setRuntimeBySession] = useState<Record<string, SessionRuntime>>({});
  const [diffsBySession, setDiffsBySession] = useState<Record<string, GitDiffFile[]>>({});
  const [approvals, setApprovals] = useState<Approval[]>([]);
  const [auditEntries, setAuditEntries] = useState<AuditEntry[]>([]);
  const [devices, setDevices] = useState<PairedDevice[]>([]);
  const [agents, setAgents] = useState<AgentProfile[]>([]);
  const [agentModelsById, setAgentModelsById] = useState<
    Record<string, { models: CodexModel[]; defaultModel: string; defaultReasoningEffort: string }>
  >({});
  const [tunnelStatus, setTunnelStatus] = useState<TunnelStatus | null>(null);
  const [skills, setSkills] = useState<Array<{ name: string; displayName?: string; description?: string; enabled?: boolean }>>([]);
  const [mcpServers, setMcpServers] = useState<MCPServerInfo[]>([]);
  const [models, setModels] = useState<CodexModel[]>([]);
  const [defaultModel, setDefaultModel] = useState<string>('');
  const [defaultReasoningEffort, setDefaultReasoningEffort] = useState<string>('');
  const [tmuxSessions, setTmuxSessions] = useState<TmuxSession[]>([]);
  const [syncingCodex, setSyncingCodex] = useState(false);
  const [toast, setToast] = useState<string | null>(null);

  const lastSeqRef = useRef<number>(0);
  const draftTimersRef = useRef<Record<string, number>>({});

  const client = useMemo(() => new AgentClient({ baseUrl: conn.baseUrl, token: conn.token }), [conn.baseUrl, conn.token]);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    window.setTimeout(() => {
      setToast((cur) => (cur === msg ? null : cur));
    }, 2600);
  }, []);

  const updateConnSettings = useCallback((patch: Partial<ConnectionSettings>) => {
    setConn((prev) => {
      const next = { ...prev, ...patch };
      try {
        localStorage.setItem(STORAGE_CONN_KEY, JSON.stringify(next));
      } catch {
        // ignore
      }
      return next;
    });
  }, []);

  const handleEnvelope = useCallback((env: Envelope) => {
    if (env.seq > lastSeqRef.current) {
      lastSeqRef.current = env.seq;
    }

    if (env.type === 'snapshot' && env.payload.kind === 'sync.ready') {
      const data = env.payload.data as {
        sessions?: unknown[];
        approvals?: unknown[];
        truncated?: boolean;
        recentMessages?: Record<string, unknown[]>;
      } | undefined;

      if (data?.sessions) {
        const parsed = data.sessions.map(parseSession).filter((s): s is Session => s !== null);
        setSessions(parsed);
      }
      if (data?.approvals) {
        const parsed = data.approvals.map(parseApproval).filter((a): a is Approval => a !== null);
        setApprovals((prev) => {
          const map = new Map(prev.map((a) => [a.id, a]));
          for (const a of parsed) map.set(a.id, a);
          return Array.from(map.values()).sort((a, b) => b.createdAt - a.createdAt);
        });
      }
      if (data?.truncated && data.recentMessages) {
        setMessagesBySession((prev) => {
          const next = { ...prev };
          for (const [sid, list] of Object.entries(data.recentMessages ?? {})) {
            const parsed = (list ?? []).map(parseMessage).filter((m): m is Message => m !== null);
            next[sid] = mergeMessages(next[sid] ?? [], parsed);
          }
          return next;
        });
      }
      return;
    }

    if (env.type === 'event') {
      switch (env.payload.kind) {
        case 'session.updated': {
          const s = parseSession(env.payload.data);
          if (s) {
            setSessions((prev) => upsertSessionList(prev, s));
            if (s.state !== 'running') {
              setActivityBySession((prev) => {
                if (!prev[s.id]) return prev;
                const next = { ...prev };
                delete next[s.id];
                return next;
              });
            }
          }
          break;
        }
        case 'session.activity': {
          const d = env.payload.data as { sessionId?: string; label?: string } | undefined;
          if (d?.sessionId && typeof d.label === 'string') {
            setActivityBySession((prev) => ({ ...prev, [d.sessionId!]: d.label! }));
          }
          break;
        }
        case 'session.runtime': {
          const rt = env.payload.data as SessionRuntime | undefined;
          if (rt?.sessionId) {
            setRuntimeBySession((prev) => ({ ...prev, [rt.sessionId]: rt }));
          }
          break;
        }
        case 'session.step.delta': {
          const d = env.payload.data as
            | { sessionId?: string; itemId?: string; kind?: string; title?: string; delta?: string }
            | undefined;
          if (d?.sessionId && d.delta) {
            const sid = d.sessionId;
            const itemId = d.itemId || `${d.kind || 'step'}_live`;
            setRuntimeBySession((prev) => {
              const cur: SessionRuntime = prev[sid] ?? {
                sessionId: sid,
                subagents: [],
                mcpCalls: [],
                skillCalls: [],
                steps: [],
                updatedAt: Date.now(),
              };
              const steps = [...(cur.steps ?? [])];
              const idx = steps.findIndex((s) => s.id === itemId);
              if (idx >= 0) {
                steps[idx] = { ...steps[idx], output: (steps[idx].output ?? '') + d.delta };
              } else {
                steps.push({
                  id: itemId,
                  kind: d.kind || 'command',
                  title: d.title || '执行中',
                  status: 'running',
                  output: d.delta,
                  startedAt: Date.now(),
                });
              }
              return {
                ...prev,
                [sid]: { ...cur, steps, updatedAt: Date.now() },
              };
            });
          }
          break;
        }
        case 'message.delta': {
          const d = env.payload.data as { sessionId?: string; delta?: string } | undefined;
          if (d?.sessionId && typeof d.delta === 'string') {
            setStreamingBySession((prev) => ({
              ...prev,
              [d.sessionId!]: (prev[d.sessionId!] ?? '') + d.delta,
            }));
          }
          break;
        }
        case 'message.created': {
          const m = parseMessage(env.payload.data);
          if (m) {
            setMessagesBySession((prev) => ({
              ...prev,
              [m.sessionId]: mergeMessages(prev[m.sessionId] ?? [], [m]),
            }));
            if (m.role === 'assistant') {
              setStreamingBySession((prev) => {
                if (!prev[m.sessionId]) return prev;
                const next = { ...prev };
                delete next[m.sessionId];
                return next;
              });
            }
          }
          break;
        }
        case 'approval.created':
        case 'approval.decided': {
          const a = parseApproval(env.payload.data);
          if (a) {
            setApprovals((prev) => {
              const map = new Map(prev.map((x) => [x.id, x]));
              map.set(a.id, a);
              return Array.from(map.values()).sort((x, y) => y.createdAt - x.createdAt);
            });
          }
          break;
        }
        case 'device.updated': {
          const dev = env.payload.data as PairedDevice | undefined;
          if (dev?.id) {
            setDevices((prev) => {
              const exists = prev.some((x) => x.id === dev.id);
              if (!exists && !dev.revoked) {
                showToast(`新设备「${dev.name}」已配对上线`);
              }
              return [dev, ...prev.filter((x) => x.id !== dev.id)];
            });
          }
          break;
        }
        case 'device.deleted': {
          const d = env.payload.data as { id?: string } | undefined;
          if (d?.id) {
            setDevices((prev) => prev.filter((x) => x.id !== d.id));
          }
          break;
        }
      }
    }
  }, [showToast]);

  const refreshAll = useCallback(async () => {
    try {
      const [status, sessRes, apList, audits] = await Promise.all([
        client.getStatus(),
        client.listSessions(),
        client.listApprovals(),
        client.listAudit(30),
      ]);
      setHostStatus(status);
      // Learn host's live LAN and Tunnel routes for seamless Wi-Fi <-> 4G/5G switching.
      if (status.routes) {
        const nextLan = (status.routes.lan ?? []).filter(Boolean);
        const nextTunnel = (status.routes.tunnel ?? '').trim();
        setConn((prev) => {
          const prevLan = prev.lanUrls ?? [];
          const lanChanged = nextLan.length > 0 && JSON.stringify(nextLan) !== JSON.stringify(prevLan);
          const tunnelChanged = nextTunnel !== '' && nextTunnel !== (prev.tunnelUrl ?? '');
          if (!lanChanged && !tunnelChanged) return prev;
          const merged: ConnectionSettings = {
            ...prev,
            lanUrls: nextLan.length > 0 ? nextLan : prevLan,
            tunnelUrl: nextTunnel || prev.tunnelUrl || '',
          };
          try {
            localStorage.setItem(STORAGE_CONN_KEY, JSON.stringify(merged));
          } catch {
            // ignore
          }
          return merged;
        });
      }
      if (sessRes.sessions.length === 0 && status.codexBridge) {
        client
          .syncCodex()
          .then((sy) => {
            if (sy.sessions.length > 0) setSessions(sy.sessions);
          })
          .catch(() => {});
      } else {
        setSessions(sessRes.sessions);
      }
      if (sessRes.seq > lastSeqRef.current) {
        lastSeqRef.current = sessRes.seq;
      }
      setApprovals(apList);
      setAuditEntries(audits);
      setErrorBanner(null);

      // Load optional skills & tmux without failing main refresh.
      client.getCodexSkills().then((raw) => {
        const list = (raw as { data?: Array<{ name?: string; displayName?: string; description?: string; enabled?: boolean }> })?.data;
        if (Array.isArray(list)) {
          setSkills(
            list
              .filter((x) => typeof x?.name === 'string')
              .map((x) => ({
                name: x.name!,
                displayName: x.displayName || x.name!,
                description: x.description,
                enabled: x.enabled ?? true,
              })),
          );
        }
      }).catch(() => {});

      client.getCodexModels().then((res) => {
        setModels(res.models);
        if (res.defaultModel) setDefaultModel(res.defaultModel);
        if (res.defaultReasoningEffort) setDefaultReasoningEffort(res.defaultReasoningEffort);
      }).catch(() => {});

      client.getCodexMCP().then(setMcpServers).catch(() => {});
      client.listDevices().then(setDevices).catch(() => {});
      client
        .listAgents()
        .then((list) => {
          setAgents(list);
          for (const ag of list) {
            if (ag.driver === 'claude') {
              client
                .getAgentModels(ag.id)
                .then((res) => {
                  setAgentModelsById((prev) => ({ ...prev, [ag.id]: res }));
                })
                .catch(() => {});
            }
          }
        })
        .catch(() => {});
      client.getTunnelStatus().then(setTunnelStatus).catch(() => {});

      if (status.tmuxAvailable) {
        client.listTmuxSessions().then(setTmuxSessions).catch(() => {});
      }
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        setErrorBanner('鉴权失败（401）：请在「设置」填写宿主机 AGENTD_DEVICE_TOKEN');
      } else {
        setErrorBanner(err instanceof Error ? err.message : '无法连接到宿主机 agentd');
      }
    }
  }, [client]);

  useEffect(() => {
    const bridge = (
      window as unknown as {
        AndroidNativeBridge?: {
          syncConnection?: (baseUrl: string, token: string, deviceLabel: string) => void;
          syncRoutes?: (activeUrl: string, lanCsv: string, tunnelUrl: string, token: string, deviceLabel: string) => void;
        };
      }
    ).AndroidNativeBridge;
    if (bridge?.syncRoutes) {
      bridge.syncRoutes(
        conn.baseUrl,
        (conn.lanUrls ?? []).join(','),
        conn.tunnelUrl ?? '',
        conn.token,
        conn.deviceLabel,
      );
    } else {
      bridge?.syncConnection?.(conn.baseUrl, conn.token, conn.deviceLabel);
    }
  }, [conn.baseUrl, conn.lanUrls, conn.tunnelUrl, conn.token, conn.deviceLabel]);

  // Seamless multi-route auto-switcher (mobile/paired clients):
  // - Home Wi-Fi reachable -> automatically upgrades to low-latency LAN direct (:7682)
  // - Outside on 4G/5G or external Wi-Fi -> automatically fails over to secure Tunnel (https://*.ts.net)
  const routeProbingRef = useRef(false);
  const probeBestRoute = useCallback(
    async (mode: 'upgrade' | 'failover') => {
      if (!isMobileClient() || !conn.token || routeProbingRef.current) return;
      const lanCandidates = (conn.lanUrls ?? []).filter((u) => u && u !== conn.baseUrl);
      const tunnelCandidate = conn.tunnelUrl && conn.tunnelUrl !== conn.baseUrl ? conn.tunnelUrl : '';
      const curKind = classifyRoute(conn.baseUrl);

      routeProbingRef.current = true;
      try {
        // 1. Always prefer LAN if reachable within 900ms (home Wi-Fi fast path).
        if (curKind !== 'lan' && lanCandidates.length > 0) {
          for (const lanUrl of lanCandidates) {
            if (await probeHealth(lanUrl, 900)) {
              updateConnSettings({ baseUrl: lanUrl });
              showToast('已自动切换至家庭局域网直连');
              return;
            }
          }
        }

        if (mode === 'upgrade') return;

        // 2. Failover path: try USB loopback (if plugged in) then remote secure Tunnel.
        if (curKind !== 'usb' && (await probeHealth('http://127.0.0.1:7681', 500))) {
          updateConnSettings({ baseUrl: 'http://127.0.0.1:7681' });
          showToast('已自动切换至 USB 直连');
          return;
        }
        if (tunnelCandidate && (await probeHealth(tunnelCandidate, 5000))) {
          updateConnSettings({ baseUrl: tunnelCandidate });
          showToast('已自动切换至远程安全通道');
        }
      } finally {
        routeProbingRef.current = false;
      }
    },
    [conn.baseUrl, conn.lanUrls, conn.tunnelUrl, conn.token, updateConnSettings, showToast],
  );

  // Trigger instant failover when WS drops or network changes, and periodic LAN upgrade check when on Tunnel.
  useEffect(() => {
    if (!isMobileClient() || !conn.token) return;
    if (wsState === 'reconnecting') {
      const t = window.setTimeout(() => void probeBestRoute('failover'), 1200);
      return () => window.clearTimeout(t);
    }
    return undefined;
  }, [wsState, conn.token, probeBestRoute]);

  useEffect(() => {
    if (!isMobileClient() || !conn.token) return;
    const onNetOrWake = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      void probeBestRoute(wsState === 'connected' ? 'upgrade' : 'failover');
    };
    window.addEventListener('online', onNetOrWake);
    document.addEventListener('visibilitychange', onNetOrWake);
    const navConn = (navigator as unknown as { connection?: EventTarget }).connection;
    navConn?.addEventListener?.('change', onNetOrWake);

    // Every 18s while connected via Tunnel, silently probe home LAN for seamless upgrade.
    const upgradeTimer = window.setInterval(() => {
      if (classifyRoute(conn.baseUrl) === 'tunnel') {
        void probeBestRoute('upgrade');
      }
    }, 18_000);

    return () => {
      window.removeEventListener('online', onNetOrWake);
      document.removeEventListener('visibilitychange', onNetOrWake);
      navConn?.removeEventListener?.('change', onNetOrWake);
      window.clearInterval(upgradeTimer);
    };
  }, [conn.baseUrl, conn.token, wsState, probeBestRoute]);

  useEffect(() => {
    const bridge = (
      window as unknown as {
        AndroidNativeBridge?: {
          updateWidgetSnapshot?: (json: string) => void;
        };
      }
    ).AndroidNativeBridge;
    if (!bridge?.updateWidgetSnapshot) return;

    const pending = approvals.filter((a) => a.state === 'pending');
    const running = sessions.filter((s) => s.state === 'running' || s.state === 'approval');
    const primary =
      running.find((s) => s.state === 'approval') ||
      running[0] ||
      sessions.find((s) => s.state !== 'archived') ||
      null;

    let primaryTitle = '暂无进行中任务';
    let primarySub = '本机 Mac · 点击打开 Codex Remote';
    let primaryState = 'idle';

    if (wsState !== 'connected' && sessions.length === 0) {
      primaryTitle = '未连接宿主机';
      primarySub = '请检查 USB 或 Tailscale 连接';
      primaryState = 'offline';
    } else if (pending.length > 0) {
      const ap = pending[0];
      const apSess = sessions.find((s) => s.id === ap.sessionId);
      primaryTitle = apSess?.title || primary?.title || '等待权限审批';
      primarySub = `待确认：${ap.command || ap.targetPath || ap.reason}`;
      primaryState = 'approval';
    } else if (primary) {
      const act = activityBySession[primary.id];
      const stateLabel =
        primary.state === 'running'
          ? act || '正在执行任务…'
          : primary.state === 'approval'
            ? '等你确认'
            : '已完成 / 空闲';
      primaryTitle = primary.title;
      primarySub = `${primary.project || 'codex'} · ${stateLabel}`;
      primaryState = primary.state;
    }

    bridge.updateWidgetSnapshot(
      JSON.stringify({
        connected: wsState === 'connected' || sessions.length > 0,
        runningCount: running.length,
        pendingCount: pending.length,
        totalCount: sessions.length,
        primaryTitle,
        primarySub,
        primaryState,
        updatedAt: Date.now(),
      }),
    );
  }, [wsState, sessions, approvals, activityBySession]);

  useEffect(() => {
    void refreshAll();
    const sock = new AgentSocket({
      baseUrl: conn.baseUrl,
      token: conn.token,
      getLastSeq: () => lastSeqRef.current,
      onEnvelope: handleEnvelope,
      onStateChange: (st, latency) => {
        setWsState(st);
        if (latency !== undefined) setRttMs(latency);
      },
      onReconnected: () => {
        void refreshAll();
      },
    });
    sock.connect();
    return () => sock.disconnect();
  }, [conn.baseUrl, conn.token, handleEnvelope, refreshAll]);

  const loadSessionMessages = useCallback(
    async (sessionId: string) => {
      try {
        const msgs = await client.listMessages(sessionId);
        setMessagesBySession((prev) => ({
          ...prev,
          [sessionId]: mergeMessages(prev[sessionId] ?? [], msgs),
        }));
      } catch {
        // ignore
      }
      client
        .getSessionDiff(sessionId)
        .then((res) => {
          setDiffsBySession((prev) => ({ ...prev, [sessionId]: res.files }));
        })
        .catch(() => {});
      client
        .getSessionRuntime(sessionId)
        .then((rt) => {
          setRuntimeBySession((prev) => ({ ...prev, [sessionId]: rt }));
        })
        .catch(() => {});
    },
    [client],
  );

  const reloadMCP = useCallback(async () => {
    try {
      await client.reloadCodexMCP();
      const servers = await client.getCodexMCP();
      setMcpServers(servers);
      showToast(`已重载宿主机 MCP（共 ${servers.length} 个服务）`);
    } catch (err) {
      showToast(err instanceof Error ? `重载失败：${err.message}` : '重载 MCP 失败');
    }
  }, [client, showToast]);

  const loadSessionDraft = useCallback(
    async (sessionId: string): Promise<string> => {
      const local = loadLocalDraft(sessionId);
      if (!conn.autoDraftSync) return local;
      try {
        const remote = await client.getDraft(sessionId);
        if (remote.text && !local) {
          saveLocalDraft(sessionId, remote.text);
          return remote.text;
        }
      } catch {
        // offline fallback to local draft
      }
      return local;
    },
    [client, conn.autoDraftSync],
  );

  const persistDraft = useCallback(
    (sessionId: string, text: string) => {
      saveLocalDraft(sessionId, text);
      if (!conn.autoDraftSync) return;
      const existing = draftTimersRef.current[sessionId];
      if (existing) window.clearTimeout(existing);
      draftTimersRef.current[sessionId] = window.setTimeout(() => {
        client.saveDraft(sessionId, text).catch(() => {});
      }, 380);
    },
    [client, conn.autoDraftSync],
  );

  const sendMessage = useCallback(
    async (sessionId: string, content: string, attachmentIds?: string[]) => {
      const msg = await client.sendMessage(sessionId, content, conn.deviceLabel, attachmentIds);
      setMessagesBySession((prev) => ({
        ...prev,
        [sessionId]: mergeMessages(prev[sessionId] ?? [], [msg]),
      }));
      persistDraft(sessionId, '');
    },
    [client, conn.deviceLabel, persistDraft],
  );

  const updateSessionConfig = useCallback(
    async (
      sessionId: string,
      patch: { agent?: string; model?: string; reasoningEffort?: string; permissionMode?: string; state?: string },
    ) => {
      const updated = await client.updateSession(sessionId, patch);
      setSessions((prev) => upsertSessionList(prev, updated));
      if (patch.agent) {
        const found = agents.find((a) => a.id === patch.agent);
        showToast(`已切换当前对话 Agent 为「${found?.name || patch.agent}」（聊天记录已保留）`);
      } else if (patch.permissionMode) {
        const label =
          patch.permissionMode === 'read_only'
            ? '只读模式'
            : patch.permissionMode === 'full_access'
              ? '完全访问'
              : '默认权限';
        showToast(`已切换 Agent 权限：${label}`);
      } else if (patch.model || patch.reasoningEffort) {
        showToast(`已切换为 ${updated.model || '默认模型'} · ${updated.reasoningEffort || 'medium'}`);
      } else if (patch.state === 'idle') {
        showToast('已停止当前运行任务');
      }
      return updated;
    },
    [agents, client, showToast],
  );

  const scanAgents = useCallback(async () => {
    const list = await client.scanAgents();
    setAgents(list);
    const detectedCount = list.filter((a) => a.detected).length;
    showToast(`已扫描宿主机，发现 ${detectedCount} 个可用 Agent`);
    return list;
  }, [client, showToast]);

  const createAgent = useCallback(
    async (input: { name: string; binary: string; args?: string[]; description?: string; enabled?: boolean }) => {
      const created = await client.createAgent(input);
      setAgents((prev) => [...prev.filter((a) => a.id !== created.id), created]);
      showToast(`已添加自定义 Agent「${created.name}」`);
      return created;
    },
    [client, showToast],
  );

  const toggleAgent = useCallback(
    async (id: string, enabled: boolean) => {
      const updated = await client.updateAgent(id, { enabled });
      setAgents((prev) => prev.map((a) => (a.id === updated.id ? updated : a)));
      showToast(`${enabled ? '已开启' : '已关闭'} Agent「${updated.name}」`);
      return updated;
    },
    [client, showToast],
  );

  const deleteAgent = useCallback(
    async (id: string) => {
      await client.deleteAgent(id);
      setAgents((prev) => prev.filter((a) => a.id !== id));
      showToast('已删除自定义 Agent');
    },
    [client, showToast],
  );

  const uploadAttachment = useCallback(
    async (sessionId: string, file: File) => {
      const att = await client.uploadAttachment(sessionId, file);
      showToast(`已上传附件「${att.name}」`);
      return att;
    },
    [client, showToast],
  );

  const syncCodexThreads = useCallback(async () => {
    setSyncingCodex(true);
    try {
      const res = await client.syncCodex();
      if (res.sessions.length > 0) {
        setSessions((prev) => {
          let next = prev;
          for (const s of res.sessions) next = upsertSessionList(next, s);
          return next;
        });
      }
      showToast(`已从本机 Codex 同步 ${res.synced} 个会话`);
      setErrorBanner(null);
    } catch (err) {
      showToast(err instanceof Error ? `同步失败：${err.message}` : '同步失败');
    } finally {
      setSyncingCodex(false);
    }
  }, [client, showToast]);

  const createSession = useCallback(
    async (input: { title: string; project?: string; cwd?: string; agent: string; branch?: string }) => {
      const sess = await client.createSession(input);
      setSessions((prev) => upsertSessionList(prev, sess));
      showToast(`已创建会话「${sess.title}」`);
      return sess;
    },
    [client, showToast],
  );

  const forkSession = useCallback(
    async (sessionId: string, upToMessageId?: string) => {
      const forked = await client.forkSession(sessionId, upToMessageId);
      setSessions((prev) => upsertSessionList(prev, forked));
      await loadSessionMessages(forked.id);
      showToast(`已分叉新线程「${forked.title}」`);
      return forked;
    },
    [client, loadSessionMessages, showToast],
  );

  const updateApprovalPolicy = useCallback(
    async (strictMode: boolean) => {
      const res = await client.updatePolicy(strictMode);
      setHostStatus((prev) => (prev ? { ...prev, strictMode: res.strictMode } : prev));
      showToast(res.strictMode ? '已开启真实 Codex 审批确认（on-request）' : '已切换为自动放行模式（never）');
    },
    [client, showToast],
  );

  const decideApproval = useCallback(
    async (approvalId: string, decision: 'approved' | 'rejected') => {
      const reqId = `dec_${approvalId}_${decision}_${Date.now()}`;
      const updated = await client.decideApproval(approvalId, decision, conn.deviceLabel, reqId);
      setApprovals((prev) => prev.map((a) => (a.id === updated.id ? updated : a)));
      (
        window as unknown as {
          AndroidNativeBridge?: { cancelApprovalNotification?: (id: string) => void };
        }
      ).AndroidNativeBridge?.cancelApprovalNotification?.(approvalId);
      client.listAudit(30).then(setAuditEntries).catch(() => {});
      showToast(decision === 'approved' ? '已批准执行并记入审计日志' : '已拒绝该操作');
    },
    [client, conn.deviceLabel, showToast],
  );

  const startPairing = useCallback(async () => {
    return client.startPairing();
  }, [client]);

  const claimPairing = useCallback(
    async (code: string, name: string, platform: string, overrideBaseUrl?: string) => {
      let targetBase = conn.baseUrl;
      let res: { device: PairedDevice; token: string };

      if (overrideBaseUrl && overrideBaseUrl !== conn.baseUrl) {
        try {
          const remoteClient = new AgentClient({ baseUrl: overrideBaseUrl, token: '' });
          res = await remoteClient.claimPairing(code, name, platform, 6500);
          targetBase = overrideBaseUrl;
        } catch {
          // Fallback to current active endpoint (e.g. USB adb reverse 127.0.0.1:7681)
          res = await client.claimPairing(code, name, platform, 8000);
        }
      } else {
        res = await client.claimPairing(code, name, platform, 8000);
      }

      updateConnSettings({ baseUrl: targetBase, token: res.token, deviceLabel: res.device.name });
      setDevices((prev) => [res.device, ...prev.filter((d) => d.id !== res.device.id)]);
      showToast(`设备「${res.device.name}」绑定成功`);
      return { ...res, baseUrl: targetBase };
    },
    [client, conn.baseUrl, updateConnSettings, showToast],
  );

  // Poll embedded Tailscale tsnet status while starting or waiting for browser login
  useEffect(() => {
    if (tunnelStatus?.state !== 'starting' && tunnelStatus?.state !== 'needs_login') return;
    const timer = window.setInterval(() => {
      client.getTunnelStatus().then(setTunnelStatus).catch(() => {});
    }, 2000);
    return () => window.clearInterval(timer);
  }, [client, tunnelStatus?.state]);

  const startTunnel = useCallback(
    async (opts?: { hostname?: string; authKey?: string; funnel?: boolean }) => {
      try {
        const st = await client.startTunnel(opts);
        setTunnelStatus(st);
        showToast('正在启动内嵌 Tailscale 远程通道…');
        return st;
      } catch (err) {
        showToast(err instanceof Error ? `启动失败：${err.message}` : '启动远程通道失败');
        throw err;
      }
    },
    [client, showToast],
  );

  const stopTunnel = useCallback(async () => {
    try {
      const st = await client.stopTunnel();
      setTunnelStatus(st);
      showToast('已关闭 4G/5G 远程访问');
      return st;
    } catch (err) {
      showToast(err instanceof Error ? `关闭失败：${err.message}` : '关闭远程通道失败');
      throw err;
    }
  }, [client, showToast]);

  const revokeDevice = useCallback(
    async (id: string) => {
      const updated = await client.revokeDevice(id);
      setDevices((prev) => prev.map((d) => (d.id === updated.id ? updated : d)));
      client.listAudit(30).then(setAuditEntries).catch(() => {});
      showToast(`已吊销设备「${updated.name}」`);
    },
    [client, showToast],
  );

  const deleteDevice = useCallback(
    async (id: string) => {
      await client.deleteDevice(id);
      setDevices((prev) => prev.filter((d) => d.id !== id));
      client.listAudit(30).then(setAuditEntries).catch(() => {});
      showToast('已删除已吊销设备');
    },
    [client, showToast],
  );

  return {
    client,
    conn,
    updateConnSettings,
    wsState,
    rttMs,
    hostStatus,
    errorBanner,
    sessions,
    messagesBySession,
    streamingBySession,
    activityBySession,
    runtimeBySession,
    diffsBySession,
    approvals,
    auditEntries,
    devices,
    agents,
    agentModelsById,
    tunnelStatus,
    skills,
    mcpServers,
    models,
    defaultModel,
    defaultReasoningEffort,
    tmuxSessions,
    syncingCodex,
    toast,
    showToast,
    refreshAll,
    reloadMCP,
    loadSessionMessages,
    loadSessionDraft,
    persistDraft,
    sendMessage,
    updateSessionConfig,
    uploadAttachment,
    syncCodexThreads,
    createSession,
    forkSession,
    updateApprovalPolicy,
    decideApproval,
    startPairing,
    claimPairing,
    revokeDevice,
    startTunnel,
    stopTunnel,
    deleteDevice,
    scanAgents,
    createAgent,
    toggleAgent,
    deleteAgent,
  };
}
