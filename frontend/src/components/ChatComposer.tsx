import { ChangeEvent, ClipboardEvent, FormEvent, KeyboardEvent, useEffect, useRef, useState } from 'react';
import { AgentProfile, Attachment, CodexModel, MCPServerInfo, Session } from '../types/protocol';
import { IconChevronDown, IconClaude, IconCodex, IconPlus, IconShield } from './Icons';

export interface SlashCommand {
  cmd: string;
  label: string;
  desc: string;
  autoSend?: boolean;
}

export const SLASH_COMMANDS: SlashCommand[] = [
  { cmd: '/status', label: '状态', desc: '查看当前分支与任务状态', autoSend: true },
  { cmd: '/diff', label: 'Diff', desc: '汇总当前工作区变更', autoSend: true },
  { cmd: '/test', label: '单测', desc: '运行单元测试与检查', autoSend: true },
  { cmd: '/review', label: '审查', desc: '审查当前改动风险点', autoSend: true },
  { cmd: '/compact', label: '压缩', desc: '压缩上下文释放余量', autoSend: true },
  { cmd: '/fix ', label: '修复', desc: '输入问题让 Agent 修复' },
];

const EFFORT_LABELS: Record<string, string> = {
  none: '无',
  minimal: '极简',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '超高',
  max: '最大',
  ultra: '极致',
  persistent: '持续',
};

