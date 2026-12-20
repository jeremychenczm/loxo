import { Check, Minus, X } from 'lucide-react';
import type { CheckItem } from '@/lib/check-items';
import { cx } from '@/lib/cx';

/** Backtick-quoted parts of a server message, such as a command name, set in mono. */
function withCode(text: string) {
  return text.split('`').map((part, i) =>
    i % 2 === 1 ? (
      <code key={i} className="font-mono text-[12.5px]">
        {part}
      </code>
    ) : (
      part
    )
  );
}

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
            <span className={cx('min-w-0 break-words', tone === 'bad' ? 'text-danger' : 'text-fg')}>{withCode(text)}</span>
          </li>
        );
      })}
    </ul>
  );
}
