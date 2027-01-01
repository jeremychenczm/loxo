import { describe, expect, it } from 'vitest';
import {
  deriveWorkStatus,
  SILENT_AFTER_MS,
  type SessionSignal,
  type WorkSignals,
  type WorkStatus,
} from '../../src/modules/workspace/work-status';

const NOW = new Date('2026-12-22T12:00:00Z');
const ago = (ms: number) => new Date(NOW.getTime() - ms);
const MINUTE = 60_000;
const FRESH = ago(MINUTE);
const STALE = ago(SILENT_AFTER_MS + MINUTE);

const session = (turnState: SessionSignal['turnState'], lastEventAt = FRESH, endedAt: Date | null = null): SessionSignal => ({
  turnState,
  lastEventAt,
  endedAt,
});

const work = (signals: Partial<WorkSignals>): WorkSignals => ({
  endedAt: null,
  waitingFor: null,
  hasSessions: true,
  lastActivityAt: FRESH,
  sessions: [],
  ...signals,
});

const cases: Array<[string, WorkSignals, WorkStatus]> = [
  ['ended, whatever else it shows', work({ endedAt: FRESH, waitingFor: 'review', sessions: [session('working')] }), 'ended'],
  ['an agent wrote what it waits for', work({ waitingFor: 'Mike to merge #12', sessions: [session('idle')] }), 'waiting'],
  ['waiting for something even with an old turn', work({ waitingFor: 'review', sessions: [session('working', STALE)] }), 'waiting'],
  ['stopped at a permission prompt', work({ sessions: [session('waiting')] }), 'waiting'],
  ['a permission prompt long ago still waits', work({ sessions: [session('waiting', STALE)] }), 'waiting'],
  ['in a turn with a recent event', work({ sessions: [session('working')] }), 'working'],
  ['in a turn, half an hour quiet', work({ sessions: [session('working', STALE)] }), 'silent'],
  ['the last event ended the turn', work({ sessions: [session('idle')] }), 'turn_done'],
  ['a turn that ended long ago', work({ sessions: [session('idle', STALE)] }), 'turn_done'],
  ['its only session ended mid-turn', work({ sessions: [session('working', FRESH, FRESH)] }), 'turn_done'],
  ['a session ended at a permission prompt waits no more', work({ sessions: [session('waiting', FRESH, FRESH)] }), 'turn_done'],
  ['sessions moved away from it', work({ sessions: [] }), 'turn_done'],
  ['one window working, one done', work({ sessions: [session('idle'), session('working')] }), 'working'],
  ['one window waiting outranks one working', work({ sessions: [session('working'), session('waiting')] }), 'waiting'],
  ['one window working outranks one quiet', work({ sessions: [session('working', STALE), session('working')] }), 'working'],
  ['one window quiet outranks one done', work({ sessions: [session('idle'), session('working', STALE)] }), 'silent'],
  ['no hooks, written to recently', work({ hasSessions: false, lastActivityAt: FRESH }), 'working'],
  ['no hooks, quiet for half an hour', work({ hasSessions: false, lastActivityAt: STALE }), 'silent'],
  ['no hooks, but waiting for something', work({ hasSessions: false, lastActivityAt: STALE, waitingFor: 'review' }), 'waiting'],
  ['just inside half an hour', work({ sessions: [session('working', ago(SILENT_AFTER_MS - 1))] }), 'working'],
  ['exactly half an hour', work({ sessions: [session('working', ago(SILENT_AFTER_MS))] }), 'silent'],
  ['no hooks, exactly half an hour', work({ hasSessions: false, lastActivityAt: ago(SILENT_AFTER_MS) }), 'silent'],
];

describe('the status of a work', () => {
  it.each(cases)('%s', (_name, signals, expected) => {
    expect(deriveWorkStatus(signals, NOW)).toBe(expected);
  });

  it('is silent after half an hour', () => {
    expect(SILENT_AFTER_MS).toBe(30 * MINUTE);
  });
});
