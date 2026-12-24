import { useEffect, useMemo, useRef, useState } from 'react';
import { AgentManagerCard } from './AgentManagerCard';
import { ApprovalCard } from './ApprovalCard';
import { ChatComposer } from './ChatComposer';
import { SimpleMarkdown } from './SimpleMarkdown';
import {
  AgentProfile,
  Approval,
  Attachment,
  AuditEntry,
  CodexModel,
  GitDiffFile,
  HostStatus,
  MCPServerInfo,
  Message,
  PairedDevice,
  Session,
  SessionRuntime,
  TunnelStatus,
} from '../types/protocol';

type DeskSection = 'chat' | 'mcp' | 'settings';
type SettingsTab = 'general' | 'devices' | 'audit';
type FilterTab = 'recent' | 'pending' | 'running' | 'archived';

interface DesktopWorkbenchProps {
  wsState: string;
  rttMs?: number;
  hostStatus: HostStatus | null;
  errorBanner: string | null;
  sessions: Session[];
  filteredSessions: Session[];
  activeSession: Session | null;
  activeMessages: Message[];
  activeStreaming: string;
  activeDiffs: GitDiffFile[];
  activeRuntime?: SessionRuntime;
  runningActivity?: string;
  pendingApprovals: Approval[];
  sessionPendingApprovals: Approval[];
  mcpServers: MCPServerInfo[];
  skills: Array<{ name: string; displayName?: string; description?: string; enabled?: boolean }>;
  models: CodexModel[];
  defaultModel: string;
  defaultReasoningEffort: string;
  devices: PairedDevice[];
  agents: AgentProfile[];
  agentModelsById: Record<string, { models: CodexModel[]; defaultModel: string; defaultReasoningEffort: string }>;
  tunnelStatus: TunnelStatus | null;
  auditEntries: AuditEntry[];
  syncingCodex: boolean;
  filter: FilterTab;
  searchQuery: string;
  draftText: string;
  sending: boolean;
  autoDraftSync: boolean;
  baseUrl: string;
  token: string;
  formatRelative: (ts: number) => string;
  attachmentUrl: (id: string) => string;
  onFilterChange: (f: FilterTab) => void;
  onSearchChange: (q: string) => void;
  onSelectSession: (id: string) => void;
  onNewSession: (preset?: { project?: string; cwd?: string }) => void;
  onForkSession: (sessionId: string, upToMessageId?: string) => Promise<void>;
  onSyncCodex: () => Promise<void>;
  onRefreshAll: () => Promise<void>;
  onReloadMCP: () => Promise<void>;
  onDraftChange: (v: string) => void;
  onSend: (content: string, attachments: Attachment[]) => Promise<void>;
  onUploadFile: (file: File) => Promise<Attachment>;
  onUpdateModel: (patch: { agent?: string; model?: string; reasoningEffort?: string; permissionMode?: string; state?: string }) => Promise<void>;
  onDecideApproval: (id: string, decision: 'approved' | 'rejected') => Promise<void>;
  onOpenPairing: (mode: 'host' | 'claim') => void;
  onRevokeDevice: (id: string) => Promise<void>;
  onDeleteDevice: (id: string) => Promise<void>;
  onStartTunnel: (opts?: { hostname?: string; authKey?: string; funnel?: boolean }) => Promise<TunnelStatus>;
  onStopTunnel: () => Promise<TunnelStatus>;
  onScanAgents: () => Promise<AgentProfile[]>;
  onCreateAgent: (input: { name: string; binary: string; args?: string[]; description?: string; enabled?: boolean }) => Promise<AgentProfile>;
  onToggleAgent: (id: string, enabled: boolean) => Promise<AgentProfile>;
  onDeleteAgent: (id: string) => Promise<void>;
  onUpdateConn: (patch: { baseUrl?: string; token?: string; autoDraftSync?: boolean }) => void;
  onToast: (msg: string) => void;
}

