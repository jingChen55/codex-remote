import { FormEvent, useEffect, useMemo, useState } from 'react';
import { AgentManagerCard } from './components/AgentManagerCard';
import { ApprovalCard } from './components/ApprovalCard';
import { ChatComposer } from './components/ChatComposer';
import { DesktopWorkbench } from './components/DesktopWorkbench';
import {
  IconAlert,
  IconArchive,
  IconBranch,
  IconCheck,
  IconChevronDown,
  IconChevronLeft,
  IconChevronRight,
  IconClaude,
  IconClose,
  IconCode,
  IconCodex,
  IconCopy,
  IconCpu,
  IconEdit,
  IconFileDiff,
  IconFolder,
  IconGlobe,
  IconRefresh,
  IconSearch,
} from './components/Icons';
import { PairingModal, PairingMode } from './components/PairingModal';
import { useAgentStore } from './store/useAgentStore';
import { Attachment } from './types/protocol';

type ViewName = 'overview' | 'chat' | 'projects' | 'mcp' | 'preview' | 'settings';
type FilterTab = 'recent' | 'pending' | 'running' | 'archived';
type McpTab = 'servers' | 'skills' | 'config';
type PreviewTab = 'service' | 'api' | 'annotate';

function formatRelative(ts: number): string {
  if (!ts) return '刚刚';
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return '刚刚';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时`;
  return `${Math.floor(diffSec / 86400)} 天前`;
}

export function App() {
  const store = useAgentStore();

  const [view, setView] = useState<ViewName>('overview');
  const [filter, setFilter] = useState<FilterTab>('recent');
  const [mcpTab, setMcpTab] = useState<McpTab>('servers');
  const [previewTab, setPreviewTab] = useState<PreviewTab>('annotate');
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');

  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(null);
  const [draftText, setDraftText] = useState('');
  const [sending, setSending] = useState(false);

  const [showNewModal, setShowNewModal] = useState(false);
  const [newTitle, setNewTitle] = useState('');
  const [newProject, setNewProject] = useState('');
  const [newCwd, setNewCwd] = useState('');
  const [showDirBrowser, setShowDirBrowser] = useState(false);
  const [dirBrowserState, setDirBrowserState] = useState<{
    current: string;
    parent: string;
    home: string;
    isGit: boolean;
    dirs: Array<{ name: string; path: string; isGit: boolean }>;
  } | null>(null);
  const [dirLoading, setDirLoading] = useState(false);

  const [skillSwitches, setSkillSwitches] = useState<Record<string, boolean>>({});
  const [strictToggle, setStrictToggle] = useState(true);
  const [matchSameTask, setMatchSameTask] = useState(true);
  const [showConnForm, setShowConnForm] = useState(false);
  const [showAuditDrawer, setShowAuditDrawer] = useState(false);
  const [pairingModal, setPairingModal] = useState<{ mode: PairingMode; code?: string } | null>(null);

  // Detect ?pair=CODE when mobile scans the host QR code
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const pairCode = params.get('pair');
    if (pairCode) {
      setPairingModal({ mode: 'claim', code: pairCode });
      params.delete('pair');
      const clean = `${window.location.pathname}${params.toString() ? `?${params.toString()}` : ''}`;
      window.history.replaceState({}, '', clean);
    }
  }, []);
  const [previewUrl, setPreviewUrl] = useState('http://127.0.0.1:3000');
  const [previewInput, setPreviewInput] = useState('http://127.0.0.1:3000');
  const [previewReloadKey, setPreviewReloadKey] = useState(0);
  const [annotateNote, setAnnotateNote] = useState('');

  useEffect(() => {
    if (!selectedSessionId && store.sessions.length > 0) {
      setSelectedSessionId(store.sessions[0].id);
    }
  }, [selectedSessionId, store.sessions]);

  const activeSession = useMemo(
    () => store.sessions.find((s) => s.id === selectedSessionId) ?? store.sessions[0] ?? null,
    [store.sessions, selectedSessionId],
  );

  useEffect(() => {
    if (!activeSession) return;
    void store.loadSessionMessages(activeSession.id);
    let cancelled = false;
    store.loadSessionDraft(activeSession.id).then((text) => {
      if (!cancelled) setDraftText(text);
    });
    return () => {
      cancelled = true;
    };
  }, [activeSession?.id, store.loadSessionMessages, store.loadSessionDraft]);

  const pendingApprovals = useMemo(
    () => store.approvals.filter((a) => a.state === 'pending'),
    [store.approvals],
  );

  const sessionPendingApprovals = useMemo(
    () => (activeSession ? pendingApprovals.filter((a) => a.sessionId === activeSession.id) : []),
    [pendingApprovals, activeSession],
  );

  const filteredSessions = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return store.sessions.filter((s) => {
      if (q && !s.title.toLowerCase().includes(q) && !s.project.toLowerCase().includes(q)) {
        return false;
      }
      if (filter === 'pending') {
        return s.state === 'approval' || pendingApprovals.some((a) => a.sessionId === s.id);
      }
      if (filter === 'running') return s.state === 'running';
      if (filter === 'archived') return s.state === 'archived';
      return s.state !== 'archived';
    });
  }, [store.sessions, filter, pendingApprovals, searchQuery]);

  const runningSessions = useMemo(
    () => filteredSessions.filter((s) => s.state === 'running' || s.state === 'approval'),
    [filteredSessions],
  );
  const completedSessions = useMemo(
    () => filteredSessions.filter((s) => s.state !== 'running' && s.state !== 'approval'),
    [filteredSessions],
  );

  const projectsSummary = useMemo(() => {
    const map = new Map<string, number>();
    for (const s of store.sessions) {
      const key = s.project || 'codex';
      map.set(key, (map.get(key) ?? 0) + 1);
    }
    return Array.from(map.entries()).map(([name, count]) => ({ name, count }));
  }, [store.sessions]);

  const activeMessages = activeSession ? (store.messagesBySession[activeSession.id] ?? []) : [];
  const activeStreaming = activeSession ? (store.streamingBySession[activeSession.id] ?? '') : '';
  const activeDiffs = activeSession ? (store.diffsBySession[activeSession.id] ?? []) : [];

  const openSession = (sessionId: string) => {
    setSelectedSessionId(sessionId);
    setView('chat');
  };

  const handleDraftChange = (val: string) => {
    setDraftText(val);
    if (activeSession) {
      store.persistDraft(activeSession.id, val);
    }
  };

  const handleSend = async (content: string, attachments: Attachment[]) => {
    if (!activeSession || sending) return;
    setSending(true);
    try {
      await store.sendMessage(
        activeSession.id,
        content,
        attachments.map((a) => a.id),
      );
      setDraftText('');
    } catch (err) {
      store.showToast(err instanceof Error ? err.message : '发送失败');
    } finally {
      setSending(false);
    }
  };

  const recentWorkspaces = useMemo(() => {
    const seen = new Set<string>();
    const list: Array<{ cwd: string; label: string }> = [];
    for (const s of store.sessions) {
      if (s.cwd && !seen.has(s.cwd)) {
        seen.add(s.cwd);
        const parts = s.cwd.split('/').filter(Boolean);
        list.push({ cwd: s.cwd, label: s.project || parts[parts.length - 1] || s.cwd });
      }
      if (list.length >= 6) break;
    }
    return list;
  }, [store.sessions]);

  const selectFolderPath = (dirPath: string) => {
    const clean = dirPath.trim();
    setNewCwd(clean);
    const parts = clean.split('/').filter(Boolean);
    if (parts.length > 0) {
      setNewProject(parts[parts.length - 1]);
    }
  };

  const openDirBrowser = async (targetPath?: string) => {
    setShowDirBrowser(true);
    setDirLoading(true);
    try {
      const res = await store.client.listDirs(targetPath);
      setDirBrowserState(res);
    } catch (err) {
      store.showToast(err instanceof Error ? `读取目录失败：${err.message}` : '读取目录失败');
    } finally {
      setDirLoading(false);
    }
  };

  const handlePickNativeFolder = async () => {
    const desktop = (window as unknown as {
      codexDesktop?: { pickDirectory?: () => Promise<string | null> };
    }).codexDesktop;
    if (desktop?.pickDirectory) {
      const picked = await desktop.pickDirectory();
      if (picked) {
        selectFolderPath(picked);
      }
      return;
    }
    await openDirBrowser(newCwd || activeSession?.cwd || undefined);
  };

  const openNewSessionModal = (preset?: { project?: string; cwd?: string }) => {
    if (preset?.cwd) {
      selectFolderPath(preset.cwd);
      if (preset.project) setNewProject(preset.project);
    } else if (preset?.project) {
      setNewProject(preset.project);
    } else if (!newCwd && activeSession?.cwd) {
      selectFolderPath(activeSession.cwd);
    }
    setShowDirBrowser(false);
    setShowNewModal(true);
  };

  const handleCreateSession = async (e: FormEvent) => {
    e.preventDefault();
    if (!newTitle.trim()) return;
    try {
      const cleanCwd = newCwd.trim();
      const derivedProject =
        newProject.trim() ||
        (cleanCwd ? cleanCwd.split('/').filter(Boolean).pop() : '') ||
        'codex-remote';
      const created = await store.createSession({
        title: newTitle.trim(),
        project: derivedProject,
        cwd: cleanCwd || undefined,
        agent: 'codex',
        branch: cleanCwd ? '' : 'main',
      });
      setNewTitle('');
      setShowDirBrowser(false);
      setShowNewModal(false);
      openSession(created.id);
    } catch (err) {
      store.showToast(err instanceof Error ? err.message : '创建失败');
    }
  };

  const hideTabBar = view === 'chat' || view === 'preview';
  const dotCls =
    store.wsState === 'connected' ? 'green-dot' : store.wsState === 'reconnecting' ? 'green-dot warn' : 'green-dot off';

  return (
    <div className="app-stage">
      <div className="app-screen">
        {/* DESKTOP 3-COLUMN WORKBENCH (>= 900px) */}
        <DesktopWorkbench
          wsState={store.wsState}
          rttMs={store.rttMs}
          hostStatus={store.hostStatus}
          errorBanner={store.errorBanner}
          sessions={store.sessions}
          filteredSessions={filteredSessions}
          activeSession={activeSession}
          activeMessages={activeMessages}
          activeStreaming={activeStreaming}
          activeDiffs={activeDiffs}
          activeRuntime={activeSession ? store.runtimeBySession[activeSession.id] : undefined}
          runningActivity={activeSession ? store.activityBySession[activeSession.id] : undefined}
          pendingApprovals={pendingApprovals}
          sessionPendingApprovals={sessionPendingApprovals}
          mcpServers={store.mcpServers}
          skills={store.skills}
          models={store.models}
          defaultModel={store.defaultModel}
          defaultReasoningEffort={store.defaultReasoningEffort}
          devices={store.devices}
          agents={store.agents}
          agentModelsById={store.agentModelsById}
          tunnelStatus={store.tunnelStatus}
          auditEntries={store.auditEntries}
          syncingCodex={store.syncingCodex}
          filter={filter}
          searchQuery={searchQuery}
          draftText={draftText}
          sending={sending}
          autoDraftSync={store.conn.autoDraftSync}
          baseUrl={store.conn.baseUrl}
          token={store.conn.token}
          formatRelative={formatRelative}
          attachmentUrl={(id) => store.client.attachmentUrl(id)}
          onFilterChange={setFilter}
          onSearchChange={setSearchQuery}
          onSelectSession={(id) => setSelectedSessionId(id)}
          onNewSession={openNewSessionModal}
          onForkSession={async (sessionId, upToMessageId) => {
            const forked = await store.forkSession(sessionId, upToMessageId);
            setSelectedSessionId(forked.id);
          }}
          onSyncCodex={store.syncCodexThreads}
          onRefreshAll={store.refreshAll}
          onReloadMCP={store.reloadMCP}
          onDraftChange={handleDraftChange}
          onSend={handleSend}
          onUploadFile={(file) =>
            activeSession ? store.uploadAttachment(activeSession.id, file) : Promise.reject(new Error('no session'))
          }
          onUpdateModel={async (patch) => {
            if (activeSession) await store.updateSessionConfig(activeSession.id, patch);
          }}
          onDecideApproval={store.decideApproval}
          onOpenPairing={(mode) => setPairingModal({ mode })}
          onRevokeDevice={store.revokeDevice}
          onDeleteDevice={store.deleteDevice}
          onStartTunnel={store.startTunnel}
          onStopTunnel={store.stopTunnel}
          onScanAgents={store.scanAgents}
          onCreateAgent={store.createAgent}
          onToggleAgent={store.toggleAgent}
          onDeleteAgent={store.deleteAgent}
          onUpdateConn={store.updateConnSettings}
          onToast={store.showToast}
        />

        {/* MOBILE CHIRIN SHELL (< 900px) */}
        <div className="mobile-only-shell">
        <div className="views">
          {/* ===== 01 会话总览 (overview) ===== */}
          {view === 'overview' && (
            <section className="view">
              <div className="top-head">
                <button
                  type="button"
                  className="device-pill"
                  onClick={() => void store.syncCodexThreads()}
                  title="点击同步宿主机 Codex 会话"
                >
                  <span className={dotCls} />
                  <span>{store.hostStatus?.bindAddr ? '本机 Mac' : '宿主机'}</span>
                  <IconChevronDown size={14} style={{ color: 'var(--text2)' }} />
                </button>
                <div className="head-actions">
                  <button
                    className="round-btn circle"
                    title="搜索会话"
                    onClick={() => setSearchOpen((v) => !v)}
                  >
                    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                      <circle cx="11" cy="11" r="7" />
                      <line x1="21" y1="21" x2="16.65" y2="16.65" />
                    </svg>
                  </button>
                  <button
                    className="round-btn circle"
                    title="同步本机 Codex 会话"
                    disabled={store.syncingCodex}
                    onClick={() => void store.syncCodexThreads()}
                  >
                    {store.syncingCodex ? (
                      '…'
                    ) : (
                      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                        <path d="M21 12a9 9 0 1 1-2.64-6.36" />
                        <polyline points="21 3 21 9 15 9" />
                      </svg>
                    )}
                  </button>
                </div>
              </div>

              {searchOpen && (
                <div className="search-bar">
                  <IconSearch size={15} style={{ color: 'var(--text3)' }} />
                  <input
                    autoFocus
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder="搜索任务名或项目…"
                  />
                  {searchQuery && (
                    <button onClick={() => setSearchQuery('')} style={{ color: 'var(--text2)', display: 'grid', placeItems: 'center' }}>
                      <IconClose size={14} />
                    </button>
                  )}
                </div>
              )}

              <div className="chips">
                <button className={`chip ${filter === 'recent' ? 'active' : ''}`} onClick={() => setFilter('recent')}>
                  最近
                </button>
                <button className={`chip ${filter === 'pending' ? 'active' : ''}`} onClick={() => setFilter('pending')}>
                  待处理 {pendingApprovals.length}
                </button>
                <button className={`chip ${filter === 'running' ? 'active' : ''}`} onClick={() => setFilter('running')}>
                  进行中 {runningSessions.length}
                </button>
                <button
                  className={`chip archive ${filter === 'archived' ? 'active' : ''}`}
                  onClick={() => setFilter('archived')}
                  style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}
                >
                  <IconArchive size={13} />
                  归档
                </button>
              </div>

              {store.errorBanner && (
                <div className="error-strip">
                  <span>{store.errorBanner}</span>
                  <button className="btn-text" style={{ padding: '2px 6px' }} onClick={() => void store.refreshAll()}>
                    重试
                  </button>
                </div>
              )}

              <div className="scroll">
                {pendingApprovals[0] && (
                  <ApprovalCard
                    approval={pendingApprovals[0]}
                    session={store.sessions.find((s) => s.id === pendingApprovals[0].sessionId)}
                    variant="overview"
                    onDecide={store.decideApproval}
                    onOpenSession={openSession}
                  />
                )}

                {runningSessions.length > 0 && (
                  <>
                    <div className="sec-row">
                      <b>进行中</b>
                    </div>
                    <div className="task-list">
                      {runningSessions.map((s) => {
                        const ctxPct = Math.round((s.contextRemaining ?? 1) * 100);
                        const isClaude = s.agent === 'claude';
                        return (
                          <div key={s.id} className="task" onClick={() => openSession(s.id)}>
                            <span className={`agent-ic ${isClaude ? 'claude' : 'codex'}`}>
                              {isClaude ? <IconClaude size={16} /> : <IconCodex size={16} />}
                            </span>
                            <div className="task-main">
                              <div className="task-top">
                                <span className="task-title">{s.title}</span>
                                <span className="task-time">{formatRelative(s.updatedAt)}</span>
                              </div>
                              <div className="task-sub">
                                <span className="task-desc">
                                  {s.project || 'codex'} · {s.state === 'approval' ? '等你确认' : '正在运行'}
                                </span>
                                {ctxPct <= 20 ? (
                                  <span className="ctx-warn">上下文余 {ctxPct}%</span>
                                ) : (
                                  <span style={{ color: 'var(--green)' }}>∿</span>
                                )}
                              </div>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </>
                )}

                <div className="sec-row" style={{ marginTop: 6 }}>
                  <b>最近会话 {completedSessions.length}</b>
                  <span onClick={() => void store.syncCodexThreads()} style={{ cursor: 'pointer' }}>
                    同步 Codex
                  </span>
                </div>

                <div className="task-list" style={{ marginBottom: 108 }}>
                  {completedSessions.length === 0 ? (
                    <div style={{ padding: '24px 8px', textAlign: 'center', color: 'var(--text2)', fontSize: 13 }}>
                      暂无会话，点击右上角「↻」同步本机 Codex，或点击右下角「＋」新建。
                    </div>
                  ) : (
                    completedSessions.map((s) => {
                      const isClaude = s.agent === 'claude';
                      return (
                        <div key={s.id} className="task" onClick={() => openSession(s.id)}>
                          <span className={`agent-ic ${isClaude ? 'claude' : 'codex'}`}>
                            {isClaude ? <IconClaude size={16} /> : <IconCodex size={16} />}
                          </span>
                          <div className="task-main">
                            <div className="task-top">
                              <span className="task-title">{s.title}</span>
                              <span className="task-time">{formatRelative(s.updatedAt)}</span>
                            </div>
                            <div className="task-sub">
                              <span className="task-desc" style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                                {s.project || 'codex'} · <IconBranch size={12} style={{ color: 'var(--text3)' }} /> {s.branch || 'main'}
                              </span>
                            </div>
                          </div>
                        </div>
                      );
                    })
                  )}
                </div>
              </div>
            </section>
          )}

          {/* ===== 02/03 Codex & Claude 对话页 (chat) ===== */}
          {view === 'chat' && activeSession && (
            <section className="view">
              <div className="chat-top">
                <button className="round-btn circle" onClick={() => setView('overview')} title="返回">
                  <IconChevronLeft size={18} />
                </button>
                <div className="chat-title-box">
                  <div className="chat-title" style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: 4 }}>
                    <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{activeSession.title}</span>
                    <IconChevronDown size={13} style={{ color: 'var(--text2)' }} />
                  </div>
                  <div className="chat-sub">
                    <span className={dotCls} style={{ width: 5, height: 5 }} />
                    本机 Mac · {activeSession.project || 'codex'}
                  </div>
                </div>
                <div className="tool-group">
                  <button className="tool-btn" title="网页预览与批注" onClick={() => setView('preview')}>
                    <IconGlobe size={16} />
                  </button>
                  <button className="tool-btn" title="MCP 与 Skills" onClick={() => setView('mcp')}>
                    <IconCpu size={16} />
                  </button>
                </div>
              </div>

              <div className="scroll">
                <div className="branch-line" style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 5 }}>
                  <IconBranch size={12} />
                  <span>{activeSession.branch || 'main'} · {activeSession.cwd || activeSession.project}</span>
                </div>

                {activeMessages.length === 0 ? (
                  <div className="assistant-block">
                    <div className="assistant-head">
                      <span
                        className={`agent-ic ${activeSession.agent === 'claude' ? 'claude' : 'codex'}`}
                        style={{ width: 22, height: 22, borderRadius: 7 }}
                      >
                        {activeSession.agent === 'claude' ? <IconClaude size={12} /> : <IconCodex size={12} />}
                      </span>
                      <b>{activeSession.agent === 'claude' ? 'Claude Code' : 'Codex'}</b>
                      <span>{activeSession.model || store.defaultModel || '已连接'}</span>
                    </div>
                    <div className="step-ok">
                      <i><IconCheck size={12} /></i> 已接通宿主机实时会话
                    </div>
                    <div className="assistant-text">
                      可以直接输入指令、使用下方快捷 Slash 命令、切换宿主机真实模型，或点击「＋」上传图片与文件。当 Codex 执行高风险命令或修改文件时，审批请求会实时推送到此页面。
                    </div>
                  </div>
                ) : (
                  activeMessages.map((m) =>
                    m.role === 'user' ? (
                      <div key={m.id} className="user-bubble">
                        {m.content}
                        {m.attachments && m.attachments.length > 0 && (
                          <div className="msg-atts">
                            {m.attachments.map((att) => (
                              <a
                                key={att.id}
                                className="msg-att-card"
                                href={store.client.attachmentUrl(att.id)}
                                target="_blank"
                                rel="noreferrer"
                              >
                                <span>{att.mimeType.startsWith('image/') ? '🖼' : '📄'}</span>
                                <span>{att.name}</span>
                              </a>
                            ))}
                          </div>
                        )}
                      </div>
                    ) : (
                      (() => {
                        const msgAgentId = m.agent || activeSession.agent || 'codex';
                        const msgAgent = store.agents.find((a) => a.id === msgAgentId);
                        const msgAgentLabel =
                          msgAgent?.name ||
                          (msgAgentId === 'claude' ? 'Claude Code' : msgAgentId === 'codex' ? 'Codex' : msgAgentId);
                        return (
                          <div key={m.id} className="assistant-block">
                            <div className="assistant-head">
                              <span
                                className={`agent-ic ${msgAgentId === 'claude' ? 'claude' : 'codex'}`}
                                style={{ width: 22, height: 22, borderRadius: 7 }}
                              >
                                {msgAgentId === 'claude' ? <IconClaude size={12} /> : <IconCodex size={12} />}
                              </span>
                              <b>{msgAgentLabel}</b>
                              <span>#{m.seq}</span>
                            </div>
                            <div className="assistant-text">{m.content}</div>
                            <div className="msg-tools">
                              <button
                                type="button"
                                style={{ cursor: 'pointer', display: 'inline-flex', alignItems: 'center', color: 'inherit' }}
                                title="复制"
                                onClick={() => {
                                  void navigator.clipboard?.writeText(m.content);
                                  store.showToast('已复制到剪贴板');
                                }}
                              >
                                <IconCopy size={14} />
                              </button>
                            </div>
                          </div>
                        );
                      })()
                    ),
                  )
                )}

                {activeStreaming && (
                  <div className="assistant-block">
                    <div className="assistant-head">
                      <span
                        className={`agent-ic ${activeSession.agent === 'claude' ? 'claude' : 'codex'}`}
                        style={{ width: 22, height: 22, borderRadius: 7 }}
                      >
                        {activeSession.agent === 'claude' ? <IconClaude size={12} /> : <IconCodex size={12} />}
                      </span>
                      <b>
                        {store.agents.find((a) => a.id === activeSession.agent)?.name ||
                          (activeSession.agent === 'claude' ? 'Claude Code' : activeSession.agent || 'Codex')}
                      </b>
                      <span>正在生成…</span>
                    </div>
                    <div className="assistant-text">{activeStreaming}</div>
                  </div>
                )}

                {activeDiffs.length > 0 && (
                  <div className="assistant-block">
                    {activeDiffs.slice(0, 3).map((df) => (
                      <div key={df.path} className="diff-card" style={{ marginBottom: 10 }}>
                        <div className="diff-head">
                          <span>{df.path} ›</span>
                          <span className="diff-stat">
                            <span className="add">+{df.additions}</span>
                            <span className="del">-{df.deletions}</span>
                          </span>
                        </div>
                        <div className="diff-body">
                          {df.patch
                            .split('\n')
                            .filter((l) => l.startsWith('+') || l.startsWith('-'))
                            .filter((l) => !l.startsWith('+++') && !l.startsWith('---'))
                            .slice(0, 8)
                            .map((line, idx) => (
                              <span key={idx} className={line.startsWith('+') ? 'add' : 'del'}>
                                {line}
                              </span>
                            ))}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div className="chat-footer">
                {sessionPendingApprovals.map((ap) => (
                  <ApprovalCard
                    key={ap.id}
                    approval={ap}
                    session={activeSession}
                    variant="inline"
                    onDecide={store.decideApproval}
                  />
                ))}

                <ChatComposer
                  session={activeSession}
                  runningActivity={store.activityBySession[activeSession.id]}
                  agents={store.agents}
                  agentModelsById={store.agentModelsById}
                  models={store.models}
                  skills={store.skills}
                  mcpServers={store.mcpServers}
                  defaultModel={store.defaultModel}
                  defaultReasoningEffort={store.defaultReasoningEffort}
                  draftText={draftText}
                  sending={sending}
                  onDraftChange={handleDraftChange}
                  onSend={handleSend}
                  onUploadFile={(file) => store.uploadAttachment(activeSession.id, file)}
                  onUpdateModel={async (patch) => {
                    await store.updateSessionConfig(activeSession.id, patch);
                  }}
                />
              </div>
            </section>
          )}

          {/* ===== 04 MCP 与 Skills (mcp) ===== */}
          {view === 'mcp' && (
            <section className="view">
              <div className="top-head">
                <div>
                  <div className="device-pill" style={{ fontSize: 17 }}>
                    MCP 与 Skills <span style={{ color: 'var(--text2)', fontSize: 12 }}>⌄</span>
                  </div>
                  <div style={{ fontSize: 12, color: 'var(--text2)', marginTop: 2 }}>
                    本机 Mac · {store.mcpServers.filter((m) => m.status === 'running').length}/{store.mcpServers.length} 个服务运行中 · {store.skills.length} 个真实技能
                  </div>
                </div>
                <button className="round-btn circle" onClick={() => void store.refreshAll()} title="刷新">
                  <IconRefresh size={16} />
                </button>
              </div>

              <div className="chips">
                <button className={`chip ${mcpTab === 'servers' ? 'active' : ''}`} onClick={() => setMcpTab('servers')}>
                  MCP 服务 {store.mcpServers.length}
                </button>
                <button className={`chip ${mcpTab === 'skills' ? 'active' : ''}`} onClick={() => setMcpTab('skills')}>
                  Skills {store.skills.length}
                </button>
                <button className={`chip ${mcpTab === 'config' ? 'active' : ''}`} onClick={() => setMcpTab('config')}>
                  配置
                </button>
              </div>

              <div className="scroll" style={{ paddingBottom: 96 }}>
                {(mcpTab === 'servers' || mcpTab === 'config') && (
                  <>
                    <div style={{ padding: '0 14px 12px' }}>
                      <AgentManagerCard
                        agents={store.agents}
                        onScan={store.scanAgents}
                        onCreate={store.createAgent}
                        onToggle={store.toggleAgent}
                        onDelete={store.deleteAgent}
                      />
                    </div>
                    <div className="sec-label">宿主机 MCP 服务器</div>
                    <div className="mcp-card">
                      {store.mcpServers.length === 0 ? (
                        <div className="mcp-row">
                          <div className="mcp-main">
                            <b>正在读取宿主机 MCP 状态…</b>
                            <span>调用 codex app-server mcpServerStatus/list</span>
                          </div>
                        </div>
                      ) : (
                        store.mcpServers.map((srv) => {
                          const ok = srv.status === 'running';
                          return (
                            <div key={srv.name} className="mcp-row">
                              <span
                                className={`agent-ic ${ok ? 'codex' : ''}`}
                                style={{
                                  width: 28,
                                  height: 28,
                                  borderRadius: 9,
                                  ...(ok ? {} : { background: 'var(--soft2)', color: 'var(--text2)' }),
                                }}
                              >
                                <IconCpu size={14} />
                              </span>
                              <div className="mcp-main">
                                <b>{srv.name}</b>
                                <span>
                                  {srv.error
                                    ? srv.error.slice(0, 68)
                                    : `${srv.toolsCount} 个工具${
                                        srv.version
                                          ? ` · v${srv.version.length > 12 ? srv.version.slice(0, 8) : srv.version}`
                                          : ''
                                      }`}
                                </span>
                              </div>
                              <span className={`status-tag ${ok ? 'ok' : srv.status === 'auth_required' ? 'warn' : 'off'}`}>
                                {ok ? '运行中' : srv.status === 'auth_required' ? '需授权' : '异常'}
                              </span>
                            </div>
                          );
                        })
                      )}
                    </div>
                  </>
                )}

                {(mcpTab === 'skills' || mcpTab === 'servers') && (
                  <>
                    <div className="sec-label">
                      本机 Codex Skills · 共 {store.skills.length} 个
                    </div>
                    <div className="mcp-card">
                      {store.skills.length === 0 ? (
                        <div className="mcp-row">
                          <div className="mcp-main">
                            <b>未检测到 Skills</b>
                            <span>请确保宿主机 agentd 已连接到 codex app-server</span>
                          </div>
                        </div>
                      ) : (
                        store.skills.slice(0, 15).map((sk) => {
                          const on = skillSwitches[sk.name] ?? sk.enabled ?? true;
                          return (
                            <div key={sk.name} className="mcp-row">
                              <span className="agent-ic codex" style={{ width: 28, height: 28, borderRadius: 9 }}>
                                <IconCodex size={14} />
                              </span>
                              <div className="mcp-main">
                                <b>{sk.displayName || sk.name}</b>
                                <span>{sk.description || sk.name}</span>
                              </div>
                              <button
                                className={`switch ${on ? 'on' : ''}`}
                                onClick={() =>
                                  setSkillSwitches((prev) => ({ ...prev, [sk.name]: !on }))
                                }
                              />
                            </div>
                          );
                        })
                      )}
                    </div>
                  </>
                )}

                <div className="mcp-actions">
                  <button className="btn-black" onClick={() => void store.reloadMCP()}>
                    重新加载 MCP 配置
                  </button>
                  <button className="btn-outline" onClick={() => void store.syncCodexThreads()}>
                    同步本机 Codex
                  </button>
                </div>
              </div>
            </section>
          )}

          {/* ===== 05 预览与批注 (preview) ===== */}
          {view === 'preview' && (
            <section className="view">
              <div className="web-top">
                <button className="round-btn circle" onClick={() => setView(activeSession ? 'chat' : 'overview')}>
                  <IconChevronLeft size={18} />
                </button>
                <form
                  style={{ flex: 1, margin: '0 8px' }}
                  onSubmit={(e) => {
                    e.preventDefault();
                    const next = previewInput.trim();
                    if (next) {
                      setPreviewUrl(next.startsWith('http') ? next : `http://${next}`);
                      setPreviewReloadKey((k) => k + 1);
                    }
                  }}
                >
                  <input
                    className="field-input"
                    style={{ marginTop: 0, textAlign: 'center', borderRadius: 999, padding: '7px 12px' }}
                    value={previewInput}
                    onChange={(e) => setPreviewInput(e.target.value)}
                    placeholder="输入本机服务地址，如 http://127.0.0.1:3000"
                  />
                </form>
                <button
                  className="round-btn circle"
                  title="刷新预览"
                  onClick={() => {
                    setPreviewReloadKey((k) => k + 1);
                    store.showToast('已刷新页面预览');
                  }}
                >
                  <IconRefresh size={16} />
                </button>
              </div>

              <div className="scroll" style={{ paddingBottom: 92, display: 'flex', flexDirection: 'column' }}>
                {previewTab === 'service' && (
                  <div className="panel-card" style={{ marginTop: 4 }}>
                    {[
                      { label: '前端开发服务 (Vite)', url: `http://${window.location.hostname}:5173` },
                      { label: '常见 Next.js / React 端口', url: `http://${window.location.hostname}:3000` },
                      { label: '常见 Go / API 端口', url: `http://${window.location.hostname}:8080` },
                      { label: 'agentd 健康检查', url: '/healthz' },
                    ].map((svc) => (
                      <div
                        key={svc.url}
                        className="p-row"
                        onClick={() => {
                          setPreviewInput(svc.url);
                          setPreviewUrl(svc.url);
                          setPreviewTab('annotate');
                          setPreviewReloadKey((k) => k + 1);
                        }}
                      >
                        <span className="p-ic"><IconGlobe size={16} /></span>
                        <div className="p-main">
                          <b>{svc.label}</b>
                          <span style={{ fontFamily: 'var(--font-mono)' }}>{svc.url}</span>
                        </div>
                        <span className="status-tag ok">打开</span>
                      </div>
                    ))}
                  </div>
                )}

                {previewTab === 'api' && (
                  <>
                    <div className="sec-label">宿主机运行时接口状态</div>
                    <div className="panel-card">
                      <div className="p-row">
                        <div className="p-main">
                          <b>agentd 监听地址</b>
                          <span style={{ fontFamily: 'var(--font-mono)' }}>{store.hostStatus?.bindAddr || '127.0.0.1:7681'}</span>
                        </div>
                        <span className="status-tag ok">seq #{store.hostStatus?.seq ?? 0}</span>
                      </div>
                      <div className="p-row">
                        <div className="p-main">
                          <b>Codex App Server</b>
                          <span>{store.models.length} 个模型 · {store.skills.length} 个 Skills</span>
                        </div>
                        <span className="status-tag ok">已接入</span>
                      </div>
                      <div className="p-row">
                        <div className="p-main">
                          <b>MCP 服务状态</b>
                          <span>
                            {store.mcpServers.filter((m) => m.status === 'running').length} 运行中 / {store.mcpServers.length} 总数
                          </span>
                        </div>
                        <span className="status-tag ok">实时</span>
                      </div>
                    </div>
                  </>
                )}

                {previewTab === 'annotate' && (
                  <div style={{ flex: 1, display: 'flex', flexDirection: 'column', padding: '0 14px', gap: 10 }}>
                    <div
                      className="web-body"
                      style={{ margin: 0, flex: 1, minHeight: 380, display: 'flex', flexDirection: 'column' }}
                    >
                      <div
                        style={{
                          padding: '8px 12px',
                          background: 'var(--soft)',
                          borderBottom: '1px solid var(--line)',
                          display: 'flex',
                          justifyContent: 'space-between',
                          alignItems: 'center',
                          fontSize: 11.5,
                          color: 'var(--text2)',
                        }}
                      >
                        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                          预览：{previewUrl}
                        </span>
                        <a
                          href={previewUrl}
                          target="_blank"
                          rel="noreferrer"
                          style={{ color: 'var(--text)', fontWeight: 600, textDecoration: 'none', flexShrink: 0, marginLeft: 8 }}
                        >
                          新窗口打开 ↗
                        </a>
                      </div>
                      <iframe
                        key={previewReloadKey}
                        src={previewUrl}
                        title="Local Web Preview"
                        style={{ width: '100%', flex: 1, minHeight: 340, border: 0, background: '#fff' }}
                      />
                    </div>

                    <form
                      className="input-pill"
                      onSubmit={(e) => {
                        e.preventDefault();
                        if (!annotateNote.trim()) return;
                        handleDraftChange(`[页面批注 ${previewUrl}] ${annotateNote.trim()}`);
                        setAnnotateNote('');
                        setView('chat');
                        store.showToast('已将页面批注带回对话输入框');
                      }}
                    >
                      <input
                        value={annotateNote}
                        onChange={(e) => setAnnotateNote(e.target.value)}
                        placeholder="写下此页面的修改批注，带回 Codex 对话…"
                      />
                      <button
                        type="submit"
                        className="btn-black"
                        style={{ padding: '6px 12px', fontSize: 12 }}
                        disabled={!annotateNote.trim()}
                      >
                        带回对话
                      </button>
                    </form>
                  </div>
                )}
              </div>

              <div className="seg-float">
                <button className={previewTab === 'service' ? 'active' : ''} onClick={() => setPreviewTab('service')} style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: 5 }}>
                  <IconGlobe size={13} /> 服务
                </button>
                <button className={previewTab === 'api' ? 'active' : ''} onClick={() => setPreviewTab('api')} style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: 5 }}>
                  <IconCode size={13} /> 接口
                </button>
                <button className={previewTab === 'annotate' ? 'active' : ''} onClick={() => setPreviewTab('annotate')} style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: 5 }}>
                  <IconEdit size={13} /> 批注
                </button>
              </div>
            </section>
          )}

          {/* ===== 06 项目与文件 (projects) ===== */}
          {view === 'projects' && (
            <section className="view">
              <div className="project-head">
                <div>
                  <h2>
                    {activeSession?.project || 'codex-remote'}{' '}
                    <span style={{ fontSize: 13, color: 'var(--text2)' }}>⌄</span>
                  </h2>
                  <p>
                    本机 Mac · {activeSession?.branch || 'main'} · {store.sessions.length} 个会话
                  </p>
                </div>
                <button className="round-btn circle" onClick={() => void store.syncCodexThreads()} title="同步会话">
                  <IconRefresh size={16} />
                </button>
              </div>

              <div className="scroll" style={{ paddingBottom: 110 }}>
                <div className="panel-card">
                  <div className="p-row" onClick={() => setView('preview')}>
                    <span className="p-ic"><IconGlobe size={16} /></span>
                    <div className="p-main">
                      <b>网页预览</b>
                      <span>本机服务与 HTML 页面批注</span>
                    </div>
                    <IconChevronRight size={16} style={{ color: 'var(--text3)' }} />
                  </div>
                  <div className="p-row" onClick={() => activeSession && setView('chat')}>
                    <span className="p-ic"><IconFileDiff size={16} /></span>
                    <div className="p-main">
                      <b>文件与变更</b>
                      <span>查看当前任务涉及的会话与附件</span>
                    </div>
                    <IconChevronRight size={16} style={{ color: 'var(--text3)' }} />
                  </div>
                  <div className="p-row" onClick={() => setView('mcp')}>
                    <span className="p-ic"><IconCode size={16} /></span>
                    <div className="p-main">
                      <b>接口与 MCP 记录</b>
                      <span>查看 MCP 服务、Skills 与宿主机模型</span>
                    </div>
                    <IconChevronRight size={16} style={{ color: 'var(--text3)' }} />
                  </div>
                </div>

                <div className="sec-label">最近的会话</div>
                <div className="panel-card">
                  {store.sessions.slice(0, 5).map((s) => (
                    <div key={s.id} className="p-row" onClick={() => openSession(s.id)}>
                      <span className={`agent-ic ${s.agent === 'claude' ? 'claude' : 'codex'}`}>
                        {s.agent === 'claude' ? <IconClaude size={16} /> : <IconCodex size={16} />}
                      </span>
                      <div className="p-main">
                        <b>{s.title}</b>
                        <span>
                          {s.project || 'codex'} · {formatRelative(s.updatedAt)}
                        </span>
                      </div>
                      {s.state === 'approval' ? (
                        <IconAlert size={16} style={{ color: '#B4661E' }} />
                      ) : (
                        <span className="status-tag ok"><IconCheck size={12} /></span>
                      )}
                    </div>
                  ))}
                </div>

                <div className="sec-label">所有项目</div>
                <div className="panel-card">
                  {projectsSummary.length === 0 ? (
                    <div className="p-row">
                      <span className="p-ic"><IconFolder size={16} /></span>
                      <div className="p-main">
                        <b>暂无项目</b>
                        <span>点击右上角同步本机 Codex 会话</span>
                      </div>
                    </div>
                  ) : (
                    projectsSummary.map((p) => (
                      <div key={p.name} className="p-row" onClick={() => setView('overview')}>
                        <span className="p-ic"><IconFolder size={16} /></span>
                        <div className="p-main">
                          <b>{p.name}</b>
                          <span>{p.count} 个会话</span>
                        </div>
                        <IconChevronRight size={16} style={{ color: 'var(--text3)' }} />
                      </div>
                    ))
                  )}
                </div>
              </div>
            </section>
          )}

          {/* ===== 07 设置与断线续写 (settings) ===== */}
          {view === 'settings' && (
            <section className="view">
              <div className="top-head">
                <div>
                  <div className="device-pill" style={{ fontSize: 18 }}>
                    设置与断线续写
                  </div>
                  <div style={{ fontSize: 12, color: 'var(--text2)', marginTop: 2 }}>
                    {store.hostStatus?.bindAddr || '127.0.0.1:7681'} · Tailscale + WSS
                  </div>
                </div>
                <button className="round-btn circle" onClick={() => setView('overview')} title="关闭">
                  <IconClose size={16} />
                </button>
              </div>

              <div className="scroll" style={{ paddingBottom: 100 }}>
                <div className="sec-label">断线续写</div>
                <div className="set-card">
                  <div className="set-row">
                    <div className="set-left">
                      <b>草稿按会话保存</b>
                      <span>重连后自动恢复输入框与分支状态</span>
                    </div>
                    <button
                      className={`switch ${store.conn.autoDraftSync ? 'on' : ''}`}
                      onClick={() => store.updateConnSettings({ autoDraftSync: !store.conn.autoDraftSync })}
                    />
                  </div>
                  <div className="set-row">
                    <div className="set-left">
                      <b>辨认同名任务</b>
                      <span>保留消息、附件与 seq 增量游标</span>
                    </div>
                    <button
                      className={`switch ${matchSameTask ? 'on' : ''}`}
                      onClick={() => setMatchSameTask((v) => !v)}
                    />
                  </div>
                </div>

                <div className="sec-label">连接与设备</div>
                <div className="set-card">
                  <div className="set-row" style={{ cursor: 'pointer' }} onClick={() => setShowConnForm((v) => !v)}>
                    <div className="set-left">
                      <b>宿主机 · 本机 Mac</b>
                      <span>
                        {store.wsState === 'connected'
                          ? `${store.conn.baseUrl.startsWith('https://') ? '远程安全通道' : store.conn.baseUrl.includes('127.0.0.1') ? 'USB 直连' : '局域网直连'} · ${store.conn.baseUrl.replace(/^https?:\/\//, '')}`
                          : store.hostStatus?.bindAddr || '未连接'}
                        {store.rttMs ? ` · 延迟 ${store.rttMs}ms` : ''}
                      </span>
                    </div>
                    <span className={`status-tag ${store.wsState === 'connected' ? 'ok' : 'warn'}`}>
                      {store.wsState === 'connected' ? '已连接' : '重连中'}
                    </span>
                  </div>

                  {showConnForm && (
                    <div style={{ padding: '8px 0 6px', borderTop: '1px solid var(--line)' }}>
                      <div style={{ fontSize: 11.5, color: 'var(--text2)' }}>宿主机地址（快捷切换或填 Tailscale IP）</div>
                      <div style={{ display: 'flex', gap: 6, marginTop: 6, flexWrap: 'wrap' }}>
                        <button
                          type="button"
                          className="btn-outline"
                          style={{ padding: '4px 10px', fontSize: 11.5 }}
                          onClick={() => store.updateConnSettings({ baseUrl: 'http://127.0.0.1:7681' })}
                        >
                          USB 直连 (127.0.0.1:7681)
                        </button>
                        <button
                          type="button"
                          className="btn-outline"
                          style={{ padding: '4px 10px', fontSize: 11.5 }}
                          onClick={() => store.updateConnSettings({ baseUrl: 'http://192.168.13.76:5173' })}
                        >
                          Wi-Fi (192.168.13.76:5173)
                        </button>
                      </div>
                      <input
                        className="field-input"
                        value={store.conn.baseUrl}
                        onChange={(e) => store.updateConnSettings({ baseUrl: e.target.value })}
                        placeholder="http://100.64.x.y:7681"
                      />
                      <div style={{ fontSize: 11.5, color: 'var(--text2)', marginTop: 10 }}>
                        设备令牌（AGENTD_DEVICE_TOKEN）
                      </div>
                      <input
                        className="field-input"
                        type="password"
                        value={store.conn.token}
                        onChange={(e) => store.updateConnSettings({ token: e.target.value })}
                        placeholder="填入宿主机 .env 令牌"
                      />
                    </div>
                  )}

                  <div className="set-row" style={{ cursor: 'pointer' }} onClick={() => setPairingModal({ mode: 'scan' })}>
                    <div className="set-left">
                      <b>绑定宿主机</b>
                      <span>
                        {store.conn.token
                          ? `已绑定 · ${store.conn.deviceLabel}`
                          : '扫码或输入 6 位配对码'}
                      </span>
                    </div>
                    <IconChevronRight size={16} style={{ color: 'var(--text3)' }} />
                  </div>

                  <div className="set-row" style={{ cursor: 'pointer' }} onClick={() => setView('mcp')}>
                    <div className="set-left">
                      <b>模型与 Codex Bridge</b>
                      <span>
                        已接入 {store.models.length} 个模型 · 默认 {store.defaultModel || 'codex'}
                      </span>
                    </div>
                    <IconChevronRight size={16} style={{ color: 'var(--text3)' }} />
                  </div>
                </div>

                <div className="sec-label">
                  已绑定设备（{store.devices.filter((d) => !d.revoked).length} 台在线可用）
                </div>
                <div className="set-card">
                  {store.devices.length === 0 ? (
                    <div className="set-row">
                      <div className="set-left">
                        <b>暂未绑定外部设备</b>
                        <span>点击上方「绑定新设备」用手机扫码配对</span>
                      </div>
                    </div>
                  ) : (
                    store.devices.map((dev) => (
                      <div key={dev.id} className="set-row">
                        <div className="set-left">
                          <b>
                            {dev.name} · {dev.platform}
                          </b>
                          <span style={{ fontFamily: 'var(--font-mono)' }}>
                            {dev.tokenPrefix} · 活跃 {formatRelative(dev.lastSeenAt)}
                          </span>
                        </div>
                        {dev.revoked ? (
                          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                            <span className="status-tag off">已吊销</span>
                            <button
                              className="btn-outline"
                              style={{ padding: '5px 10px', fontSize: 11.5, color: 'var(--text2)' }}
                              onClick={() => void store.deleteDevice(dev.id)}
                            >
                              删除
                            </button>
                          </div>
                        ) : (
                          <button
                            className="btn-outline"
                            style={{ padding: '5px 10px', fontSize: 11.5, color: 'var(--red)' }}
                            onClick={() => void store.revokeDevice(dev.id)}
                          >
                            吊销
                          </button>
                        )}
                      </div>
                    ))
                  )}
                </div>

                <div className="sec-label">安全与审计</div>
                <div className="set-card">
                  <div className="set-row">
                    <div className="set-left">
                      <b>高风险命令确认</b>
                      <span>
                        {(store.hostStatus?.strictMode ?? strictToggle)
                          ? '已同步宿主机（Codex on-request）：危险命令/写文件需审批'
                          : '已同步宿主机（Codex never）：自动放行'}
                      </span>
                    </div>
                    <button
                      className={`switch ${(store.hostStatus?.strictMode ?? strictToggle) ? 'on' : ''}`}
                      onClick={() => {
                        const next = !(store.hostStatus?.strictMode ?? strictToggle);
                        setStrictToggle(next);
                        void store.updateApprovalPolicy(next);
                      }}
                    />
                  </div>
                  <div className="set-row" style={{ cursor: 'pointer' }} onClick={() => setShowAuditDrawer((v) => !v)}>
                    <div className="set-left">
                      <b>安全审计日志</b>
                      <span>共 {store.auditEntries.length} 条不可篡改审批记录</span>
                    </div>
                    <span style={{ color: 'var(--text3)' }}>{showAuditDrawer ? '⌄' : '›'}</span>
                  </div>

                  {showAuditDrawer && store.auditEntries.length > 0 && (
                    <div style={{ borderTop: '1px solid var(--line)', paddingTop: 6 }}>
                      {store.auditEntries.slice(0, 6).map((a) => (
                        <div key={a.id} className="set-row" style={{ padding: '6px 0' }}>
                          <div className="set-left">
                            <b>
                              {a.action} · {a.actor}
                            </b>
                            <span>{a.target}</span>
                          </div>
                          <span className={`status-tag ${a.result === 'approved' ? 'ok' : 'off'}`}>{a.result}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            </section>
          )}
        </div>

        {/* Floating TabBar + Black FAB (Pixel-aligned SVG icons) */}
        {!hideTabBar && (
          <div className="tabbar-wrap">
            <div className="tabbar">
              <button
                className={`tab-item ${view === 'overview' ? 'active' : ''}`}
                onClick={() => setView('overview')}
              >
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
                </svg>
                <span>会话</span>
              </button>
              <button
                className={`tab-item ${view === 'projects' ? 'active' : ''}`}
                onClick={() => setView('projects')}
              >
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
                </svg>
                <span>项目</span>
              </button>
              <button className={`tab-item ${view === 'mcp' ? 'active' : ''}`} onClick={() => setView('mcp')}>
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
                  <rect x="4" y="4" width="16" height="16" rx="3" />
                  <rect x="9" y="9" width="6" height="6" rx="1" />
                </svg>
                <span>设备</span>
              </button>
              <button
                className={`tab-item ${view === 'settings' ? 'active' : ''}`}
                onClick={() => setView('settings')}
              >
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
                  <circle cx="12" cy="12" r="3" />
                  <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
                </svg>
                <span>设置</span>
              </button>
            </div>
            <button className="fab" onClick={() => openNewSessionModal()} title="新建会话">
              <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round">
                <line x1="12" y1="5" x2="12" y2="19" />
                <line x1="5" y1="12" x2="19" y2="12" />
              </svg>
            </button>
          </div>
        )}
        </div>

        {/* Pairing QR / Claim Modal */}
        {pairingModal && (
          <PairingModal
            initialMode={pairingModal.mode}
            initialCode={pairingModal.code}
            onClose={() => setPairingModal(null)}
            onStartPairing={store.startPairing}
            onClaimPairing={store.claimPairing}
            onToast={store.showToast}
          />
        )}

        {/* New Session Modal (with Native Mac Folder Picker + Cross-Device Directory Browser) */}
        {showNewModal && (
          <div className="modal-mask" onClick={() => setShowNewModal(false)}>
            <form
              className="modal-box"
              style={{ maxWidth: 480 }}
              onClick={(e) => e.stopPropagation()}
              onSubmit={handleCreateSession}
            >
              <div style={{ fontSize: 16, fontWeight: 700, marginBottom: 12 }}>新建 Codex 会话</div>
              <div style={{ marginBottom: 12 }}>
                <div style={{ fontSize: 12, color: 'var(--text2)' }}>任务标题</div>
                <input
                  className="field-input"
                  autoFocus
                  value={newTitle}
                  onChange={(e) => setNewTitle(e.target.value)}
                  placeholder="例如：修复登录鉴权问题"
                />
              </div>

              <div style={{ marginBottom: 12 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <span style={{ fontSize: 12, color: 'var(--text2)' }}>工作目录（Agent 操作的文件夹）</span>
                  <div style={{ display: 'flex', gap: 6 }}>
                    {typeof (window as unknown as { codexDesktop?: { pickDirectory?: unknown } }).codexDesktop?.pickDirectory === 'function' && (
                      <button
                        type="button"
                        className="btn-outline"
                        style={{ padding: '3px 10px', fontSize: 11.5 }}
                        onClick={() => void handlePickNativeFolder()}
                      >
                        选择文件夹…
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn-outline"
                      style={{ padding: '3px 10px', fontSize: 11.5 }}
                      onClick={() =>
                        showDirBrowser
                          ? setShowDirBrowser(false)
                          : void openDirBrowser(newCwd || activeSession?.cwd || undefined)
                      }
                    >
                      {showDirBrowser ? '收起目录' : '浏览 Mac 目录'}
                    </button>
                  </div>
                </div>
                <input
                  className="field-input"
                  value={newCwd}
                  onChange={(e) => selectFolderPath(e.target.value)}
                  placeholder="/Users/你的用户名/code/项目目录"
                />

                {recentWorkspaces.length > 0 && !showDirBrowser && (
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 8 }}>
                    {recentWorkspaces.map((w) => (
                      <button
                        key={w.cwd}
                        type="button"
                        className={`chip ${newCwd === w.cwd ? 'active' : ''}`}
                        style={{ padding: '4px 10px', fontSize: 11.5 }}
                        title={w.cwd}
                        onClick={() => selectFolderPath(w.cwd)}
                      >
                        {w.label}
                      </button>
                    ))}
                  </div>
                )}

                {showDirBrowser && (
                  <div
                    style={{
                      marginTop: 8,
                      border: '1px solid var(--line)',
                      borderRadius: 12,
                      background: '#fafafa',
                      overflow: 'hidden',
                    }}
                  >
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 8,
                        padding: '7px 10px',
                        borderBottom: '1px solid var(--line)',
                        fontSize: 11.5,
                      }}
                    >
                      <span
                        style={{
                          fontFamily: 'var(--font-mono)',
                          color: 'var(--text2)',
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                        }}
                        title={dirBrowserState?.current}
                      >
                        {dirBrowserState?.current || '加载中…'}
                      </span>
                      <div style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
                        {dirBrowserState?.parent && (
                          <button
                            type="button"
                            className="btn-outline"
                            style={{ padding: '2px 8px', fontSize: 11 }}
                            onClick={() => void openDirBrowser(dirBrowserState.parent)}
                          >
                            ↑ 上级
                          </button>
                        )}
                        {dirBrowserState?.current && (
                          <button
                            type="button"
                            className="btn-black"
                            style={{ padding: '2px 9px', fontSize: 11 }}
                            onClick={() => {
                              selectFolderPath(dirBrowserState.current);
                              setShowDirBrowser(false);
                            }}
                          >
                            选定此目录
                          </button>
                        )}
                      </div>
                    </div>
                    <div style={{ maxHeight: 180, overflowY: 'auto', padding: 6 }}>
                      {dirLoading ? (
                        <div style={{ padding: 14, textAlign: 'center', fontSize: 12, color: 'var(--text2)' }}>
                          正在读取宿主机目录…
                        </div>
                      ) : !dirBrowserState || dirBrowserState.dirs.length === 0 ? (
                        <div style={{ padding: 14, textAlign: 'center', fontSize: 12, color: 'var(--text2)' }}>
                          该目录下无子文件夹
                        </div>
                      ) : (
                        dirBrowserState.dirs.map((d) => (
                          <div
                            key={d.path}
                            style={{
                              display: 'flex',
                              alignItems: 'center',
                              justifyContent: 'space-between',
                              gap: 8,
                              padding: '6px 8px',
                              borderRadius: 8,
                              cursor: 'pointer',
                              fontSize: 12.5,
                            }}
                            onClick={() => void openDirBrowser(d.path)}
                          >
                            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                              {d.name}
                            </span>
                            <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                              {d.isGit && <span className="status-tag ok">git</span>}
                              <button
                                type="button"
                                className="btn-outline"
                                style={{ padding: '2px 7px', fontSize: 11 }}
                                onClick={(ev) => {
                                  ev.stopPropagation();
                                  selectFolderPath(d.path);
                                  setShowDirBrowser(false);
                                }}
                              >
                                选择
                              </button>
                            </div>
                          </div>
                        ))
                      )}
                    </div>
                  </div>
                )}
              </div>

              <div style={{ marginBottom: 16 }}>
                <div style={{ fontSize: 12, color: 'var(--text2)' }}>项目名称（自动取目录名，可改）</div>
                <input
                  className="field-input"
                  value={newProject}
                  onChange={(e) => setNewProject(e.target.value)}
                  placeholder="codex-remote"
                />
              </div>

              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                <button type="button" className="btn-text" onClick={() => setShowNewModal(false)}>
                  取消
                </button>
                <button type="submit" className="btn-black">
                  创建并进入
                </button>
              </div>
            </form>
          </div>
        )}
      </div>

      {store.toast && (
        <div className="toast" role="status" aria-live="polite">
          {store.toast}
        </div>
      )}
    </div>
  );
}
