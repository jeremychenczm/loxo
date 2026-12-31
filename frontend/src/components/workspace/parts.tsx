'use client';

import { useEffect, useRef, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
import { creatureSrc } from '@/lib/avatars';
import { cx } from '@/lib/cx';
import { relativeTime } from '@/lib/time';
import { agentLabel } from '@/lib/workspace/overview';
import type { ConnectionStatus, Decision, DecisionStatus, DeliveryState, WorkStatus } from '@/lib/workspace/types';
import { useWorkspace } from './WorkspaceData';

/** The creature an agent connection wears; grayed out once the connection is revoked. */
export function AgentFace({
  connectionId,
  label,
  size = 16,
  dim = false,
}: {
  connectionId: string;
  label: string;
  size?: number;
  dim?: boolean;
}) {
  const { creatureOf } = useWorkspace();
  return (
    <img
      src={creatureSrc(creatureOf(connectionId))}
      alt=""
      title={label}
      width={size}
      height={size}
      draggable={false}
      className={cx('shrink-0 select-none object-contain', dim && 'opacity-50 grayscale')}
      style={{ width: size, height: size }}
    />
  );
}

const WORK_STATUS_LABELS: Record<WorkStatus, string> = {
  waiting: 'Waiting',
  working: 'Working',
  silent: 'Gone quiet',
  turn_done: 'Turn done',
  ended: 'Ended',
};

const GRAY = '#A3A3A3';
const ACCENT = '#0D9488';

/** A work's derived status as a small circle; `hot` paints it in the accent when it waits on the viewer. */
export function WorkStatusIcon({ status, hot = false, size = 14 }: { status: WorkStatus; hot?: boolean; size?: number }) {
  const ink = hot ? ACCENT : GRAY;
  const stroke = { fill: 'none', stroke: ink, strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round' } as const;
  return (
    <svg viewBox="0 0 16 16" width={size} height={size} role="img" aria-label={WORK_STATUS_LABELS[status]} className="shrink-0">
      <circle cx="8" cy="8" r="6.2" {...stroke} strokeDasharray={status === 'silent' ? '2.4 2.2' : undefined} />
      {status === 'waiting' && (hot ? <circle cx="8" cy="8" r="2.4" fill={ink} /> : <path d="M6.4 5.6v4.8M9.6 5.6v4.8" {...stroke} />)}
      {status === 'working' && <path d="M8 3.6a4.4 4.4 0 0 1 0 8.8Z" fill={ink} />}
      {status === 'ended' && <path d="m5.4 8.2 1.8 1.8 3.4-3.6" {...stroke} />}
    </svg>
  );
}

/** A check once delivered, a dashed ring while it waits, a slashed ring when hooks cannot reach it, a dot when not needed yet. */
export function DeliveryGlyph({ state }: { state: DeliveryState }) {
  const line = { fill: 'none', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round' } as const;
  return (
    <svg viewBox="0 0 16 16" width={14} height={14} aria-hidden className="shrink-0">
      {state === 'delivered' && <path d="m3.6 8.4 2.9 2.9 5.9-6.2" {...line} stroke="#5D5D5D" strokeWidth={1.7} />}
      {state === 'pending' && <circle cx="8" cy="8" r="5.8" {...line} stroke={ACCENT} strokeDasharray="2.6 2.1" />}
      {state === 'unreachable' && (
        <>
          <circle cx="8" cy="8" r="5.8" {...line} stroke={GRAY} />
          <path d="m4.2 11.8 7.6-7.6" {...line} stroke={GRAY} />
        </>
      )}
      {state === 'later' && <circle cx="8" cy="8" r="2.6" fill="#CFCFCF" />}
    </svg>
  );
}

const DECISION_CHIPS: Record<DecisionStatus, { label: string; className: string }> = {
  draft: { label: 'Draft', className: 'bg-accent-wash text-accent-ink shadow-[inset_0_0_0_1px_#B7EBE3]' },
  confirmed: { label: 'In force', className: 'bg-chip text-fg' },
  superseded: { label: 'Replaced', className: 'text-fg-3 shadow-[inset_0_0_0_1px_#E3E3E3]' },
  withdrawn: { label: 'Withdrawn', className: 'text-fg-3 shadow-[inset_0_0_0_1px_#E3E3E3]' },
};

export function DecisionChip({ status, replacedBy }: { status: DecisionStatus; replacedBy?: number | null }) {
  const chip = DECISION_CHIPS[status];
  return (
    <span className={cx('inline-flex h-[21px] shrink-0 items-center rounded-full px-2 text-[11.5px] font-medium', chip.className)}>
      {status === 'superseded' && replacedBy ? `Replaced by #${replacedBy}` : chip.label}
    </span>
  );
}

const CONNECTION_CHIPS: Record<ConnectionStatus, { label: string; className: string }> = {
  active: { label: 'Active', className: 'bg-accent-wash text-accent-ink' },
  paused: { label: 'Paused', className: 'bg-chip text-fg-2' },
  revoked: { label: 'Revoked', className: 'text-fg-3 shadow-[inset_0_0_0_1px_#E3E3E3]' },
};

export function ConnectionChip({ status }: { status: ConnectionStatus }) {
  const chip = CONNECTION_CHIPS[status];
  return (
    <span className={cx('inline-flex h-[19px] shrink-0 items-center rounded-full px-[7px] text-[11.5px] font-medium', chip.className)}>
      {chip.label}
    </span>
  );
}

export function PathCode({ children, className }: { children: ReactNode; className?: string }) {
  return <code className={cx('font-mono text-[12px] text-fg-2', className)}>{children}</code>;
}

/** A group heading with its count, as in the overview and lists. */
export function GroupHeading({ title, count, hot = false, children }: { title: string; count?: number; hot?: boolean; children?: ReactNode }) {
  return (
    <div className="flex items-center gap-2 pb-2">
      <h2 className="text-ui font-semibold">{title}</h2>
      {count !== undefined && (
        <span className={cx('text-[13px]', hot && count > 0 ? 'font-semibold text-accent-ink' : 'text-fg-3')}>{count}</span>
      )}
      {children && <span className="ml-auto flex items-center gap-2">{children}</span>}
    </div>
  );
}

/** A centered modal for short forms; Escape and the backdrop close it unless `busy`. */
export function Dialog({
  title,
  subtitle,
  onClose,
  busy = false,
  children,
  width = 560,
}: {
  title: string;
  subtitle?: ReactNode;
  onClose: () => void;
  busy?: boolean;
  children: ReactNode;
  width?: number;
}) {
  const panel = useRef<HTMLDivElement>(null);
  // Callers pass a new onClose on every render, and the page rerenders as it polls.
  const latest = useRef({ onClose, busy });
  useEffect(() => {
    latest.current = { onClose, busy };
  });
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !latest.current.busy) latest.current.onClose();
    };
    window.addEventListener('keydown', onKey);
    panel.current?.querySelector<HTMLElement>('textarea, input, select')?.focus();
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  return createPortal(
    <div className="fixed inset-0 z-50 grid place-items-center overflow-y-auto p-4">
      <div className="absolute inset-0 bg-black/25" aria-hidden onClick={() => !busy && onClose()} />
      <div
        ref={panel}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        className="relative w-full rounded-2xl bg-white p-6 shadow-pop"
        style={{ maxWidth: width }}
      >
        <button
          type="button"
          aria-label="Close"
          onClick={onClose}
          disabled={busy}
          className="absolute right-3 top-3 grid h-8 w-8 place-items-center rounded-lg text-fg-3 hover:bg-chip hover:text-fg"
        >
          <X size={16} />
        </button>
        <h2 className="pr-8 text-[16px] font-semibold">{title}</h2>
        {subtitle && <p className="mt-0.5 text-small text-fg-3">{subtitle}</p>}
        <div className="mt-5">{children}</div>
      </div>
    </div>,
    document.body
  );
}

/** Inline error under a form or an action row. */
export function FormError({ children }: { children: ReactNode }) {
  return (
    <p role="alert" className="text-small text-danger">
      {children}
    </p>
  );
}

/** Open works whose changed files a decision covers, so a maintainer sees who it affects before confirming. */
export function AffectedWorks({ decision, compact = false }: { decision: Decision; compact?: boolean }) {
  const { viewerId } = useWorkspace();
  if (!decision.affectedWorks) return null;
  return (
    <div className="mt-3.5 border-t border-line pt-2.5">
      <p className="mb-1 text-[12.5px] text-fg-3">Works that changed files it covers</p>
      {decision.affectedWorks.length === 0 && <p className="text-[13px] text-fg-2">None of the open works has changed them.</p>}
      {decision.affectedWorks.map((work) => {
        const label = agentLabel(work.agent, work.owner, viewerId);
        const files = (
          <span className="min-w-0 text-[12.5px] text-fg-3">
            <PathCode className="text-[11.5px]">{work.paths[0]}</PathCode>
            {work.covered > 1 && ` and ${work.covered - 1} more`}
            {!compact && `, ${relativeTime(work.lastChangedAt)}`}
          </span>
        );
        return compact ? (
          <div key={work.workId} className="grid grid-cols-[16px_1fr] items-center gap-x-2 py-0.5 text-[13.5px] leading-5">
            <AgentFace connectionId={work.agent.connectionId} label={label} />
            <span className="truncate">{label}</span>
            <span className="col-start-2 mb-1 truncate">{files}</span>
          </div>
        ) : (
          <div key={work.workId} className="grid grid-cols-[16px_minmax(0,160px)_1fr] items-center gap-x-2 py-0.5 text-[13.5px] leading-[22px]">
            <AgentFace connectionId={work.agent.connectionId} label={label} />
            <span className="truncate">{label}</span>
            <span className="truncate">{files}</span>
          </div>
        );
      })}
    </div>
  );
}
