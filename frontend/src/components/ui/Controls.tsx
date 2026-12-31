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

export function Switch({
  checked,
  onChange,
  label,
  disabled,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label: string;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={cx(
        'relative h-[18px] w-[30px] shrink-0 rounded-full transition-colors disabled:opacity-50',
        checked ? 'bg-accent' : 'bg-[#D4D4D4]'
      )}
    >
      <span
        className={cx(
          'absolute top-[2px] h-[14px] w-[14px] rounded-full bg-white transition-[left]',
          checked ? 'left-[14px]' : 'left-[2px]'
        )}
      />
    </button>
  );
}

export function Checkbox({
  checked,
  onChange,
  label,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label: string;
}) {
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={checked}
      aria-label={label}
      onClick={() => onChange(!checked)}
      className={cx(
        'grid h-4 w-4 shrink-0 place-items-center rounded-[5px] transition-colors',
        checked ? 'bg-accent text-white' : 'shadow-[inset_0_0_0_1.5px_#C4C4C4]'
      )}
    >
      {checked && (
        <svg viewBox="0 0 24 24" className="h-3 w-3" fill="none" stroke="currentColor" strokeWidth={3} aria-hidden>
          <path d="M20 6 9 17l-5-5" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      )}
    </button>
  );
}

/** One bordered card per option, each with a title and a line of explanation. */
export function RadioCards<T extends string>({
  name,
  legend,
  options,
  value,
  onChange,
}: {
  name: string;
  legend: string;
  options: ReadonlyArray<{ value: T; label: string; note: ReactNode }>;
  value: T;
  onChange: (value: T) => void;
}) {
  return (
    <fieldset>
      <legend className="mb-2 text-small font-medium">{legend}</legend>
      <div className="flex flex-col gap-2">
        {options.map((option) => {
          const on = option.value === value;
          return (
            <label
              key={option.value}
              className={cx(
                'flex cursor-pointer gap-3 rounded-[10px] border px-3.5 py-3 has-[:focus-visible]:outline has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-accent',
                on ? 'border-accent bg-accent-wash' : 'border-line-strong hover:bg-side'
              )}
            >
              <input
                type="radio"
                name={name}
                value={option.value}
                checked={on}
                onChange={() => onChange(option.value)}
                className="sr-only"
              />
              <span
                aria-hidden
                className={cx(
                  'mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full border',
                  on ? 'border-accent' : 'border-fg-3'
                )}
              >
                {on && <span className="h-2 w-2 rounded-full bg-accent" />}
              </span>
              <span className="min-w-0">
                <span className="block text-ui font-medium">{option.label}</span>
                <span className="mt-0.5 block text-small text-fg-2">{option.note}</span>
              </span>
            </label>
          );
        })}
      </div>
    </fieldset>
  );
}
