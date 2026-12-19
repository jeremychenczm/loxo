import Link from 'next/link';
import type { ReactNode } from 'react';
import { cx } from '@/lib/cx';
import { CountBadge } from '@/components/ui/Chip';

const ROW = 'flex h-9 items-center gap-2.5 rounded-[10px] px-2.5 text-ui text-fg transition-colors';

/** One sidebar entry: leading icon or avatar, label, optional count. */
export function NavRow({
  href,
  icon,
  label,
  hint,
  count,
  hot = false,
  active = false,
  onClick,
}: {
  href?: string;
  icon?: ReactNode;
  label: ReactNode;
  /** Muted text after the label, e.g. a branch name. */
  hint?: ReactNode;
  count?: number;
  hot?: boolean;
  active?: boolean;
  onClick?: () => void;
}) {
  const body = (
    <>
      {icon && (
        <span aria-hidden className="flex w-[18px] shrink-0 justify-center text-fg-2">
          {icon}
        </span>
      )}
      <span className="min-w-0 flex-1 truncate">
        {label}
        {hint && <span className="ml-1.5 text-meta text-fg-3">{hint}</span>}
      </span>
      {count ? <CountBadge count={count} hot={hot} /> : null}
    </>
  );
  const className = cx(ROW, active ? 'bg-sel' : href || onClick ? 'hover:bg-sel/60' : '');
  if (href) {
    return (
      <Link href={href} className={className} aria-current={active ? 'page' : undefined} onClick={onClick}>
        {body}
      </Link>
    );
  }
  if (onClick) {
    return (
      <button type="button" className={cx(className, 'w-full text-left')} onClick={onClick}>
        {body}
      </button>
    );
  }
  return <div className={className}>{body}</div>;
}

export function SectionLabel({ children }: { children: ReactNode }) {
  return <p className="mt-2.5 flex h-[30px] items-center px-2.5 text-[12.5px] font-medium text-fg-3">{children}</p>;
}
