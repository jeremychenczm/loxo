import type { ComponentProps, ReactNode } from 'react';
import { cx } from '@/lib/cx';

const FIELD =
  'w-full rounded-[10px] border border-line-strong bg-white text-ui text-fg placeholder:text-fg-3 transition-[border-color,box-shadow] focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent-soft disabled:bg-side disabled:text-fg-3';

export function Input({ className, ...rest }: ComponentProps<'input'>) {
  return <input className={cx(FIELD, 'h-9 px-3', className)} {...rest} />;
}

export function Textarea({ className, ...rest }: ComponentProps<'textarea'>) {
  return <textarea className={cx(FIELD, 'px-3 py-2 leading-6', className)} {...rest} />;
}

export function Select({ className, children, ...rest }: ComponentProps<'select'>) {
  return (
    <select className={cx(FIELD, 'h-9 cursor-pointer pl-3 pr-8', className)} {...rest}>
      {children}
    </select>
  );
}

/** Label, control and an optional hint or error underneath. */
export function Field({
  label,
  hint,
  error,
  children,
  className,
}: {
  label: ReactNode;
  hint?: ReactNode;
  error?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <label className={cx('flex flex-col gap-1.5', className)}>
      <span className="text-small font-medium text-fg">{label}</span>
      {children}
      {error ? (
        <span className="text-meta text-danger">{error}</span>
      ) : hint ? (
        <span className="text-meta text-fg-3">{hint}</span>
      ) : null}
    </label>
  );
}
