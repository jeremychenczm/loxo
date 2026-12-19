import type { ComponentProps, ReactNode } from 'react';
import { cx } from '@/lib/cx';

/** Small gray label, e.g. the "Agent" tag beside a name. */
export function Tag({ className, children }: { className?: string; children: ReactNode }) {
  return (
    <span className={cx('inline-flex items-center rounded-md bg-chip px-1.5 text-caption text-fg-2', className)}>
      {children}
    </span>
  );
}

/** Inline code or a branch name. */
export function Code({ className, children }: { className?: string; children: ReactNode }) {
  return (
    <code className={cx('rounded-md bg-chip px-1.5 py-px font-mono text-[13px] text-fg', className)}>{children}</code>
  );
}

/** Outlined pill that opens a picker; `hint` is the muted prefix ("Repo", "Crew"). */
export function PillButton({
  icon,
  hint,
  className,
  children,
  type = 'button',
  ...rest
}: { icon?: ReactNode; hint?: ReactNode } & ComponentProps<'button'>) {
  return (
    <button
      type={type}
      className={cx(
        'inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full border border-[#E5E5E5] bg-white px-[11px] text-small text-fg transition-colors hover:bg-side',
        className
      )}
      {...rest}
    >
      {icon}
      {hint && <span className="text-fg-3">{hint}</span>}
      {children}
    </button>
  );
}

/** Count badge for nav rows; `hot` marks counts that need the user. */
export function CountBadge({ count, hot = false }: { count: number; hot?: boolean }) {
  return (
    <span
      className={cx(
        'inline-flex h-5 min-w-5 items-center justify-center rounded-full px-1.5 text-meta',
        hot ? 'bg-accent-soft font-semibold text-accent-ink' : 'text-fg-3'
      )}
    >
      {count}
    </span>
  );
}
