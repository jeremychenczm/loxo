'use client';

import { createContext, useContext, useMemo, type ReactNode } from 'react';
import { avatarUrl } from '@/lib/agents';
import { assignCreatures, creatureFor, creatureSrc, initialsOf, type Creature } from '@/lib/avatars';
import { cx } from '@/lib/cx';

interface Roster {
  creatures: Map<string, Creature>;
  pictures: Map<string, string>;
}

const RosterContext = createContext<Roster | null>(null);

/** Seats the user's agents on distinct creatures, and knows which agents have an uploaded picture. */
export function AvatarRosterProvider({
  agents,
  children,
}: {
  agents: ReadonlyArray<{ id: string; createdAt: string; avatarFile?: string | null; updatedAt?: string }>;
  children: ReactNode;
}) {
  const roster = useMemo(() => {
    const pictures = new Map<string, string>();
    for (const agent of agents) {
      const url = avatarUrl({ id: agent.id, avatarFile: agent.avatarFile ?? null, updatedAt: agent.updatedAt });
      if (url) pictures.set(agent.id, url);
    }
    return { creatures: assignCreatures(agents), pictures };
  }, [agents]);
  return <RosterContext.Provider value={roster}>{children}</RosterContext.Provider>;
}

export function useCreature(agentId: string): Creature {
  return useContext(RosterContext)?.creatures.get(agentId) ?? creatureFor(agentId);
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
  /** An uploaded picture; replaces the creature. Defaults to the one the roster knows. */
  src?: string | null;
  offline?: boolean;
  className?: string;
}) {
  const creature = useCreature(agentId);
  const known = useContext(RosterContext)?.pictures.get(agentId) ?? null;
  const picture = src ?? known;
  return (
    <img
      src={picture ?? creatureSrc(creature, size)}
      alt={name}
      title={name}
      width={size}
      height={size}
      draggable={false}
      className={cx(
        'shrink-0 select-none',
        picture ? 'rounded-lg object-cover' : 'object-contain',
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
