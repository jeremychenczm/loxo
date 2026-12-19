'use client';

import { createContext, useContext, useMemo, type ReactNode } from 'react';
import { assignCreatures, creatureFor, creatureSrc, initialsOf, type Creature } from '@/lib/avatars';
import { cx } from '@/lib/cx';

const RosterContext = createContext<Map<string, Creature> | null>(null);

/** Seats the user's agents on distinct creatures for everything rendered inside. */
export function AvatarRosterProvider({
  agents,
  children,
}: {
  agents: ReadonlyArray<{ id: string; createdAt: string }>;
  children: ReactNode;
}) {
  const seats = useMemo(() => assignCreatures(agents), [agents]);
  return <RosterContext.Provider value={seats}>{children}</RosterContext.Provider>;
}

export function useCreature(agentId: string): Creature {
  return useContext(RosterContext)?.get(agentId) ?? creatureFor(agentId);
}

export function AgentAvatar({
  agentId,
  name,
  size = 28,
  src,
  offline = false,
  className,
}: {
  agentId: string;
  name: string;
  size?: number;
  /** An uploaded picture; replaces the creature when present. */
  src?: string | null;
  offline?: boolean;
  className?: string;
}) {
  const creature = useCreature(agentId);
  return (
    <img
      src={src ?? creatureSrc(creature, size)}
      alt={name}
      title={name}
      width={size}
      height={size}
      draggable={false}
      className={cx(
        'shrink-0 select-none',
        src ? 'rounded-lg object-cover' : 'object-contain',
        offline && 'opacity-55 grayscale',
        className
      )}
      style={{ width: size, height: size }}
    />
  );
}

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

/** Workspace monogram at the top of the rail. */
export function TeamBadge({ name, size = 36, className }: { name: string; size?: number; className?: string }) {
  return (
    <span
      title={name}
      aria-label={name}
      className={cx('grid shrink-0 place-items-center rounded-[10px] bg-[#E6E6E6] font-semibold text-fg', className)}
      style={{ width: size, height: size, fontSize: Math.round(size * 0.42) }}
    >
      {initialsOf(name)}
    </span>
  );
}
