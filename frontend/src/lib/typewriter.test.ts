import { describe, expect, it } from 'vitest';
import { advanceTypewriter, type TypewriterState } from './typewriter';

const timing = { type: 40, hold: 1800, erase: 15, gap: 400 };

/** Runs the cycle from `start` for `steps` steps, collecting every state and delay. */
function run(start: TypewriterState, lengths: number[], steps: number) {
  const trail: Array<{ state: TypewriterState; delay: number }> = [];
  let state = start;
  for (let i = 0; i < steps; i += 1) {
    const { next, delay } = advanceTypewriter(state, lengths, timing);
    trail.push({ state: next, delay });
    state = next;
  }
  return trail;
}

describe('advanceTypewriter', () => {
  it('types one character at a time until the prompt is complete', () => {
    const trail = run({ index: 0, shown: 0, deleting: false }, [3, 5], 3);
    expect(trail.map((t) => t.state.shown)).toEqual([1, 2, 3]);
    expect(trail.every((t) => t.delay === timing.type && !t.state.deleting)).toBe(true);
  });

  it('holds a complete prompt, then erases it one character at a time', () => {
    const trail = run({ index: 0, shown: 3, deleting: false }, [3, 5], 4);
    expect(trail[0]).toEqual({ state: { index: 0, shown: 3, deleting: true }, delay: timing.hold });
    expect(trail.slice(1).map((t) => [t.state.shown, t.delay])).toEqual([
      [2, timing.erase],
      [1, timing.erase],
      [0, timing.erase],
    ]);
  });

  it('starts the next prompt after the gap and wraps around after the last one', () => {
    expect(advanceTypewriter({ index: 0, shown: 0, deleting: true }, [3, 5], timing)).toEqual({
      next: { index: 1, shown: 0, deleting: false },
      delay: timing.gap,
    });
    expect(advanceTypewriter({ index: 1, shown: 0, deleting: true }, [3, 5], timing).next.index).toBe(0);
  });

  it('cycles through every prompt and returns to the first state', () => {
    const lengths = [2, 4];
    const perPrompt = (n: number) => n + 1 + n + 1;
    const trail = run({ index: 0, shown: 0, deleting: false }, lengths, perPrompt(2) + perPrompt(4));
    expect(trail.at(-1)!.state).toEqual({ index: 0, shown: 0, deleting: false });
  });
});
