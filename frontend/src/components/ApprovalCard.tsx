import { useState } from 'react';
import { Approval, Session } from '../types/protocol';

interface ApprovalCardProps {
  approval: Approval;
  session?: Session;
  variant: 'overview' | 'inline';
  onDecide: (approvalId: string, decision: 'approved' | 'rejected') => Promise<void>;
  onOpenSession?: (sessionId: string) => void;
}

function ShieldIcon() {
  return (
    <svg
      width="15"
      height="15"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinecap="round"
      strokeLinejoin="round"
      style={{ flex: 'none' }}
    >
      <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
      <path d="M12 8v4" />
      <path d="M12 16h.01" />
    </svg>
  );
}

function ChevronRightIcon() {
  return (
    <svg
      width="13"
      height="13"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      style={{ flex: 'none', opacity: 0.45 }}
    >
      <path d="m9 18 6-6-6-6" />
    </svg>
  );
}

export function ApprovalCard({ approval, session, variant, onDecide, onOpenSession }: ApprovalCardProps) {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);

  const isHigh = approval.risk === 'high';
  const isPending = approval.state === 'pending';
  const targetLabel = approval.command || approval.targetPath || approval.reason || '待确认操作';

  const handleAllow = async () => {
    if (isHigh && !confirming) {
      setConfirming(true);
      return;
    }
    setBusy(true);
    try {
      await onDecide(approval.id, 'approved');
      setConfirming(false);
    } finally {
      setBusy(false);
    }
  };

  const handleReject = async () => {
    setBusy(true);
    try {
      await onDecide(approval.id, 'rejected');
      setConfirming(false);
    } finally {
      setBusy(false);
    }
  };

  if (variant === 'inline') {
    return (
      <div className="inline-approval">
        <div className="ia-info">
          <span
            style={{
              width: 28,
              height: 28,
              borderRadius: 8,
              background: 'rgba(217, 119, 6, 0.1)',
              color: '#b45309',
              display: 'grid',
              placeItems: 'center',
              flex: 'none',
            }}
          >
            <ShieldIcon />
          </span>
          <div style={{ minWidth: 0 }}>
            <div className="ia-title">
              {isPending ? '需要你的确认' : approval.state === 'approved' ? '已允许一次' : '已拒绝'}
            </div>
            <div className="ia-sub" style={{ fontFamily: 'var(--font-mono)' }}>
              {targetLabel}
            </div>
          </div>
        </div>
        {isPending ? (
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
            <button className="btn-text" style={{ padding: '6px 10px', fontSize: 12.5 }} disabled={busy} onClick={() => void handleReject()}>
              拒绝
            </button>
            <button
              className={`btn-black ${confirming ? 'confirming' : ''}`}
              style={{ padding: '6px 13px', fontSize: 12.5 }}
              disabled={busy}
              onClick={() => void handleAllow()}
            >
              {confirming ? '确认执行' : '允许一次'}
            </button>
          </div>
        ) : (
          <span className={`status-tag ${approval.state === 'approved' ? 'ok' : 'off'}`}>
            {approval.state === 'approved' ? '已批准' : '已拒绝'}
          </span>
        )}
      </div>
    );
  }

  return (
    <div className="focus-card">
      <div className="focus-top">
        <span className="shield-warn" style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
          <ShieldIcon />
          <span>需要确认</span>
        </span>
        <span style={{ fontSize: 11.5, color: 'var(--text3)' }}>{session?.project || 'codex'}</span>
      </div>
      <div className="focus-title-row" onClick={() => onOpenSession?.(approval.sessionId)}>
        <b style={{ fontSize: 13.5, fontWeight: 600 }}>{session?.title || approval.reason || '高危命令审批'}</b>
        <ChevronRightIcon />
      </div>
      <div
        style={{
          fontFamily: 'var(--font-mono)',
          fontSize: 11.5,
          color: '#374151',
          background: '#f5f5f7',
          borderRadius: 8,
          padding: '6px 9px',
          marginBottom: 10,
          overflow: 'hidden',
          textOverflow: 'ellipsis',
          whiteSpace: 'nowrap',
        }}
        title={targetLabel}
        onClick={() => onOpenSession?.(approval.sessionId)}
      >
        {targetLabel}
      </div>
      <div className="focus-bottom" style={{ justifyContent: 'flex-end', gap: 6 }}>
        {isPending ? (
          <>
            <button className="btn-outline" style={{ padding: '5px 11px', fontSize: 12 }} disabled={busy} onClick={() => void handleReject()}>
              拒绝
            </button>
            <button
              className={`btn-black ${confirming ? 'confirming' : ''}`}
              style={{ padding: '5px 12px', fontSize: 12 }}
              disabled={busy}
              onClick={() => void handleAllow()}
            >
              {confirming ? '确认执行' : '允许一次'}
            </button>
          </>
        ) : (
          <span className={`status-tag ${approval.state === 'approved' ? 'ok' : 'off'}`}>
            {approval.state === 'approved' ? '已批准' : '已拒绝'}
          </span>
        )}
      </div>
    </div>
  );
}
