import { cx } from '@/lib/cx';

/** Wordmark source size: the headset l with "oxo" beside its mic. */
const WORDMARK = { width: 228, height: 96 };

/** The Loxo mark (the headset l) or, with `wordmark`, the l followed by "oxo". `size` is the height in pixels. */
export function Logo({ size = 30, wordmark = false, className }: { size?: number; wordmark?: boolean; className?: string }) {
  const width = wordmark ? Math.round((size * WORDMARK.width) / WORDMARK.height) : size;
  return (
    <img
      src={wordmark ? '/brand/loxo-wordmark.png' : '/brand/loxo-mark.png'}
      alt="Loxo"
      width={width}
      height={size}
      className={cx('shrink-0', className)}
      draggable={false}
    />
  );
}