function effortLabel(effort?: string): string {
  if (!effort) return '默认';
  return EFFORT_LABELS[effort] ?? effort;
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

const PERMISSION_OPTIONS = [
  {
    id: 'read_only',
    label: '只读',
    fullLabel: '只读模式',
    desc: '仅分析代码，修改文件与执行命令需逐条审批',
  },
  {
    id: 'workspace_write',
    label: '默认权限',
    fullLabel: '默认权限（工作区可写）',
    desc: '允许在当前工作区读写，高风险命令弹审批',
  },
  {
    id: 'full_access',
    label: '完全访问',
    fullLabel: '完全访问（无沙箱）',
    desc: '自动放行命令与文件写入，请谨慎开启',
  },
] as const;

function permissionLabel(mode?: string): string {
  const found = PERMISSION_OPTIONS.find((p) => p.id === mode);
  return found ? found.label : '默认权限';
}

interface ChatComposerProps {
  session: Session;
  variant?: 'mobile' | 'desktop';
  runningActivity?: string;
  agents?: AgentProfile[];
  agentModelsById?: Record<string, { models: CodexModel[]; defaultModel: string; defaultReasoningEffort: string }>;
  models: CodexModel[];
  skills?: Array<{ name: string; displayName?: string; description?: string; enabled?: boolean }>;
  mcpServers?: MCPServerInfo[];
  defaultModel: string;
  defaultReasoningEffort: string;
  draftText: string;
  sending: boolean;
  onDraftChange: (val: string) => void;
  onSend: (content: string, attachments: Attachment[]) => Promise<void>;
  onUploadFile: (file: File) => Promise<Attachment>;
  onUpdateModel: (patch: { agent?: string; model?: string; reasoningEffort?: string; permissionMode?: string; state?: string }) => Promise<void>;
}

export function ChatComposer({
  session,
  variant = 'mobile',
  runningActivity,
  agents = [],
  agentModelsById = {},
  models,
  skills = [],
  mcpServers = [],
  defaultModel,
  defaultReasoningEffort,
  draftText,
  sending,
  onDraftChange,
  onSend,
  onUploadFile,
  onUpdateModel,
}: ChatComposerProps) {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [pendingAttachments, setPendingAttachments] = useState<Attachment[]>([]);
  const [uploading, setUploading] = useState(false);
  const [showModelPicker, setShowModelPicker] = useState(false);
  const [showPermissionPicker, setShowPermissionPicker] = useState(false);
  const [showSlashMenu, setShowSlashMenu] = useState(false);
  const [paletteTab, setPaletteTab] = useState<'cmd' | 'skill' | 'mcp'>('cmd');
  const [paletteFilter, setPaletteFilter] = useState('');
  const [paletteIndex, setPaletteIndex] = useState(0);
  const [dismissedTrigger, setDismissedTrigger] = useState(false);

  const currentPermission = session.permissionMode || 'workspace_write';

  // Detect live trigger tokens: /cmd, $skill, @mcp
  const skillTrigger = draftText.match(/(?:^|\s)\$([a-zA-Z0-9._-]*)$/);
  const mcpTrigger = draftText.match(/(?:^|\s)@([a-zA-Z0-9._-]*)$/);
  const slashTrigger = draftText.startsWith('/') && !draftText.includes(' ');

  const activePaletteTab: 'cmd' | 'skill' | 'mcp' = skillTrigger
    ? 'skill'
    : mcpTrigger
      ? 'mcp'
      : slashTrigger
        ? 'cmd'
        : paletteTab;

  const paletteQuery = (
    skillTrigger
      ? skillTrigger[1]
      : mcpTrigger
        ? mcpTrigger[1]
        : slashTrigger
          ? draftText.slice(1)
          : paletteFilter
  ).toLowerCase();

  const slashVisible = showSlashMenu || (!dismissedTrigger && (slashTrigger || !!skillTrigger || !!mcpTrigger));

  const filteredCommands = paletteQuery
    ? SLASH_COMMANDS.filter(
        (c) => c.cmd.toLowerCase().includes(paletteQuery) || c.desc.toLowerCase().includes(paletteQuery),
      )
    : SLASH_COMMANDS;

  const filteredSkills = skills
    .filter((sk) => sk.enabled !== false)
    .filter(
      (sk) =>
        !paletteQuery ||
        sk.name.toLowerCase().includes(paletteQuery) ||
        (sk.displayName ?? '').toLowerCase().includes(paletteQuery) ||
        (sk.description ?? '').toLowerCase().includes(paletteQuery),
    )
    .slice(0, 24);

  const filteredMcpServers = [...mcpServers]
    .sort((a, b) => (a.status === 'running' ? -1 : 1) - (b.status === 'running' ? -1 : 1))
    .filter((srv) => !paletteQuery || srv.name.toLowerCase().includes(paletteQuery));

  const currentPaletteCount =
    activePaletteTab === 'cmd'
      ? filteredCommands.length
      : activePaletteTab === 'skill'
        ? filteredSkills.length
        : filteredMcpServers.length;

  useEffect(() => {
    setDismissedTrigger(false);
    setPaletteIndex(0);
  }, [draftText, activePaletteTab, paletteFilter]);

  // Auto-grow desktop textarea between 44px and 200px
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(200, Math.max(44, el.scrollHeight))}px`;
  }, [draftText]);

  // Close popovers on click outside or Escape
  useEffect(() => {
    const anyOpen = slashVisible || showModelPicker || showPermissionPicker;
    if (!anyOpen) return;
    const onPointerDown = (ev: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(ev.target as Node)) {
        setShowSlashMenu(false);
        setShowModelPicker(false);
        setShowPermissionPicker(false);
        setDismissedTrigger(true);
      }
    };
    const onKeyDown = (ev: globalThis.KeyboardEvent) => {
      if (ev.key === 'Escape') {
        setShowSlashMenu(false);
        setShowModelPicker(false);
        setShowPermissionPicker(false);
        setDismissedTrigger(true);
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [slashVisible, showModelPicker, showPermissionPicker]);

  const isClaude = session.agent === 'claude';
  const isCodex = !session.agent || session.agent === 'codex';
  const enabledAgents = agents.filter((a) => a.enabled);
  const activeAgent = agents.find((a) => a.id === session.agent);
  const activeAgentName =
    activeAgent?.name || (isClaude ? 'Claude Code' : isCodex ? 'Codex' : session.agent);

  const agentModelPack = !isCodex && session.agent ? agentModelsById[session.agent] : undefined;
  const activeModels = isCodex ? models : (agentModelPack?.models ?? []);
  const activeDefaultModel = isCodex ? defaultModel : (agentModelPack?.defaultModel ?? '');
  const activeDefaultEffort = isCodex ? defaultReasoningEffort : (agentModelPack?.defaultReasoningEffort ?? 'high');
  const hasModelPicker = isCodex || activeModels.length > 0;

  const ctxPct = Math.round((session.contextRemaining ?? 1) * 100);
  const currentModelId =
    session.model ||
    activeDefaultModel ||
    activeModels.find((m) => m.isDefault)?.id ||
    activeModels[0]?.id ||
    (isCodex ? 'codex' : activeAgentName);
  const selectedModelObj = activeModels.find((m) => m.id === currentModelId || m.model === currentModelId);
  const currentModelDisplay = selectedModelObj?.displayName || currentModelId;
  const currentEffort =
    session.reasoningEffort ||
    selectedModelObj?.defaultReasoningEffort ||
    activeDefaultEffort ||
    'high';

  const supportedEfforts =
    selectedModelObj && selectedModelObj.supportedReasoningEfforts.length > 0
      ? selectedModelObj.supportedReasoningEfforts.map((e) => e.reasoningEffort)
      : isClaude
        ? ['low', 'medium', 'high', 'xhigh', 'max']
        : ['low', 'medium', 'high'];

  const handleFiles = async (files: FileList | File[]) => {
    const arr = Array.from(files);
    if (arr.length === 0) return;
    setUploading(true);
    try {
      for (const f of arr) {
        const att = await onUploadFile(f);
        setPendingAttachments((prev) => [...prev, att]);
      }
    } finally {
      setUploading(false);
    }
  };

  const handleFileChange = (e: ChangeEvent<HTMLInputElement>) => {
    if (e.target.files) {
      void handleFiles(e.target.files);
      e.target.value = '';
    }
  };

  const handlePaste = (e: ClipboardEvent<HTMLInputElement | HTMLTextAreaElement>) => {
    const items = e.clipboardData?.files;
    if (items && items.length > 0) {
      e.preventDefault();
      void handleFiles(items);
    }
  };

  const triggerSend = async () => {
    if ((!draftText.trim() && pendingAttachments.length === 0) || sending || uploading) return;
    const toSendAtts = [...pendingAttachments];
    setShowSlashMenu(false);
    await onSend(draftText.trim(), toSendAtts);
    setPendingAttachments([]);
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    await triggerSend();
  };

  const handleTextareaKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (slashVisible && currentPaletteCount > 0 && !e.nativeEvent.isComposing) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setPaletteIndex((i) => (i + 1) % currentPaletteCount);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setPaletteIndex((i) => (i - 1 + currentPaletteCount) % currentPaletteCount);
        return;
      }
      if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) {
        e.preventDefault();
        const idx = Math.min(paletteIndex, currentPaletteCount - 1);
        if (activePaletteTab === 'cmd' && filteredCommands[idx]) {
          void handlePickCommand(filteredCommands[idx]);
        } else if (activePaletteTab === 'skill' && filteredSkills[idx]) {
          handlePickSkill(filteredSkills[idx].name);
        } else if (activePaletteTab === 'mcp' && filteredMcpServers[idx]) {
          handlePickMcp(filteredMcpServers[idx].name);
        }
        return;
      }
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void triggerSend();
    }
  };

  const handlePickCommand = async (item: SlashCommand) => {
    setShowSlashMenu(false);
    setPaletteFilter('');
    if (item.autoSend) {
      await onSend(item.cmd, pendingAttachments);
      setPendingAttachments([]);
    } else {
      onDraftChange(item.cmd);
    }
  };

  const handlePickSkill = (skillName: string) => {
    setShowSlashMenu(false);
    setPaletteFilter('');
    if (skillTrigger) {
      const next = draftText.replace(/(^|\s)\$[a-zA-Z0-9._-]*$/, `$1$${skillName} `);
      onDraftChange(next);
    } else {
      const prefix = draftText && !draftText.endsWith(' ') ? `${draftText} ` : draftText;
      onDraftChange(`${prefix}$${skillName} `);
    }
  };

  const handlePickMcp = (serverName: string) => {
    setShowSlashMenu(false);
    setPaletteFilter('');
    const snippet = `使用 ${serverName} MCP 工具：`;
    if (mcpTrigger) {
      const next = draftText.replace(/(^|\s)@[a-zA-Z0-9._-]*$/, `$1${snippet}`);
      onDraftChange(next);
    } else {
      const prefix = draftText && !draftText.endsWith(' ') ? `${draftText} ` : draftText;
      onDraftChange(`${prefix}${snippet}`);
    }
  };

  return (
    <div ref={rootRef} style={{ position: 'relative' }}>
      {/* Unified Command / Skill ($) / MCP (@) Palette Popover */}
      {slashVisible && (
        <div className="popover-sheet">
          <div className="popover-head" style={{ gap: 8 }}>
            <div className="seg-pill" style={{ padding: 2 }}>
              <button
                type="button"
                className={activePaletteTab === 'cmd' ? 'active' : ''}
                onClick={() => setPaletteTab('cmd')}
              >
                指令 /
              </button>
              <button
                type="button"
                className={activePaletteTab === 'skill' ? 'active' : ''}
                onClick={() => setPaletteTab('skill')}
              >
                技能 $ ({skills.filter((s) => s.enabled !== false).length})
              </button>
              <button
                type="button"
                className={activePaletteTab === 'mcp' ? 'active' : ''}
                onClick={() => setPaletteTab('mcp')}
              >
                MCP @ ({mcpServers.length})
              </button>
            </div>
            <button
              type="button"
              className="btn-text"
              style={{ padding: '2px 6px', fontSize: 12 }}
              onClick={() => {
                setShowSlashMenu(false);
                setPaletteFilter('');
              }}
            >
              关闭
            </button>
          </div>

          {showSlashMenu && !skillTrigger && !mcpTrigger && !slashTrigger && (
            <div style={{ padding: '8px 12px 4px' }}>
              <input
                className="desk-search"
                autoFocus
                value={paletteFilter}
                onChange={(e) => setPaletteFilter(e.target.value)}
                placeholder={
                  activePaletteTab === 'skill'
                    ? '搜索宿主机技能名或描述…'
                    : activePaletteTab === 'mcp'
                      ? '搜索 MCP 服务器名称…'
                      : '过滤快捷指令…'
                }
              />
            </div>
          )}

          <div style={{ maxHeight: 260, overflowY: 'auto', paddingBottom: 4 }}>
            {activePaletteTab === 'cmd' &&
              (filteredCommands.length === 0 ? (
                <div style={{ padding: '14px 16px', fontSize: 12, color: 'var(--text2)' }}>无匹配指令</div>
              ) : (
                filteredCommands.map((item, idx) => (
                  <button
                    key={item.cmd}
                    type="button"
                    className={`popover-item ${idx === paletteIndex ? 'active' : ''}`}
                    onMouseEnter={() => setPaletteIndex(idx)}
                    onClick={() => void handlePickCommand(item)}
                  >
                    <span className="popover-cmd">{item.cmd}</span>
                    <span className="popover-desc">{item.desc}</span>
                  </button>
                ))
              ))}

            {activePaletteTab === 'skill' &&
              (filteredSkills.length === 0 ? (
                <div style={{ padding: '14px 16px', fontSize: 12, color: 'var(--text2)' }}>
                  未找到匹配技能（可输入 $ 过滤）
                </div>
              ) : (
                filteredSkills.map((sk, idx) => (
                  <button
                    key={sk.name}
                    type="button"
                    className={`popover-item ${idx === paletteIndex ? 'active' : ''}`}
                    onMouseEnter={() => setPaletteIndex(idx)}
                    onClick={() => handlePickSkill(sk.name)}
                  >
                    <span className="popover-cmd" style={{ flexShrink: 0 }}>
                      ${sk.name}
                    </span>
                    <span
                      className="popover-desc"
                      style={{
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                        textAlign: 'right',
                      }}
                    >
                      {sk.description || sk.displayName || sk.name}
                    </span>
                  </button>
                ))
              ))}

            {activePaletteTab === 'mcp' &&
              (filteredMcpServers.length === 0 ? (
                <div style={{ padding: '14px 16px', fontSize: 12, color: 'var(--text2)' }}>
                  暂无已配置的 MCP 服务器
                </div>
              ) : (
                filteredMcpServers.map((srv, idx) => (
                  <button
                    key={srv.name}
                    type="button"
                    className={`popover-item ${idx === paletteIndex ? 'active' : ''}`}
                    onMouseEnter={() => setPaletteIndex(idx)}
                    onClick={() => handlePickMcp(srv.name)}
                  >
                    <span className="popover-cmd">@{srv.name}</span>
                    <span className="popover-desc" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                      <span>{srv.toolsCount} 个工具</span>
                      <span className={`status-tag ${srv.status === 'running' ? 'ok' : 'off'}`}>
                        {srv.status === 'running' ? '运行中' : '异常'}
                      </span>
                    </span>
                  </button>
                ))
              ))}
          </div>
        </div>
      )}

      {/* Agent Permission Mode Popover */}
      {showPermissionPicker && (
        <div className="popover-sheet">
          <div className="popover-head">
            <span>Agent 权限模式</span>
            <button className="btn-text" style={{ padding: '2px 6px' }} onClick={() => setShowPermissionPicker(false)}>
              完成
            </button>
          </div>
          <div style={{ padding: '4px 10px 10px' }}>
            {PERMISSION_OPTIONS.map((opt) => {
              const isSelected = currentPermission === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  className={`model-opt ${isSelected ? 'active' : ''}`}
                  onClick={() => {
                    void onUpdateModel({ permissionMode: opt.id });
                    setShowPermissionPicker(false);
                  }}
                >
                  <div style={{ minWidth: 0 }}>
                    <b style={opt.id === 'full_access' ? { color: 'var(--red)' } : undefined}>{opt.fullLabel}</b>
                    <span>{opt.desc}</span>
                  </div>
                  {isSelected && <span className="status-tag ok">当前</span>}
                </button>
              );
            })}
          </div>
        </div>
      )}

      {/* Host Real Agent, Model & Reasoning Effort Popover */}
      {showModelPicker && (
        <div className="popover-sheet">
          <div className="popover-head">
            <span>
              {hasModelPicker
                ? `${activeAgentName} 模型（${activeModels.length}）`
                : `当前 Agent · ${activeAgentName}`}
            </span>
            <button className="btn-text" style={{ padding: '2px 6px' }} onClick={() => setShowModelPicker(false)}>
              完成
            </button>
          </div>
          <div style={{ padding: '4px 10px 10px', maxHeight: 360, overflowY: 'auto' }}>
            {enabledAgents.length > 0 && (
              <div
                style={{
                  paddingBottom: 10,
                  marginBottom: 8,
                  borderBottom: '1px solid var(--line)',
                }}
              >
                <div
                  style={{
                    fontSize: 11.5,
                    color: 'var(--text2)',
                    fontWeight: 600,
                    marginBottom: 6,
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                  }}
                >
                  <span>当前对话 Agent</span>
                  <span style={{ fontWeight: 400, color: 'var(--text3)' }}>切换保留全部聊天记录</span>
                </div>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                  {enabledAgents.map((ag) => {
                    const selected = (session.agent || 'codex') === ag.id;
                    return (
                      <button
                        key={ag.id}
                        type="button"
                        className={`chip ${selected ? 'active' : ''}`}
                        style={{
                          padding: '5px 10px',
                          fontSize: 12,
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: 5,
                        }}
                        onClick={() => {
                          if (!selected) {
                            void onUpdateModel({ agent: ag.id });
                          }
                          if (ag.driver === 'cli') {
                            setShowModelPicker(false);
                          }
                        }}
                      >
                        <span>{ag.name}</span>
                        {!ag.detected && (
                          <span style={{ fontSize: 10.5, opacity: 0.7 }}>未安装</span>
                        )}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            {!hasModelPicker ? (
              <div style={{ padding: '6px 4px', fontSize: 12, color: 'var(--text2)', lineHeight: 1.55 }}>
                当前会话由 <b style={{ color: 'var(--text)' }}>{activeAgentName}</b> 接管执行
                {activeAgent?.binary ? `（${activeAgent.binary}）` : ''}，已有对话上下文会在首轮自动承接，聊天记录完整保留。
              </div>
            ) : activeModels.length === 0 ? (
              <div style={{ padding: '12px 6px', fontSize: 12, color: 'var(--text2)' }}>
                正在从宿主机拉取 {activeAgentName} 模型列表…
              </div>
            ) : (
              activeModels.map((m) => {
                const isSelected = currentModelId === m.id || currentModelId === m.model;
                return (
                  <button
                    key={m.id}
                    type="button"
                    className={`model-opt ${isSelected ? 'active' : ''}`}
                    onClick={() => {
                      const nextEffort = m.supportedReasoningEfforts.some(
                        (e) => e.reasoningEffort === currentEffort,
                      )
                        ? currentEffort
                        : m.defaultReasoningEffort;
                      void onUpdateModel({ model: m.id, reasoningEffort: nextEffort });
                    }}
                  >
                    <div style={{ minWidth: 0 }}>
                      <b>{m.displayName}</b>
                      <span>{m.description || m.id}</span>
                    </div>
                    {isSelected ? (
                      <span className="status-tag ok">当前</span>
                    ) : m.id === activeDefaultModel || m.isDefault ? (
                      <span className="status-tag off">默认</span>
                    ) : null}
                  </button>
                );
              })
            )}

            {hasModelPicker && (
              <div
                style={{
                  marginTop: 10,
                  paddingTop: 10,
                  borderTop: '1px solid var(--line)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 8,
                  flexWrap: 'wrap',
                }}
              >
                <span style={{ fontSize: 12, color: 'var(--text2)', fontWeight: 600 }}>推理强度</span>
                <div className="seg-pill" style={{ overflowX: 'auto', maxWidth: '100%' }}>
                  {supportedEfforts.map((ef) => (
                    <button
                      key={ef}
                      type="button"
                      className={currentEffort === ef ? 'active' : ''}
                      onClick={() => void onUpdateModel({ reasoningEffort: ef })}
                    >
                      {effortLabel(ef)}
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {variant === 'desktop' ? (
        <form className="codex-composer-card" onSubmit={handleSubmit}>
          <input
            ref={fileInputRef}
            type="file"
            multiple
            accept="image/*,.txt,.md,.json,.ts,.tsx,.js,.go,.py,.rs,.yaml,.yml,.log,.pdf"
            style={{ display: 'none' }}
            onChange={handleFileChange}
          />

          {session.state === 'running' && (
            <div className="run-row" style={{ padding: '0 2px 8px' }}>
              <span className="run-left">
                <span className="spin-dot" />
                <span>{runningActivity || '正在执行任务…'}</span>
              </span>
              <button
                type="button"
                className="desk-ghost-btn"
                style={{ height: 24, padding: '0 8px', fontSize: 12 }}
                onClick={() => void onUpdateModel({ state: 'idle' })}
              >
                停止
              </button>
            </div>
          )}

          {pendingAttachments.length > 0 && (
            <div className="att-strip" style={{ marginBottom: 8 }}>
              {pendingAttachments.map((att) => (
                <div key={att.id} className="att-chip">
                  <span className="att-name">{att.name}</span>
                  <span className="att-size">{formatSize(att.size)}</span>
                  <button
                    type="button"
                    className="att-remove"
                    onClick={() => setPendingAttachments((prev) => prev.filter((x) => x.id !== att.id))}
                  >
                    ×
                  </button>
                </div>
              ))}
            </div>
          )}

          <textarea
            ref={textareaRef}
            className="codex-textarea"
            rows={1}
            value={draftText}
            onChange={(e) => onDraftChange(e.target.value)}
            onKeyDown={handleTextareaKeyDown}
            onPaste={handlePaste}
            placeholder={`向 ${activeAgentName} 提问或下达指令（/ 指令 · $ 技能 · @ MCP · ↑↓ 选择）`}
          />

          <div className="codex-composer-bar">
            <div style={{ display: 'flex', alignItems: 'center', gap: 4, minWidth: 0 }}>
              <button
                type="button"
                className="desk-icon-btn"
                disabled={uploading}
                onClick={() => fileInputRef.current?.click()}
                title="上传文件或图片"
                aria-label="上传文件或图片"
              >
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M12 5v14M5 12h14" />
                </svg>
              </button>
              <button
                type="button"
                className={`desk-icon-btn ${showSlashMenu ? 'active' : ''}`}
                onClick={() => {
                  setShowModelPicker(false);
                  setShowPermissionPicker(false);
                  setShowSlashMenu((v) => !v);
                }}
                title="快捷指令、技能与 MCP"
                aria-label="快捷指令、技能与 MCP"
              >
                <span style={{ fontFamily: 'var(--font-mono)', fontSize: 13, fontWeight: 600 }}>/</span>
              </button>
              <button
                type="button"
                className={`desk-ghost-btn ${showModelPicker ? 'active' : ''}`}
                style={{ maxWidth: 270, overflow: 'hidden', height: 28, padding: '0 8px' }}
                onClick={() => {
                  setShowSlashMenu(false);
                  setShowPermissionPicker(false);
                  setShowModelPicker((v) => !v);
                }}
              >
                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {hasModelPicker ? (isCodex ? currentModelDisplay : `${activeAgentName} · ${currentModelDisplay}`) : activeAgentName}
                </span>
                {hasModelPicker && (
                  <span style={{ color: 'var(--text3)', fontSize: 11.5 }}>{effortLabel(currentEffort)}</span>
                )}
                <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" style={{ opacity: 0.5, flex: 'none' }}>
                  <path d="m6 9 6 6 6-6" />
                </svg>
              </button>
              <button
                type="button"
                className={`desk-ghost-btn ${showPermissionPicker ? 'active' : ''}`}
                style={{
                  height: 28,
                  padding: '0 8px',
                  color: currentPermission === 'full_access' ? 'var(--red)' : undefined,
                }}
                onClick={() => {
                  setShowSlashMenu(false);
                  setShowModelPicker(false);
                  setShowPermissionPicker((v) => !v);
                }}
                title="切换 Agent 权限与沙箱模式"
              >
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" style={{ flex: 'none', opacity: 0.78 }}>
                  <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
                </svg>
                <span>{permissionLabel(currentPermission)}</span>
                <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" style={{ opacity: 0.5, flex: 'none' }}>
                  <path d="m6 9 6 6 6-6" />
                </svg>
              </button>
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: 10, flex: 'none' }}>
              <span
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 5,
                  fontSize: 11.5,
                  color: ctxPct <= 20 ? '#B4661E' : '#8a8a85',
                  fontFamily: 'var(--font-mono)',
                }}
                title={`上下文窗口剩余 ${ctxPct}%`}
              >
                <span className={`ring ${ctxPct > 20 ? 'green' : ''}`} style={{ width: 11, height: 11 }} />
                {ctxPct}%
              </span>

              {session.state === 'running' && !draftText.trim() && pendingAttachments.length === 0 ? (
                <button
                  type="button"
                  className="codex-send-circle"
                  title="停止当前任务"
                  onClick={() => void onUpdateModel({ state: 'idle' })}
                >
                  <svg width="11" height="11" viewBox="0 0 12 12" fill="currentColor">
                    <rect x="2" y="2" width="8" height="8" rx="1.5" />
                  </svg>
                </button>
              ) : (
                <button
                  type="submit"
                  className="codex-send-circle"
                  title="发送（Enter）"
                  disabled={(!draftText.trim() && pendingAttachments.length === 0) || sending || uploading}
                >
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.3" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M12 19V5M5 12l7-7 7 7" />
                  </svg>
                </button>
              )}
            </div>
          </div>
        </form>
      ) : (
        <>
          {/* Prototype .run-row (only visible while Codex is running) */}
          {session.state === 'running' && (
            <div className="run-row">
              <span className="run-left">
                <span className="spin-dot" />
                <span>{runningActivity || '正在运行任务…'}</span>
              </span>
              <button
                type="button"
                className="stop-btn"
                onClick={() => void onUpdateModel({ state: 'idle' })}
              >
                ■ 停止
              </button>
            </div>
          )}

          {/* Pending Attachments */}
          {pendingAttachments.length > 0 && (
            <div className="att-strip">
              {pendingAttachments.map((att) => (
                <div key={att.id} className="att-chip">
                  <span>{att.mimeType.startsWith('image/') ? '🖼' : '📄'}</span>
                  <span className="att-name">{att.name}</span>
                  <span className="att-size">{formatSize(att.size)}</span>
                  <button
                    type="button"
                    className="att-remove"
                    onClick={() => setPendingAttachments((prev) => prev.filter((x) => x.id !== att.id))}
                  >
                    ×
                  </button>
                </div>
              ))}
            </div>
          )}

          {/* Prototype .model-row */}
          <div className="model-row">
            <button
              type="button"
              className="model-left"
              onClick={() => {
                setShowSlashMenu(false);
                setShowPermissionPicker(false);
                setShowModelPicker((v) => !v);
              }}
            >
              <span
                className={`agent-ic ${isClaude ? 'claude' : 'codex'}`}
                style={{ width: 18, height: 18, borderRadius: 6 }}
              >
                {isClaude ? <IconClaude size={11} /> : <IconCodex size={11} />}
              </span>
              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>
                {hasModelPicker
                  ? `${isCodex ? currentModelDisplay : `${activeAgentName} · ${currentModelDisplay}`} · ${effortLabel(currentEffort)}`
                  : activeAgentName}
              </span>
              <IconChevronDown size={13} style={{ color: 'var(--text3)' }} />
            </button>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexShrink: 0 }}>
              <button
                type="button"
                className="model-right"
                style={{
                  color: currentPermission === 'full_access' ? 'var(--red)' : 'var(--text2)',
                  fontWeight: 550,
                }}
                onClick={() => {
                  setShowSlashMenu(false);
                  setShowModelPicker(false);
                  setShowPermissionPicker((v) => !v);
                }}
                title="切换 Agent 权限模式"
              >
                <IconShield size={12} />
                {permissionLabel(currentPermission)}
                <IconChevronDown size={12} style={{ opacity: 0.7 }} />
              </button>
              <span className="model-right" style={ctxPct <= 20 ? { color: '#B4661E' } : undefined}>
                <span className={`ring ${ctxPct > 20 ? 'green' : ''}`} />
                {ctxPct}%
              </span>
            </div>
          </div>

          {/* Prototype .input-pill */}
          <form className="input-pill" onSubmit={handleSubmit}>
            <input
              ref={fileInputRef}
              type="file"
              multiple
              accept="image/*,.txt,.md,.json,.ts,.tsx,.js,.go,.py,.rs,.yaml,.yml,.log,.pdf"
              style={{ display: 'none' }}
              onChange={handleFileChange}
            />
            <button
              type="button"
              style={{ padding: '4px', color: 'var(--text)', display: 'grid', placeItems: 'center' }}
              disabled={uploading}
              onClick={() => fileInputRef.current?.click()}
              title="上传文件或图片"
            >
              {uploading ? '…' : <IconPlus size={18} />}
            </button>
            <input
              value={draftText}
              onChange={(e) => onDraftChange(e.target.value)}
              onPaste={handlePaste}
              placeholder="补充要求或写下一条"
            />
            {draftText.trim() || pendingAttachments.length > 0 ? (
              <button
                className="btn-black"
                type="submit"
                style={{ padding: '6px 12px', fontSize: 12.5 }}
                disabled={sending || uploading}
              >
                {sending ? '…' : '发送'}
              </button>
            ) : (
              <button
                type="button"
                style={{ fontSize: 15, padding: '2px 4px' }}
                onClick={() => setShowSlashMenu((v) => !v)}
                title="快捷指令"
              >
                /
              </button>
            )}
          </form>
        </>
      )}
    </div>
  );
}
