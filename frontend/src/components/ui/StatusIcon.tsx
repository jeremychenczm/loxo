import type { StatusGlyph } from '@/lib/board';

const GRAY = '#A3A3A3';
const ACCENT = '#0D9488';

const LABEL: Record<StatusGlyph, string> = {
  todo: 'Not started',
  plan: 'Planning',
  progress: 'In progress',
  review: 'In review',
  done: 'Done',
  blocked: 'Blocked',
  stopped: 'Stopped',
};

/**
 * Task state as a 16px circle. `hot` paints it in the accent, for work that is
 * waiting on the user.
 */
export function StatusIcon({ glyph, hot = false, size = 16 }: { glyph: StatusGlyph; hot?: boolean; size?: number }) {
  const ink = hot || glyph === 'review' ? ACCENT : GRAY;
  const ring = (dashed = false) => (
    <circle
      cx="8"
      cy="8"
      r="6.2"
      fill="none"
      stroke={ink}
      strokeWidth="1.6"
      strokeDasharray={dashed ? '2.4 2.2' : undefined}
    />
  );
  const stroke = { fill: 'none', stroke: ink, strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round' } as const;
  return (
    <svg viewBox="0 0 16 16" width={size} height={size} role="img" aria-label={LABEL[glyph]} className="shrink-0">
      {glyph === 'plan' ? ring(true) : ring()}
      {glyph === 'progress' && <path d="M8 3.6a4.4 4.4 0 0 1 0 8.8Z" fill={ink} />}
      {glyph === 'review' && <circle cx="8" cy="8" r="2.4" fill={ink} />}
      {glyph === 'done' && <path d="m5.4 8.2 1.8 1.8 3.4-3.6" {...stroke} />}
      {glyph === 'blocked' && <path d="M6.4 5.6v4.8M9.6 5.6v4.8" {...stroke} />}
      {glyph === 'stopped' && <path d="m5.6 10.4 4.8-4.8" {...stroke} />}
    </svg>
  );
}

/** Small filled dot: teal for live or waiting on the user, hollow for idle. */
export function Dot({ on = true, className }: { on?: boolean; className?: string }) {
  return (
    <span
      aria-hidden
      className={`inline-block h-[7px] w-[7px] shrink-0 rounded-full ${on ? 'bg-accent' : 'shadow-[inset_0_0_0_1.5px_#B5B5B5]'} ${className ?? ''}`}
    />
  );
}