export function DesktopWorkbench(props: DesktopWorkbenchProps) {
  const [section, setSection] = useState<DeskSection>('chat');
  const [settingsTab, setSettingsTab] = useState<SettingsTab>('general');
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [collapsedProjects, setCollapsedProjects] = useState<Record<string, boolean>>({});
  const [copiedMsgId, setCopiedMsgId] = useState<string | null>(null);
  const [forkingMsgId, setForkingMsgId] = useState<string | null>(null);
  const [tunnelAuthKey, setTunnelAuthKey] = useState('');
  const [tunnelBusy, setTunnelBusy] = useState(false);
  const chatScrollRef = useRef<HTMLDivElement | null>(null);

  const projectGroups = useMemo(() => {
    const map = new Map<
      string,
      { key: string; name: string; cwd: string; latestUpdatedAt: number; sessions: Session[] }
    >();
    for (const s of props.filteredSessions) {
      const folderBase = s.cwd ? s.cwd.split('/').filter(Boolean).pop() || '' : '';
      const name = (s.project || folderBase || '默认工作区').trim();
      const key = s.cwd ? s.cwd : `proj:${name}`;
      let group = map.get(key);
      if (!group) {
        group = { key, name, cwd: s.cwd || '', latestUpdatedAt: s.updatedAt, sessions: [] };
        map.set(key, group);
      }
      group.sessions.push(s);
      if (s.updatedAt > group.latestUpdatedAt) {
        group.latestUpdatedAt = s.updatedAt;
      }
    }
    return Array.from(map.values()).sort((a, b) => b.latestUpdatedAt - a.latestUpdatedAt);
  }, [props.filteredSessions]);

  // Auto-open inspector when a new pending approval arrives
  const prevPendingCount = useRef(props.pendingApprovals.length);
  useEffect(() => {
    if (props.pendingApprovals.length > prevPendingCount.current) {
      setInspectorOpen(true);
    }
    prevPendingCount.current = props.pendingApprovals.length;
  }, [props.pendingApprovals.length]);

  // Keep desktop message stream scrolled to latest message
  useEffect(() => {
    const el = chatScrollRef.current;
    if (el && section === 'chat') {
      el.scrollTop = el.scrollHeight;
    }
  }, [props.activeMessages.length, props.activeStreaming, props.activeSession?.id, section]);

  const dotCls =
    props.wsState === 'connected' ? 'green-dot' : props.wsState === 'reconnecting' ? 'green-dot warn' : 'green-dot off';

  const subagents = props.activeRuntime?.subagents ?? [];
  const mcpCalls = props.activeRuntime?.mcpCalls ?? [];
  const skillCalls = props.activeRuntime?.skillCalls ?? [];
  const executionSteps = props.activeRuntime?.steps ?? [];
  const runningSubagents = subagents.filter((s) => s.status === 'running').length;
  const runningTools =
    mcpCalls.filter((c) => c.status === 'running').length +
    skillCalls.filter((c) => c.status === 'running').length;
  const hasLiveRuntime =
    runningSubagents > 0 || runningTools > 0 || executionSteps.some((st) => st.status === 'running');
  const readyMCPCount = props.mcpServers.filter((m) => m.status === 'running').length;

  return (
    <div className={`desktop-workbench ${inspectorOpen ? 'with-inspector' : ''}`}>
      {/* LEFT SIDEBAR — Clean OpenAI Codex macOS rail */}
      <aside className="desk-sidebar">
        <div className="desk-drag-bar">
          <div style={{ display: 'flex', alignItems: 'center', gap: 7, fontSize: 13.5, fontWeight: 650, color: '#171717' }}>
            <span className={dotCls} style={{ width: 7, height: 7 }} />
            <span>Baton</span>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 2 }}>
            <button
              className="desk-icon-btn"
              title="同步本机 Codex 线程"
              aria-label="同步本机 Codex 线程"
              disabled={props.syncingCodex}
              onClick={() => void props.onSyncCodex()}
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                <path d="M21 12a9 9 0 1 1-2.64-6.36" />
                <path d="M21 3v6h-6" />
              </svg>
            </button>
          </div>
        </div>

        {/* Vertical monochrome navigation */}
        <nav className="desk-nav-list">
          <button
            className="desk-nav-row"
            onClick={() => {
              props.onNewSession();
              setSection('chat');
            }}
          >
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
              <path d="M12 20h9" />
              <path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z" />
            </svg>
            <span>新建线程</span>
          </button>

          <button className={`desk-nav-row ${section === 'mcp' ? 'active' : ''}`} onClick={() => setSection('mcp')}>
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
              <rect x="3" y="3" width="7" height="7" rx="1.5" />
              <rect x="14" y="3" width="7" height="7" rx="1.5" />
              <rect x="14" y="14" width="7" height="7" rx="1.5" />
              <rect x="3" y="14" width="7" height="7" rx="1.5" />
            </svg>
            <span>MCP 与技能</span>
            <span className="desk-nav-badge">{props.mcpServers.length}</span>
          </button>
        </nav>

        <div className="desk-sec-head">
          <span>线程</span>
          <div style={{ display: 'flex', gap: 6 }}>
            {(['recent', 'pending', 'running'] as FilterTab[]).map((f) => (
              <button
                key={f}
                style={{
                  fontSize: 11,
                  fontWeight: props.filter === f ? 650 : 500,
                  color: props.filter === f ? '#171717' : '#8a8a85',
                }}
                onClick={() => props.onFilterChange(f)}
              >
                {f === 'recent' ? '全部' : f === 'pending' ? `待审(${props.pendingApprovals.length})` : '运行中'}
              </button>
            ))}
          </div>
        </div>

        <div className="desk-search-wrap">
          <input
            className="desk-search"
            value={props.searchQuery}
            onChange={(e) => props.onSearchChange(e.target.value)}
            placeholder="搜索线程…"
          />
        </div>

        {props.errorBanner && (
          <div className="error-strip" style={{ margin: '0 10px 8px', fontSize: 12, borderRadius: 8 }}>
            <span>{props.errorBanner}</span>
            <button className="btn-text" style={{ padding: '2px 6px', fontSize: 12 }} onClick={() => void props.onRefreshAll()}>
              重试
            </button>
          </div>
        )}

        <div className="scroll" style={{ paddingBottom: 12 }}>
          {projectGroups.length === 0 ? (
            <div style={{ padding: '24px 16px', textAlign: 'center', color: 'var(--text3)', fontSize: 12.5 }}>
              暂无匹配线程
            </div>
          ) : (
            projectGroups.map((group) => {
              const collapsed = !!collapsedProjects[group.key];
              return (
                <div key={group.key} className="desk-proj-group">
                  <div className="desk-proj-head-row">
                    <button
                      type="button"
                      className="desk-proj-head"
                      aria-expanded={!collapsed}
                      title={group.cwd || group.name}
                      onClick={() =>
                        setCollapsedProjects((prev) => ({ ...prev, [group.key]: !prev[group.key] }))
                      }
                    >
                      <svg
                        width="11"
                        height="11"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="2.2"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        aria-hidden="true"
                        style={{
                          flex: 'none',
                          opacity: 0.55,
                          transform: collapsed ? 'rotate(-90deg)' : 'rotate(0deg)',
                          transition: 'transform 0.14s ease',
                        }}
                      >
                        <path d="m6 9 6 6 6-6" />
                      </svg>
                      <svg
                        width="13"
                        height="13"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="1.8"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        aria-hidden="true"
                        style={{ flex: 'none', opacity: 0.65 }}
                      >
                        <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
                      </svg>
                      <span className="desk-proj-name">{group.name}</span>
                      <span className="desk-proj-count">{group.sessions.length}</span>
                    </button>
                    <button
                      type="button"
                      className="desk-proj-add"
                      style={{ marginRight: 6 }}
                      title={`在「${group.name}」中新建线程`}
                      aria-label={`在 ${group.name} 中新建线程`}
                      onClick={() => {
                        props.onNewSession({ project: group.name, cwd: group.cwd });
                        setSection('chat');
                      }}
                    >
                      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" aria-hidden="true">
                        <path d="M12 5v14M5 12h14" />
                      </svg>
                    </button>
                  </div>

                  {!collapsed &&
                    group.sessions.map((s) => {
                      const active = section === 'chat' && props.activeSession?.id === s.id;
                      const isRunning = s.state === 'running';
                      return (
                        <button
                          key={s.id}
                          type="button"
                          className={`desk-session-item grouped ${active ? 'active' : ''}`}
                          style={{ width: 'calc(100% - 20px)', textAlign: 'left' }}
                          aria-current={active ? 'page' : undefined}
                          onClick={() => {
                            props.onSelectSession(s.id);
                            setSection('chat');
                          }}
                        >
                          <div style={{ flex: 1, minWidth: 0 }}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                              {isRunning && <span className="spin-dot" style={{ width: 9, height: 9 }} />}
                              <span
                                style={{
                                  fontSize: 13,
                                  fontWeight: active ? 600 : 450,
                                  color: 'var(--text)',
                                  whiteSpace: 'nowrap',
                                  overflow: 'hidden',
                                  textOverflow: 'ellipsis',
                                }}
                              >
                                {s.title}
                              </span>
                            </div>
                            {s.branch && s.branch !== 'main' && (
                              <div
                                style={{
                                  fontSize: 11,
                                  color: 'var(--text3)',
                                  marginTop: 1,
                                  fontFamily: 'var(--font-mono)',
                                  whiteSpace: 'nowrap',
                                  overflow: 'hidden',
                                  textOverflow: 'ellipsis',
                                }}
                              >
                                {s.branch}
                              </div>
                            )}
                          </div>
                          <span style={{ fontSize: 11, color: 'var(--text3)', flexShrink: 0 }}>
                            {props.formatRelative(s.updatedAt)}
                          </span>
                        </button>
                      );
                    })}
                </div>
              );
            })
          )}
        </div>

        {/* Bottom sidebar footer: Settings + host connection status */}
        <div
          style={{
            padding: '8px 10px 10px',
            borderTop: '1px solid rgba(0, 0, 0, 0.06)',
            display: 'flex',
            flexDirection: 'column',
            gap: 6,
            flex: 'none',
          }}
        >
          <button
            className={`desk-nav-row ${section === 'settings' ? 'active' : ''}`}
            onClick={() => setSection('settings')}
          >
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
              <circle cx="12" cy="12" r="3" />
              <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.01a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.01a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
            </svg>
            <span>设置</span>
          </button>

          <div
            style={{
              padding: '2px 10px 0',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 8,
              fontSize: 11,
              color: 'var(--text3)',
              fontVariantNumeric: 'tabular-nums',
            }}
          >
            <span
              style={{
                fontFamily: 'var(--font-mono)',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
            >
              {props.hostStatus?.bindAddr || '127.0.0.1:7681'}
            </span>
            <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
              {props.tunnelStatus?.state === 'running' && (
                <button
                  type="button"
                  onClick={() => {
                    setSection('settings');
                    setSettingsTab('general');
                  }}
                  style={{
                    fontSize: 10.5,
                    fontWeight: 600,
                    color: 'var(--green)',
                    background: 'rgba(22, 163, 74, 0.1)',
                    padding: '1px 6px',
                    borderRadius: 999,
                  }}
                  title={props.tunnelStatus.publicUrl || '4G/5G 远程通道在线'}
                >
                  4G/5G
                </button>
              )}
              <span style={{ color: props.wsState === 'connected' ? 'var(--green)' : 'var(--orange)', fontWeight: 550 }}>
                {props.wsState === 'connected' ? (props.rttMs ? `${props.rttMs}ms` : '已连接') : '重连中'}
              </span>
            </div>
          </div>
        </div>
      </aside>

      {/* CENTER MAIN CANVAS — Pure white, generous Codex reading width */}
      <main className="desk-main">
        {section === 'chat' && props.activeSession && (
          <>
            <header className="desk-topbar">
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                <span
                  style={{
                    fontSize: 14,
                    fontWeight: 620,
                    color: 'var(--text)',
                    whiteSpace: 'nowrap',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                  }}
                >
                  {props.activeSession.title}
                </span>
                {props.activeSession.cwd && (
                  <button
                    type="button"
                    className="desk-ghost-btn"
                    style={{
                      height: 24,
                      padding: '0 8px',
                      fontSize: 11.5,
                      color: 'var(--text2)',
                      background: 'var(--soft)',
                      fontFamily: 'var(--font-mono)',
                      flexShrink: 0,
                    }}
                    title={`点击复制工作目录：${props.activeSession.cwd}`}
                    onClick={() => {
                      void navigator.clipboard?.writeText(props.activeSession!.cwd);
                      props.onToast('已复制工作目录路径');
                    }}
                  >
                    {props.activeSession.project || props.activeSession.cwd.split('/').filter(Boolean).pop()}
                  </button>
                )}
                <span
                  style={{
                    fontSize: 11.5,
                    color: 'var(--text2)',
                    background: 'var(--soft)',
                    padding: '2px 8px',
                    borderRadius: 6,
                    fontFamily: 'var(--font-mono)',
                    flexShrink: 0,
                  }}
                >
                  {props.activeSession.branch || 'main'}
                </span>
              </div>

              <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexShrink: 0 }}>
                <button
                  type="button"
                  className="desk-ghost-btn"
                  title="生成二维码供手机扫码配对"
                  onClick={() => props.onOpenPairing('host')}
                >
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <rect x="3" y="3" width="7" height="7" rx="1" />
                    <rect x="14" y="3" width="7" height="7" rx="1" />
                    <rect x="3" y="14" width="7" height="7" rx="1" />
                    <path d="M14 14h3v3h-3zM20 14v3h-3M14 20h6" />
                  </svg>
                  <span>配对手机</span>
                </button>

                <button
                  type="button"
                  className={`desk-ghost-btn ${inspectorOpen ? 'active' : ''}`}
                  title={inspectorOpen ? '收起右侧控制面' : '展开右侧控制面（子 Agent、MCP/技能、Diff、审批）'}
                  aria-label={inspectorOpen ? '收起右侧控制面' : '展开右侧控制面'}
                  aria-expanded={inspectorOpen}
                  onClick={() => setInspectorOpen((v) => !v)}
                >
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <rect x="3" y="4" width="18" height="16" rx="2" />
                    <path d="M15 4v16" />
                  </svg>
                  {hasLiveRuntime && <span className="spin-dot" style={{ width: 10, height: 10 }} />}
                  {props.pendingApprovals.length > 0 && (
                    <span
                      style={{
                        background: 'var(--red)',
                        color: '#fff',
                        fontSize: 10.5,
                        fontWeight: 650,
                        padding: '0 5px',
                        borderRadius: 999,
                        lineHeight: '16px',
                        fontVariantNumeric: 'tabular-nums',
                      }}
                    >
                      {props.pendingApprovals.length}
                    </span>
                  )}
                </button>
              </div>
            </header>

            <div ref={chatScrollRef} className="scroll" style={{ padding: '28px 32px 20px' }}>
              <div className="desk-center-col">
                {props.activeMessages.length === 0 ? (
                  <div style={{ padding: '80px 16px 40px', textAlign: 'center' }}>
                    <h2 style={{ fontSize: 20, fontWeight: 650, color: 'var(--text)', marginBottom: 6, textWrap: 'balance' }}>
                      {props.activeSession.project || 'Codex 工作区'}
                    </h2>
                    <div style={{ fontSize: 12.5, color: 'var(--text2)', fontFamily: 'var(--font-mono)' }}>
                      {props.activeSession.cwd || '本机 codex app-server 已就绪'}
                    </div>
                    <div className="starter-grid">
                      {[
                        '梳理当前仓库目录结构与核心模块',
                        '检查当前未提交的 Git 改动并做风险审查',
                        '运行当前项目的测试并汇总结果',
                      ].map((prompt) => (
                        <button
                          key={prompt}
                          type="button"
                          className="starter-pill"
                          onClick={() => props.onDraftChange(prompt)}
                        >
                          {prompt}
                        </button>
                      ))}
                    </div>
                  </div>
                ) : (
                  props.activeMessages.map((m) => {
                    const isCopied = copiedMsgId === m.id;
                    const isForking = forkingMsgId === m.id;
                    const handleCopy = () => {
                      void navigator.clipboard?.writeText(m.content);
                      setCopiedMsgId(m.id);
                      props.onToast('已复制消息内容');
                      window.setTimeout(() => {
                        setCopiedMsgId((cur) => (cur === m.id ? null : cur));
                      }, 1500);
                    };
                    const handleFork = async () => {
                      if (!props.activeSession || forkingMsgId) return;
                      setForkingMsgId(m.id);
                      try {
                        await props.onForkSession(props.activeSession.id, m.id);
                      } catch (err) {
                        props.onToast(err instanceof Error ? `分叉失败：${err.message}` : '分叉失败');
                      } finally {
                        setForkingMsgId(null);
                      }
                    };
                    const actionsBar = (
                      <div className={`desk-msg-actions ${m.role === 'user' ? 'right' : ''}`}>
                        <button
                          type="button"
                          className="desk-msg-act-btn"
                          title="复制消息内容"
                          onClick={handleCopy}
                        >
                          {isCopied ? (
                            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="#16a34a" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                              <polyline points="20 6 9 17 4 12" />
                            </svg>
                          ) : (
                            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                              <rect x="9" y="9" width="13" height="13" rx="2" />
                              <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
                            </svg>
                          )}
                          <span>{isCopied ? '已复制' : '复制'}</span>
                        </button>
                        <button
                          type="button"
                          className="desk-msg-act-btn"
                          title="从此消息分叉为新线程"
                          disabled={isForking}
                          onClick={() => void handleFork()}
                        >
                          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                            <circle cx="12" cy="18" r="3" />
                            <circle cx="6" cy="6" r="3" />
                            <circle cx="18" cy="6" r="3" />
                            <path d="M18 9v2c0 .6-.4 1-1 1H7c-.6 0-1-.4-1-1V9" />
                            <path d="M12 12v3" />
                          </svg>
                          <span>{isForking ? '分叉中…' : '分叉'}</span>
                        </button>
                      </div>
                    );

                    return m.role === 'user' ? (
                      <div key={m.id} className="desk-msg-wrap user">
                        <div className="desk-user-msg" style={{ marginBottom: 4 }}>
                          <div>{m.content}</div>
                          {m.attachments && m.attachments.length > 0 && (
                            <div className="msg-atts">
                              {m.attachments.map((att) => (
                                <a
                                  key={att.id}
                                  className="msg-att-card"
                                  href={props.attachmentUrl(att.id)}
                                  target="_blank"
                                  rel="noreferrer"
                                >
                                  <span>{att.name}</span>
                                </a>
                              ))}
                            </div>
                          )}
                        </div>
                        {actionsBar}
                      </div>
                    ) : (
                      <div key={m.id} className="desk-msg-wrap">
                        {m.agent && (m.agent !== 'codex' || props.agents.filter((a) => a.enabled).length > 1) && (
                          <div
                            style={{
                              fontSize: 11,
                              fontWeight: 600,
                              color: 'var(--text3)',
                              marginBottom: 4,
                              letterSpacing: 0.2,
                            }}
                          >
                            {props.agents.find((a) => a.id === m.agent)?.name ||
                              (m.agent === 'claude' ? 'Claude Code' : m.agent === 'codex' ? 'Codex' : m.agent)}
                          </div>
                        )}
                        <div className="desk-asst-msg" style={{ marginBottom: 4 }}>
                          <SimpleMarkdown text={m.content} />
                        </div>
                        {actionsBar}
                      </div>
                    );
                  })
                )}

                {/* Minimal Codex Vertical Hairline Execution Timeline */}
                {executionSteps.length > 0 && (
                  <div className="exec-timeline">
                    <div className="exec-timeline-head">
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                        {props.activeSession.state === 'running' && (
                          <span className="spin-dot" style={{ width: 10, height: 10 }} />
                        )}
                        <span>
                          执行轨迹 · {executionSteps.length} 步
                          {props.runningActivity ? `（${props.runningActivity}）` : ''}
                        </span>
                      </span>
                      <span style={{ fontSize: 11, color: 'var(--text3)', fontFamily: 'var(--font-mono)' }}>
                        {props.activeSession.state === 'running' ? '实时流式输出' : '已完成'}
                      </span>
                    </div>
                    {executionSteps.slice(-10).map((step) => {
                      const isRunning = step.status === 'running';
                      const isFailed = step.status === 'failed';
                      const kindLabel =
                        step.kind === 'reasoning'
                          ? '思考'
                          : step.kind === 'command'
                            ? '命令'
                            : step.kind === 'mcp'
                              ? 'MCP'
                              : step.kind === 'subagent'
                                ? '子Agent'
                                : step.kind === 'file'
                                  ? '文件'
                                  : step.kind === 'plan'
                                    ? '计划'
                                    : '步骤';
                      return (
                        <details
                          key={step.id}
                          open={isRunning}
                          className={`exec-step ${isRunning ? 'running' : isFailed ? 'failed' : 'completed'}`}
                        >
                          <summary>
                            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                              <span
                                style={{
                                  fontSize: 11,
                                  fontWeight: 600,
                                  color: 'var(--text2)',
                                  flexShrink: 0,
                                }}
                              >
                                {kindLabel}
                              </span>
                              <span
                                style={{
                                  fontFamily: step.kind === 'command' || step.kind === 'mcp' ? 'var(--font-mono)' : 'inherit',
                                  color: 'var(--text)',
                                  overflow: 'hidden',
                                  textOverflow: 'ellipsis',
                                  whiteSpace: 'nowrap',
                                }}
                              >
                                {step.title}
                              </span>
                            </span>
                            <span
                              style={{
                                fontSize: 11,
                                color: isFailed ? 'var(--red)' : isRunning ? 'var(--orange)' : 'var(--text3)',
                                fontFamily: 'var(--font-mono)',
                                fontVariantNumeric: 'tabular-nums',
                                flexShrink: 0,
                              }}
                            >
                              {isRunning
                                ? '执行中…'
                                : isFailed
                                  ? `失败${step.exitCode !== undefined ? ` (${step.exitCode})` : ''}`
                                  : step.durationMs
                                    ? `${(step.durationMs / 1000).toFixed(1)}s`
                                    : '完成'}
                            </span>
                          </summary>
                          {step.output && <pre className="exec-step-out">{step.output}</pre>}
                        </details>
                      );
                    })}
                  </div>
                )}

                {props.activeStreaming && (
                  <div className="desk-asst-msg">
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, color: '#8a8a85', marginBottom: 6 }}>
                      <span className="spin-dot" style={{ width: 11, height: 11 }} />
                      <span>正在生成…</span>
                    </div>
                    <SimpleMarkdown text={props.activeStreaming} />
                  </div>
                )}
              </div>
            </div>

            <div
              style={{
                flex: 'none',
                padding: '10px 32px 22px',
                background: 'linear-gradient(180deg, rgba(255,255,255,0) 0%, #ffffff 24%)',
              }}
            >
              <div className="desk-center-col">
                {props.sessionPendingApprovals.map((ap) => (
                  <ApprovalCard
                    key={ap.id}
                    approval={ap}
                    session={props.activeSession!}
                    variant="inline"
                    onDecide={props.onDecideApproval}
                  />
                ))}
                <ChatComposer
                  variant="desktop"
                  session={props.activeSession}
                  runningActivity={props.runningActivity}
                  agents={props.agents}
                  agentModelsById={props.agentModelsById}
                  models={props.models}
                  skills={props.skills}
                  mcpServers={props.mcpServers}
                  defaultModel={props.defaultModel}
                  defaultReasoningEffort={props.defaultReasoningEffort}
                  draftText={props.draftText}
                  sending={props.sending}
                  onDraftChange={props.onDraftChange}
                  onSend={props.onSend}
                  onUploadFile={props.onUploadFile}
                  onUpdateModel={props.onUpdateModel}
                />
              </div>
            </div>
          </>
        )}

        {section === 'mcp' && (
          <>
            <header className="desk-topbar" style={{ gap: 12 }}>
              <div
                style={{
                  fontSize: 14.5,
                  fontWeight: 620,
                  color: '#171717',
                  minWidth: 0,
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                }}
              >
                MCP 服务器（{props.mcpServers.length}）与 Skills（{props.skills.length}）
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0, whiteSpace: 'nowrap' }}>
                <button
                  className="desk-ghost-btn"
                  style={{ whiteSpace: 'nowrap', flexShrink: 0 }}
                  onClick={() => void props.onRefreshAll()}
                >
                  刷新
                </button>
                <button
                  className="btn-black"
                  style={{ padding: '6px 14px', fontSize: 12.5, whiteSpace: 'nowrap', flexShrink: 0 }}
                  onClick={() => void props.onReloadMCP()}
                >
                  重新加载 MCP
                </button>
              </div>
            </header>
            <div className="scroll" style={{ padding: '20px 28px' }}>
              <div className="desk-center-col">
                <AgentManagerCard
                  agents={props.agents}
                  onScan={props.onScanAgents}
                  onCreate={props.onCreateAgent}
                  onToggle={props.onToggleAgent}
                  onDelete={props.onDeleteAgent}
                />

                <div className="sec-label" style={{ paddingLeft: 2 }}>
                  MCP 服务器
                </div>
                <div className="mcp-card" style={{ margin: '0 0 20px', borderRadius: 14 }}>
                  {props.mcpServers.map((srv) => {
                    const ok = srv.status === 'running';
                    const shortVer = srv.version && srv.version.length > 12 ? srv.version.slice(0, 8) : srv.version;
                    return (
                      <div key={srv.name} className="mcp-row">
                        <div className="mcp-main">
                          <b style={{ fontSize: 14 }}>{srv.name}</b>
                          <span style={{ fontSize: 12 }} title={srv.version || srv.error || undefined}>
                            {srv.error
                              ? srv.error
                              : `${srv.toolsCount} 个工具${shortVer ? ` · v${shortVer}` : ''}`}
                          </span>
                        </div>
                        <span className={`status-tag ${ok ? 'ok' : 'off'}`}>{ok ? '运行中' : '异常'}</span>
                      </div>
                    );
                  })}
                </div>

                <div className="sec-label" style={{ paddingLeft: 2 }}>
                  本机 Codex Skills（共 {props.skills.length} 个）
                </div>
                <div className="mcp-card" style={{ margin: 0, borderRadius: 14 }}>
                  {props.skills.slice(0, 40).map((sk) => (
                    <div key={sk.name} className="mcp-row">
                      <div className="mcp-main">
                        <b style={{ fontSize: 14 }}>{sk.displayName || sk.name}</b>
                        <span style={{ fontSize: 12 }}>{sk.description || sk.name}</span>
                      </div>
                      <span className="status-tag ok">{sk.enabled === false ? '已停用' : '已启用'}</span>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          </>
        )}

        {section === 'settings' && (
          <>
            <header className="desk-topbar">
              <div style={{ display: 'flex', alignItems: 'center', gap: 14 }}>
                <div style={{ fontSize: 14.5, fontWeight: 620, color: '#171717' }}>设置</div>
                <div className="seg-pill">
                  <button
                    type="button"
                    className={settingsTab === 'general' ? 'active' : ''}
                    onClick={() => setSettingsTab('general')}
                  >
                    连接与远程
                  </button>
                  <button
                    type="button"
                    className={settingsTab === 'devices' ? 'active' : ''}
                    onClick={() => {
                      setSettingsTab('devices');
                      void props.onRefreshAll();
                    }}
                  >
                    已绑定设备 ({props.devices.filter((d) => !d.revoked).length})
                  </button>
                  <button
                    type="button"
                    className={settingsTab === 'audit' ? 'active' : ''}
                    onClick={() => {
                      setSettingsTab('audit');
                      void props.onRefreshAll();
                    }}
                  >
                    审计日志 ({props.auditEntries.length})
                  </button>
                </div>
              </div>
              {settingsTab === 'audit' ? (
                <button className="desk-ghost-btn" onClick={() => void props.onRefreshAll()}>
                  刷新日志
                </button>
              ) : (
                <button className="btn-black" style={{ padding: '6px 14px', fontSize: 12.5 }} onClick={() => props.onOpenPairing('host')}>
                  生成配对二维码
                </button>
              )}
            </header>

            <div className="scroll" style={{ padding: '22px 28px 32px' }}>
              <div className="desk-center-col" style={{ maxWidth: 720 }}>
                {settingsTab === 'general' && (
                  <>
                    <div className="desk-sec-head" style={{ padding: '0 2px 8px' }}>
                      <span>4G/5G 远程访问</span>
                      <span>内嵌 Tailscale Funnel</span>
                    </div>
                    <div className="set-card" style={{ margin: '0 0 22px', borderRadius: 14, padding: '16px 18px' }}>
                      <div className="set-row" style={{ alignItems: 'flex-start', paddingTop: 0 }}>
                        <div className="set-left" style={{ paddingRight: 16 }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                            <b style={{ fontSize: 14.5 }}>远程安全通道</b>
                            <span
                              className={`status-tag ${
                                props.tunnelStatus?.state === 'running'
                                  ? 'ok'
                                  : props.tunnelStatus?.state === 'needs_login' || props.tunnelStatus?.state === 'starting'
                                    ? 'warn'
                                    : 'off'
                              }`}
                            >
                              {props.tunnelStatus?.state === 'running'
                                ? props.tunnelStatus.funnelActive
                                  ? '4G/5G 已上线'
                                  : 'Tailnet 已上线'
                                : props.tunnelStatus?.state === 'needs_login'
                                  ? '等待浏览器登录'
                                  : props.tunnelStatus?.state === 'starting'
                                    ? '正在启动…'
                                    : props.tunnelStatus?.state === 'error'
                                      ? '异常'
                                      : '未开启'}
                            </span>
                          </div>
                          <span style={{ fontSize: 12.5, lineHeight: 1.55, marginTop: 4 }}>
                            Mac 端内置 tsnet，手机无需装任何额外 App，4G/5G 直接扫码 HTTPS 加密直连；远程请求强制校验设备令牌（未配对直接 401）。
                          </span>
                        </div>

                        {props.tunnelStatus?.state === 'running' ||
                        props.tunnelStatus?.state === 'starting' ||
                        props.tunnelStatus?.state === 'needs_login' ? (
                          <button
                            className="btn-outline"
                            style={{ padding: '6px 12px', fontSize: 12, flexShrink: 0 }}
                            disabled={tunnelBusy}
                            onClick={async () => {
                              setTunnelBusy(true);
                              try {
                                await props.onStopTunnel();
                              } finally {
                                setTunnelBusy(false);
                              }
                            }}
                          >
                            关闭远程访问
                          </button>
                        ) : (
                          <button
                            className="btn-black"
                            style={{ padding: '6px 14px', fontSize: 12.5, flexShrink: 0 }}
                            disabled={tunnelBusy}
                            onClick={async () => {
                              setTunnelBusy(true);
                              try {
                                await props.onStartTunnel({
                                  hostname: 'codex-remote',
                                  authKey: tunnelAuthKey.trim() || undefined,
                                  funnel: true,
                                });
                                setTunnelAuthKey('');
                              } finally {
                                setTunnelBusy(false);
                              }
                            }}
                          >
                            {tunnelBusy ? '启动中…' : '开启 4G/5G 远程访问'}
                          </button>
                        )}
                      </div>

                      {props.tunnelStatus?.state === 'needs_login' && props.tunnelStatus.authUrl && (
                        <div
                          className="set-row"
                          style={{
                            flexDirection: 'column',
                            alignItems: 'stretch',
                            background: '#f6f6f5',
                            borderRadius: 10,
                            padding: 12,
                            marginTop: 8,
                            borderTop: 0,
                          }}
                        >
                          <div style={{ fontSize: 12.5, color: '#171717', fontWeight: 550 }}>
                            首次开启需在浏览器授权登录一次你的 Tailscale 账号（之后自动静默重连）：
                          </div>
                          <div style={{ display: 'flex', gap: 8, marginTop: 6 }}>
                            <a
                              href={props.tunnelStatus.authUrl}
                              target="_blank"
                              rel="noreferrer"
                              className="btn-black"
                              style={{ textDecoration: 'none', padding: '7px 14px', fontSize: 12.5 }}
                            >
                              在浏览器中登录 Tailscale ↗
                            </a>
                            <button
                              type="button"
                              className="btn-outline"
                              style={{ padding: '7px 12px', fontSize: 12.5 }}
                              onClick={() => {
                                void navigator.clipboard?.writeText(props.tunnelStatus?.authUrl ?? '');
                                props.onToast('已复制登录链接');
                              }}
                            >
                              复制链接
                            </button>
                          </div>
                        </div>
                      )}

                      {props.tunnelStatus?.state === 'running' && props.tunnelStatus.publicUrl && (
                        <div
                          className="set-row"
                          style={{
                            flexDirection: 'column',
                            alignItems: 'stretch',
                            background: '#f6f6f5',
                            borderRadius: 10,
                            padding: 12,
                            marginTop: 8,
                            borderTop: 0,
                          }}
                        >
                          <div style={{ fontSize: 12, color: '#737373' }}>专属 HTTPS 远程地址（已自动设为扫码配对首选）</div>
                          <div
                            style={{
                              fontFamily: 'var(--font-mono)',
                              fontSize: 13,
                              fontWeight: 600,
                              color: '#171717',
                              wordBreak: 'break-all',
                            }}
                          >
                            {props.tunnelStatus.publicUrl}
                          </div>
                          <div style={{ display: 'flex', gap: 8, marginTop: 6 }}>
                            <button
                              type="button"
                              className="btn-black"
                              style={{ padding: '7px 14px', fontSize: 12.5 }}
                              onClick={() => props.onOpenPairing('host')}
                            >
                              生成 4G/5G 配对二维码
                            </button>
                            <button
                              type="button"
                              className="btn-outline"
                              style={{ padding: '7px 12px', fontSize: 12.5 }}
                              onClick={() => {
                                void navigator.clipboard?.writeText(props.tunnelStatus?.publicUrl ?? '');
                                props.onToast('已复制远程地址');
                              }}
                            >
                              复制地址
                            </button>
                          </div>
                        </div>
                      )}

                      {props.tunnelStatus?.lastError && (
                        <div className="error-strip" style={{ margin: '8px 0 0', fontSize: 12, borderRadius: 8 }}>
                          <span>{props.tunnelStatus.lastError}</span>
                        </div>
                      )}

                      {(!props.tunnelStatus || props.tunnelStatus.state === 'stopped' || props.tunnelStatus.state === 'error') && (
                        <div className="set-row" style={{ flexDirection: 'column', alignItems: 'stretch', paddingTop: 12, paddingBottom: 0 }}>
                          <div className="set-left">
                            <b style={{ fontSize: 12.5, color: '#525252' }}>Tailscale Auth Key（可选）</b>
                            <span style={{ fontSize: 11.5 }}>留空则自动弹出浏览器登录链接；也可直接粘贴 tskey-auth-... 一步完成</span>
                          </div>
                          <input
                            className="field-input"
                            type="password"
                            value={tunnelAuthKey}
                            onChange={(e) => setTunnelAuthKey(e.target.value)}
                            placeholder="tskey-auth-...（留空即可）"
                          />
                        </div>
                      )}
                    </div>

                    <div className="desk-sec-head" style={{ padding: '0 2px 8px' }}>
                      <span>通用与本机连接</span>
                    </div>
                    <div className="set-card" style={{ margin: 0, borderRadius: 14, padding: '8px 18px' }}>
                      <div className="set-row" style={{ padding: '12px 0' }}>
                        <div className="set-left">
                          <b style={{ fontSize: 14 }}>草稿按会话自动保存（断线续写）</b>
                          <span style={{ fontSize: 12.5 }}>输入即写本地，380ms 防抖同步至宿主机</span>
                        </div>
                        <button
                          className={`switch ${props.autoDraftSync ? 'on' : ''}`}
                          onClick={() => props.onUpdateConn({ autoDraftSync: !props.autoDraftSync })}
                        />
                      </div>
                      <div className="set-row" style={{ flexDirection: 'column', alignItems: 'stretch', padding: '12px 0' }}>
                        <div className="set-left">
                          <b style={{ fontSize: 14 }}>宿主机地址</b>
                          <span style={{ fontSize: 12.5 }}>本机桌面端默认 127.0.0.1:7681；也可切换为其他远程宿主机地址</span>
                        </div>
                        <input
                          className="field-input"
                          value={props.baseUrl}
                          onChange={(e) => props.onUpdateConn({ baseUrl: e.target.value })}
                          placeholder="http://127.0.0.1:7681"
                        />
                      </div>
                      <div className="set-row" style={{ flexDirection: 'column', alignItems: 'stretch', padding: '12px 0' }}>
                        <div className="set-left">
                          <b style={{ fontSize: 14 }}>设备令牌（AGENTD_DEVICE_TOKEN）</b>
                          <span style={{ fontSize: 12.5 }}>连接远程宿主机时必填；本机回环开发模式可留空</span>
                        </div>
                        <input
                          className="field-input"
                          type="password"
                          value={props.token}
                          onChange={(e) => props.onUpdateConn({ token: e.target.value })}
                          placeholder="留空为本机回环开发模式"
                        />
                      </div>
                    </div>
                  </>
                )}

                {settingsTab === 'devices' && (
                  <>
                    <div className="desk-sec-head" style={{ padding: '0 2px 8px' }}>
                      <span>已绑定设备</span>
                      <span>
                        已激活 {props.devices.filter((d) => !d.revoked).length} / 共 {props.devices.length} 台
                      </span>
                    </div>
                    <div className="set-card" style={{ margin: 0, borderRadius: 14, padding: '4px 18px' }}>
                      {props.devices.length === 0 ? (
                        <div style={{ padding: '32px 0', textAlign: 'center', color: '#737373' }}>
                          <div style={{ fontSize: 14, fontWeight: 600, color: '#171717', marginBottom: 6 }}>
                            尚未绑定任何移动设备
                          </div>
                          <div style={{ fontSize: 12.5, marginBottom: 14 }}>
                            点击右上角「生成配对二维码」，使用手机端扫码即可安全绑定
                          </div>
                          <button
                            type="button"
                            className="btn-black"
                            style={{ padding: '7px 16px', fontSize: 12.5 }}
                            onClick={() => props.onOpenPairing('host')}
                          >
                            配对新设备
                          </button>
                        </div>
                      ) : (
                        props.devices.map((dev) => (
                          <div key={dev.id} className="p-row" style={{ cursor: 'default', padding: '13px 0' }}>
                            <div className="p-main">
                              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                                <b style={{ fontSize: 14 }}>{dev.name}</b>
                                <span className={`status-tag ${dev.revoked ? 'off' : 'ok'}`}>
                                  {dev.revoked ? '已吊销' : '已绑定'}
                                </span>
                              </div>
                              <span style={{ fontSize: 12, fontFamily: 'var(--font-mono)', marginTop: 4 }}>
                                {dev.platform} · {dev.tokenPrefix} · 最近活跃 {props.formatRelative(dev.lastSeenAt || dev.createdAt)}
                              </span>
                            </div>
                            <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                              {dev.revoked ? (
                                <button
                                  className="btn-outline"
                                  style={{ padding: '5px 12px', fontSize: 12, color: '#737373' }}
                                  onClick={() => void props.onDeleteDevice(dev.id)}
                                >
                                  删除记录
                                </button>
                              ) : (
                                <button
                                  className="btn-outline"
                                  style={{ padding: '5px 12px', fontSize: 12, color: '#d64545', borderColor: 'rgba(214,69,69,0.28)' }}
                                  onClick={() => void props.onRevokeDevice(dev.id)}
                                >
                                  吊销权限
                                </button>
                              )}
                            </div>
                          </div>
                        ))
                      )}
                    </div>
                  </>
                )}

                {settingsTab === 'audit' && (
                  <>
                    <div className="desk-sec-head" style={{ padding: '0 2px 8px' }}>
                      <span>不可篡改安全审计日志</span>
                      <span>最近 {props.auditEntries.length} 条</span>
                    </div>
                    <div className="set-card" style={{ margin: 0, borderRadius: 14, padding: '4px 18px' }}>
                      {props.auditEntries.length === 0 ? (
                        <div style={{ padding: '32px 0', textAlign: 'center', color: '#737373', fontSize: 13 }}>
                          暂无审计记录
                        </div>
                      ) : (
                        props.auditEntries.map((a) => (
                          <div key={a.id} className="p-row" style={{ cursor: 'default', padding: '11px 0' }}>
                            <div className="p-main">
                              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                                <b style={{ fontSize: 13.5, fontFamily: 'var(--font-mono)' }}>{a.action}</b>
                                <span style={{ fontSize: 11.5, color: '#8a8a85' }}>{props.formatRelative(a.ts)}</span>
                              </div>
                              <span style={{ fontSize: 12, marginTop: 3 }}>
                                操作者：{a.actor}{a.target ? ` · 目标：${a.target}` : ''}
                              </span>
                            </div>
                            <span
                              className={`status-tag ${
                                a.result === 'approved' || a.result === 'paired' ? 'ok' : 'off'
                              }`}
                            >
                              {a.result}
                            </span>
                          </div>
                        ))
                      )}
                    </div>
                  </>
                )}
              </div>
            </div>
          </>
        )}
      </main>

      {/* COLLAPSIBLE RIGHT INSPECTOR — Approvals, Diff, Paired Devices, Audit */}
      {inspectorOpen && (
        <aside className="desk-inspector">
          <div className="desk-ins-head">
            <span>控制面</span>
            <button className="desk-icon-btn" title="收起" onClick={() => setInspectorOpen(false)}>
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M18 6 6 18M6 6l12 12" />
              </svg>
            </button>
          </div>

          <div className="scroll" style={{ padding: '12px 0 20px' }}>
            {/* 1. Subagents */}
            <div className="desk-sec-head" style={{ paddingTop: 2 }}>
              <span>子 Agent</span>
              <span>{runningSubagents > 0 ? `${runningSubagents} 运行中` : subagents.length}</span>
            </div>
            <div style={{ margin: '0 12px 14px', borderRadius: 10, background: '#fff', border: '1px solid rgba(0,0,0,0.06)', padding: '2px 12px' }}>
              {subagents.length === 0 ? (
                <div style={{ padding: '9px 0', fontSize: 12, color: '#737373' }}>
                  当前线程暂无子 Agent 调度
                </div>
              ) : (
                subagents.map((sa) => {
                  const running = sa.status === 'running';
                  const failed = sa.status === 'failed';
                  return (
                    <div key={sa.id} className="p-row" style={{ cursor: 'default', padding: '8px 0', alignItems: 'flex-start' }}>
                      <div className="p-main">
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                          {running && <span className="spin-dot" style={{ width: 10, height: 10 }} />}
                          <b style={{ fontSize: 12.5 }}>{sa.name}</b>
                        </div>
                        {sa.prompt && (
                          <span style={{ fontSize: 11.5, color: '#737373', marginTop: 2 }}>{sa.prompt}</span>
                        )}
                      </div>
                      <span className={`status-tag ${running ? 'warn' : failed ? 'off' : 'ok'}`}>
                        {running ? '运行中' : failed ? '异常' : '已完成'}
                      </span>
                    </div>
                  );
                })
              )}
            </div>

            {/* 2. Active & Recent MCP / Skill Usage */}
            <div className="desk-sec-head">
              <span>MCP 与技能调用</span>
              <button
                style={{ fontSize: 11.5, color: '#171717', fontWeight: 550 }}
                onClick={() => setSection('mcp')}
              >
                全部 ({readyMCPCount}/{props.mcpServers.length})
              </button>
            </div>
            <div style={{ margin: '0 12px 14px', borderRadius: 10, background: '#fff', border: '1px solid rgba(0,0,0,0.06)', padding: '2px 12px' }}>
              {mcpCalls.length === 0 && skillCalls.length === 0 ? (
                <div style={{ padding: '9px 0', fontSize: 12, color: '#737373', lineHeight: 1.5 }}>
                  <div>本会话尚未触发 MCP 工具或技能</div>
                  <div style={{ fontSize: 11, color: '#9b9b96', marginTop: 2 }}>
                    宿主机已就绪 {readyMCPCount} 个 MCP · {props.skills.length} 个技能
                  </div>
                </div>
              ) : (
                <>
                  {mcpCalls.map((call) => {
                    const running = call.status === 'running';
                    const failed = call.status === 'failed';
                    return (
                      <div key={`mcp_${call.id || call.name}`} className="p-row" style={{ cursor: 'default', padding: '8px 0' }}>
                        <div className="p-main">
                          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                            {running && <span className="spin-dot" style={{ width: 10, height: 10 }} />}
                            <b style={{ fontSize: 12.5, fontFamily: 'var(--font-mono)' }}>
                              {call.server ? `${call.server}/${call.name}` : call.name}
                            </b>
                            {call.count > 1 && (
                              <span style={{ fontSize: 10.5, color: '#8a8a85', fontFamily: 'var(--font-mono)' }}>
                                ×{call.count}
                              </span>
                            )}
                          </div>
                          <span style={{ fontSize: 11 }}>
                            MCP{call.detail ? ` · ${call.detail}` : ''}
                          </span>
                        </div>
                        <span className={`status-tag ${running ? 'warn' : failed ? 'off' : 'ok'}`}>
                          {running ? '调用中' : failed ? '失败' : '已调用'}
                        </span>
                      </div>
                    );
                  })}
                  {skillCalls.map((sk) => {
                    const running = sk.status === 'running';
                    return (
                      <div key={`sk_${sk.id || sk.name}`} className="p-row" style={{ cursor: 'default', padding: '8px 0' }}>
                        <div className="p-main">
                          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                            {running && <span className="spin-dot" style={{ width: 10, height: 10 }} />}
                            <b style={{ fontSize: 12.5 }}>{sk.name}</b>
                            {sk.count > 1 && (
                              <span style={{ fontSize: 10.5, color: '#8a8a85', fontFamily: 'var(--font-mono)' }}>
                                ×{sk.count}
                              </span>
                            )}
                          </div>
                          <span style={{ fontSize: 11 }}>
                            技能{sk.detail ? ` · ${sk.detail}` : ''}
                          </span>
                        </div>
                        <span className={`status-tag ${running ? 'warn' : 'ok'}`}>
                          {running ? '执行中' : '已使用'}
                        </span>
                      </div>
                    );
                  })}
                </>
              )}
            </div>

            {/* 3. Pending Approvals */}
            <div className="desk-sec-head">
              <span>待审批</span>
              <span>{props.pendingApprovals.length}</span>
            </div>
            {props.pendingApprovals.length === 0 ? (
              <div style={{ margin: '0 12px 14px', padding: '10px 12px', borderRadius: 10, background: '#fff', border: '1px solid rgba(0,0,0,0.06)', fontSize: 12, color: '#737373' }}>
                暂无待审批操作
              </div>
            ) : (
              props.pendingApprovals.map((ap) => (
                <ApprovalCard
                  key={ap.id}
                  approval={ap}
                  session={props.sessions.find((s) => s.id === ap.sessionId)}
                  variant="overview"
                  onDecide={props.onDecideApproval}
                  onOpenSession={(sid) => {
                    props.onSelectSession(sid);
                    setSection('chat');
                  }}
                />
              ))
            )}

            <div className="desk-sec-head">
              <span>工作区 Diff</span>
              <span>{props.activeDiffs.length}</span>
            </div>
            <div style={{ margin: '0 12px', borderRadius: 10, background: '#fff', border: '1px solid rgba(0,0,0,0.06)', padding: '2px 12px' }}>
              {props.activeDiffs.length === 0 ? (
                <div style={{ padding: '9px 0', fontSize: 12, color: '#737373' }}>当前目录无未提交改动</div>
              ) : (
                props.activeDiffs.slice(0, 8).map((df) => (
                  <div key={df.path} className="p-row" style={{ cursor: 'default', padding: '8px 0' }}>
                    <div className="p-main">
                      <b style={{ fontSize: 12, fontFamily: 'var(--font-mono)', wordBreak: 'break-all' }}>{df.path}</b>
                    </div>
                    <span className="diff-stat" style={{ flexShrink: 0, fontSize: 11.5 }}>
                      <span className="add">+{df.additions}</span>
                      <span className="del">-{df.deletions}</span>
                    </span>
                  </div>
                ))
              )}
            </div>
          </div>
        </aside>
      )}
    </div>
  );
}
