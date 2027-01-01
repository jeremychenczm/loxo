import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { CREATURES, assignCreatures, creatureFor, creatureSrc, creatureVectorSrc, initialsOf } from './avatars';

const minute = (n: number) => new Date(Date.UTC(2026, 0, 1, 0, n)).toISOString();

/** Agents that all prefer the same creature, created one minute apart. */
function rivals(count: number) {
  const target = creatureFor('agent-0');
  const ids: string[] = [];
  for (let i = 0; ids.length < count; i += 1) if (creatureFor(`agent-${i}`) === target) ids.push(`agent-${i}`);
  return ids.map((id, n) => ({ id, createdAt: minute(n) }));
}

describe('creatureFor', () => {
  it('is stable for the same id', () => {
    expect(creatureFor('abc')).toBe(creatureFor('abc'));
  });

  it('spreads ids across every creature', () => {
    const seen = new Set(Array.from({ length: 200 }, (_, i) => creatureFor(`agent-${i}`)));
    expect(seen.size).toBe(CREATURES.length);
  });
});

describe('assignCreatures', () => {
  it('gives eight agents eight different creatures even when they all prefer one', () => {
    const seats = assignCreatures(rivals(8));
    expect(new Set(seats.values()).size).toBe(8);
  });

  it('seats the oldest agent on the creature it prefers', () => {
    const roster = rivals(3);
    expect(assignCreatures(roster).get(roster[0]!.id)).toBe(creatureFor(roster[0]!.id));
  });

  it('keeps existing agents on their creature when a newer rival joins', () => {
    const roster = rivals(4);
    const before = assignCreatures(roster.slice(0, 3));
    const after = assignCreatures(roster);
    for (const a of roster.slice(0, 3)) expect(after.get(a.id)).toBe(before.get(a.id));
  });

  it('does not depend on the order agents are listed in', () => {
    const roster = rivals(4);
    const forward = assignCreatures(roster);
    const backward = assignCreatures([...roster].reverse());
    for (const a of roster) expect(backward.get(a.id)).toBe(forward.get(a.id));
  });

  it('starts repeating only after every creature is in use', () => {
    const seats = [...assignCreatures(rivals(10)).values()];
    expect(new Set(seats.slice(0, 8)).size).toBe(8);
    expect(seats[8]).not.toBe(seats[9]);
  });
});

describe('creatureSrc', () => {
  it('serves one drawing per creature', () => {
    expect(creatureSrc('wave')).toBe('/avatars/wave.png');
  });
});

describe('creatureVectorSrc', () => {
  it('points at a vector file that ships for every creature', () => {
    for (const creature of CREATURES) {
      const src = creatureVectorSrc(creature);
      expect(src).toBe(`/avatars/${creature}.svg`);
      const svg = readFileSync(fileURLToPath(new URL(`../../public${src}`, import.meta.url)), 'utf8');
      expect(svg.startsWith('<svg')).toBe(true);
    }
  });
});

describe('initialsOf', () => {
  it('takes the first letter by default', () => {
    expect(initialsOf('jeremy')).toBe('J');
    expect(initialsOf('  maya chen ')).toBe('M');
  });

  it('takes one letter per word when asked for two', () => {
    expect(initialsOf('CS 5500 Final', 2)).toBe('C5');
    expect(initialsOf('maya_chen', 2)).toBe('MC');
    expect(initialsOf('jeremy', 2)).toBe('JE');
  });

  it('falls back to a question mark for an empty name', () => {
    expect(initialsOf('   ')).toBe('?');
  });
});
