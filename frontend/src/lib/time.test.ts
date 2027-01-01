import { describe, expect, it } from 'vitest';
import { clockTime, relativeTime, shortAge, timeUntil } from './time';

describe('shortAge', () => {
  const now = Date.parse('2026-12-19T12:00:00Z');
  const ago = (ms: number) => new Date(now - ms).toISOString();

  it.each([
    [30_000, 'now'],
    [18 * 60_000, '18m'],
    [3 * 3_600_000 + 59 * 60_000, '3h'],
    [4 * 86_400_000, '4d'],
  ])('shows %d ms ago as %s', (ms, label) => {
    expect(shortAge(ago(ms), now)).toBe(label);
  });

  it('falls back to a date after a month', () => {
    expect(shortAge('2026-10-04T12:00:00Z', now)).toBe('Oct 4');
  });

  it('reads a timestamp slightly ahead of the local clock as now', () => {
    expect(shortAge(new Date(now + 5_000).toISOString(), now)).toBe('now');
  });
});

describe('clockTime', () => {
  const now = new Date(2026, 11, 19, 21, 30).getTime();

  it('shows only the time today', () => {
    expect(clockTime(new Date(2026, 11, 19, 19, 5).toISOString(), now)).toBe('7:05 PM');
  });

  it('adds the date on another day, and the year once it differs', () => {
    expect(clockTime(new Date(2026, 11, 11, 9, 0).toISOString(), now)).toBe('Dec 11, 9:00 AM');
    expect(clockTime(new Date(2025, 11, 11, 9, 0).toISOString(), now)).toBe('Dec 11, 2025, 9:00 AM');
  });
});

describe('relativeTime', () => {
  const now = Date.parse('2026-12-19T12:00:00Z');
  const ago = (ms: number) => new Date(now - ms).toISOString();

  it.each([
    [20_000, 'just now'],
    [4 * 60_000, '4 min ago'],
    [3_600_000, '1 hour ago'],
    [3 * 3_600_000, '3 hours ago'],
    [2 * 86_400_000, '2 days ago'],
  ])('%i ms ago reads %s', (ms, expected) => {
    expect(relativeTime(ago(ms), now)).toBe(expected);
  });
});

describe('timeUntil', () => {
  const now = Date.parse('2026-12-21T12:00:00Z');
  const ahead = (ms: number) => new Date(now + ms).toISOString();

  it.each([
    [20_000, 'in under a minute'],
    [12 * 60_000, 'in 12 min'],
    [60 * 60_000, 'in 1 hour'],
    [3 * 3_600_000, 'in 3 hours'],
    [86_400_000, 'in 1 day'],
    [7 * 86_400_000 - 5_000, 'in 7 days'],
    [30 * 86_400_000, 'in 30 days'],
  ])('describes %i ms ahead as %s', (ms, text) => {
    expect(timeUntil(ahead(ms), now)).toBe(text);
  });

  it('returns null once the moment has passed', () => {
    expect(timeUntil(ahead(0), now)).toBeNull();
    expect(timeUntil(ahead(-60_000), now)).toBeNull();
  });
});
