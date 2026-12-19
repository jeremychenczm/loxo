import { describe, expect, it } from 'vitest';
import { shortAge } from './time';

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
