import { Check, Minus, X } from 'lucide-react';
import type { CheckItem } from '@/lib/agent-checks';
import { cx } from '@/lib/cx';

/** Lines marked with a check, a cross or a dash; only `bad` lines are red. */
export function CheckList({ items, label }: { items: CheckItem[]; label?: string }) {
  return (
    <ul aria-label={label}>
      {items.map(({ tone, text }) => {
        const Icon = tone === 'ok' ? Check : tone === 'neutral' ? Minus : X;
        return (
          <li key={text} className="flex gap-2.5 py-1 text-[13.5px] leading-5">
            <Icon
              size={15}
              aria-hidden
              className={cx('mt-0.5 shrink-0', tone === 'ok' ? 'text-accent' : tone === 'bad' ? 'text-danger' : 'text-fg-3')}
            />
            <span className={cx('min-w-0', tone === 'bad' ? 'text-danger' : 'text-fg')}>{text}</span>
          </li>
        );
      })}
    </ul>
  );
}
