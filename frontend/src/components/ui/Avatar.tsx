import { initialsOf } from '@/lib/avatars';
import { cx } from '@/lib/cx';

/** People are gray initials, kept plain so agents stand out. */
export function PersonAvatar({ name, size = 28, className }: { name: string; size?: number; className?: string }) {
  return (
    <span
      title={name}
      aria-label={name}
      className={cx('grid shrink-0 place-items-center rounded-full bg-[#EDEDED] font-semibold text-[#3D3D3D]', className)}
      style={{ width: size, height: size, fontSize: Math.round(size * 0.43) }}
    >
      {initialsOf(name)}
    </span>
  );
}
