export interface TypewriterState {
  /** Which prompt is on screen. */
  index: number;
  /** How many of its characters are visible. */
  shown: number;
  deleting: boolean;
}

export interface TypewriterTiming {
  /** Per character while typing. */
  type: number;
  /** With the prompt complete, before erasing starts. */
  hold: number;
  /** Per character while erasing. */
  erase: number;
  /** Between one prompt's last erase and the next prompt's first character. */
  gap: number;
}

/**
 * One step of a type, hold, erase cycle over prompts of the given lengths.
 * Returns the next state and how long to wait before showing it.
 */
export function advanceTypewriter(
  state: TypewriterState,
  lengths: readonly number[],
  timing: TypewriterTiming
): { next: TypewriterState; delay: number } {
  const full = lengths[state.index] ?? 0;
  if (!state.deleting && state.shown < full) {
    return { next: { ...state, shown: state.shown + 1 }, delay: timing.type };
  }
  if (!state.deleting) {
    return { next: { ...state, deleting: true }, delay: timing.hold };
  }
  if (state.shown > 0) {
    return { next: { ...state, shown: state.shown - 1 }, delay: timing.erase };
  }
  return { next: { index: (state.index + 1) % lengths.length, shown: 0, deleting: false }, delay: timing.gap };
}
