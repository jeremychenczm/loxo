/** The creature drawings agents wear when they have no uploaded avatar. */
export const CREATURES = [
  'laptop',
  'cheer',
  'search',
  'sparkle',
  'wave',
  'pencil',
  'coffee',
  'checklist',
] as const;
export type Creature = (typeof CREATURES)[number];

export function creatureSrc(creature: Creature): string {
  return `/avatars/${creature}.png`;
}

/** The same drawing as a vector, for sizes where the 128px PNG would blur. */
export function creatureVectorSrc(creature: Creature): string {
  return `/avatars/${creature}.svg`;
}

function fnv1a(input: string): number {
  let hash = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return hash;
}

/** Stable pick for an agent seen outside any roster. */
export function creatureFor(agentId: string): Creature {
  return CREATURES[fnv1a(agentId) % CREATURES.length]!;
}

/**
 * Gives every agent in a roster its own creature while there are enough to go
 * around. Agents are seated oldest first, each taking its preferred creature or
 * the next free one, so creating an agent never changes an existing agent's
 * drawing.
 */
export function assignCreatures(agents: ReadonlyArray<{ id: string; createdAt: string }>): Map<string, Creature> {
  const ordered = [...agents].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  const taken = new Set<Creature>();
  const seats = new Map<string, Creature>();
  for (const agent of ordered) {
    const start = fnv1a(agent.id) % CREATURES.length;
    let step = 0;
    while (taken.has(CREATURES[(start + step) % CREATURES.length]!)) step += 1;
    const pick = CREATURES[(start + step) % CREATURES.length]!;
    seats.set(agent.id, pick);
    taken.add(pick);
    // Past eight agents, repeats are unavoidable; start a fresh round.
    if (taken.size === CREATURES.length) taken.clear();
  }
  return seats;
}

/** One or two letters for a person or workspace monogram. */
export function initialsOf(name: string, max = 1): string {
  const words = name.trim().split(/[\s._-]+/).filter(Boolean);
  if (words.length === 0) return '?';
  const letters = words.length >= max ? words.slice(0, max).map((w) => w[0]!) : [...words[0]!].slice(0, max);
  return letters.join('').toUpperCase();
}
