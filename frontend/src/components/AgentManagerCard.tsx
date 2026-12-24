import { FormEvent, useState } from 'react';
import { AgentProfile } from '../types/protocol';
import { IconClaude, IconCodex, IconCpu } from './Icons';

interface AgentManagerCardProps {
  agents: AgentProfile[];
  onScan: () => Promise<unknown>;
  onCreate: (input: { name: string; binary: string; args?: string[]; driver?: string; description?: string }) => Promise<unknown>;
  onToggle: (id: string, enabled: boolean) => Promise<unknown>;
  onDelete: (id: string) => Promise<unknown>;
}

export function AgentManagerCard({ agents, onScan, onCreate, onToggle, onDelete }: AgentManagerCardProps) {
  const [scanning, setScanning] = useState(false);
  const [showAdd, setShowAdd] = useState(false);
  const [name, setName] = useState('');
  const [binary, setBinary] = useState('');
  const [argsText, setArgsText] = useState('-p {prompt}');
  const [saving, setSaving] = useState(false);

  const handleScan = async () => {
    if (scanning) return;
    setScanning(true);
    try {
      await onScan();
    } finally {
      setScanning(false);
    }
  };

  const handleAdd = async (e: FormEvent) => {
    e.preventDefault();
    if (!name.trim() || !binary.trim() || saving) return;
    setSaving(true);
    try {
      const args = argsText
        .trim()
        .split(/\s+/)
        .filter(Boolean);
      await onCreate({
        name: name.trim(),
        binary: binary.trim(),
        args: args.length > 0 ? args : ['{prompt}'],
        driver: 'cli',
      });
      setName('');
      setBinary('');
      setArgsText('-p {prompt}');
      setShowAdd(false);
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      <div className="sec-label" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        <span>已接入 Agent（开启后可在对话内切换）</span>
        <div style={{ display: 'flex', gap: 10 }}>
          <button
            type="button"
            style={{ fontSize: 12.5, fontWeight: 600, color: 'var(--text)' }}
            disabled={scanning}
            onClick={() => void handleScan()}
          >
            {scanning ? '扫描中…' : '扫描本机'}
          </button>
          <button
            type="button"
            style={{ fontSize: 12.5, fontWeight: 600, color: 'var(--text)' }}
            onClick={() => setShowAdd((v) => !v)}
          >
            {showAdd ? '取消' : '+ 添加'}
          </button>
        </div>
      </div>

      <div className="mcp-card">
        {showAdd && (
          <form onSubmit={handleAdd} style={{ padding: '12px 0', borderBottom: '1px solid var(--line)' }}>
            <div style={{ display: 'grid', gap: 8 }}>
              <input
                className="field-input"
                style={{ marginTop: 0 }}
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="Agent 名称（例如：Gemini CLI / Qwen / 自定义脚本）"
                required
              />
              <input
                className="field-input"
                style={{ marginTop: 0 }}
                value={binary}
                onChange={(e) => setBinary(e.target.value)}
                placeholder="命令名或绝对路径（例如：gemini 或 /usr/local/bin/my-agent）"
                required
              />
              <input
                className="field-input"
                style={{ marginTop: 0 }}
                value={argsText}
                onChange={(e) => setArgsText(e.target.value)}
                placeholder="参数模板（用 {prompt} 代表输入，例如：-p {prompt}）"
              />
              <button type="submit" className="btn-black" style={{ width: '100%' }} disabled={saving || !name.trim() || !binary.trim()}>
                {saving ? '添加中…' : '保存并启用'}
              </button>
            </div>
          </form>
        )}

        {agents.length === 0 ? (
          <div className="mcp-row">
            <div className="mcp-main">
              <b>正在扫描本机 Agent…</b>
              <span>自动识别 Codex、Claude Code、Gemini、OpenCode 等 CLI</span>
            </div>
          </div>
        ) : (
          agents.map((ag) => {
            const isClaude = ag.driver === 'claude' || ag.id === 'claude';
            const isCodex = ag.driver === 'codex' || ag.id === 'codex';
            return (
              <div key={ag.id} className="mcp-row">
                <span
                  className={`agent-ic ${isClaude ? 'claude' : isCodex ? 'codex' : ''}`}
                  style={{
                    width: 28,
                    height: 28,
                    borderRadius: 9,
                    ...(!isClaude && !isCodex ? { background: 'var(--soft)', color: 'var(--text)' } : {}),
                  }}
                >
                  {isClaude ? <IconClaude size={14} /> : isCodex ? <IconCodex size={14} /> : <IconCpu size={14} />}
                </span>
                <div className="mcp-main">
                  <b>
                    {ag.name}{' '}
                    <span
                      className={`status-tag ${ag.detected ? 'ok' : 'off'}`}
                      style={{ marginLeft: 4, fontSize: 10.5, verticalAlign: 'middle' }}
                    >
                      {ag.detected ? '已安装' : '未安装'}
                    </span>
                  </b>
                  <span style={{ fontFamily: 'var(--font-mono)', fontSize: 11.5 }}>
                    {ag.binary}
                  </span>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
                  {!ag.builtIn && (
                    <button
                      type="button"
                      className="btn-outline"
                      style={{ padding: '4px 9px', fontSize: 11, color: 'var(--red)' }}
                      onClick={() => void onDelete(ag.id)}
                    >
                      删除
                    </button>
                  )}
                  <button
                    type="button"
                    className={`switch ${ag.enabled ? 'on' : ''}`}
                    title={ag.enabled ? '关闭此 Agent' : '开启此 Agent'}
                    onClick={() => void onToggle(ag.id, !ag.enabled)}
                  />
                </div>
              </div>
            );
          })
        )}
      </div>
    </>
  );
}
