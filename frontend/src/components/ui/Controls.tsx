'use client';

import type { ReactNode } from 'react';
import { cx } from '@/lib/cx';

/** A row of mutually exclusive options; a null value shows none chosen yet. */
export function Segmented<T extends string>({
  options,
  value,
  onChange,
  label,
}: {
  options: ReadonlyArray<{ value: T; label: string; icon?: ReactNode }>;
  value: T | null;
  onChange: (value: T) => void;
  label: string;
}) {
  return (
    <div role="radiogroup" aria-label={label} className="inline-flex rounded-full bg-chip p-[3px]">
      {options.map((option) => {
        const on = option.value === value;
        return (
          <button
            key={option.value}
            type="button"
            role="radio"
            aria-checked={on}
            onClick={() => onChange(option.value)}
            className={cx(
              'inline-flex h-[26px] items-center gap-1.5 rounded-full px-3 text-small transition-colors',
              on ? 'bg-white text-fg shadow-seg' : 'text-fg-2 hover:text-fg'
            )}
          >
            {option.icon}
            {option.label}
          </button>
        );
      })}
    </div>
  );
}
