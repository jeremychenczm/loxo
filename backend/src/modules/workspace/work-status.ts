import type { SessionTurnState } from './schema';

/**
 * A work's status is derived from what its sessions last reported, never
 * written by anyone. Listed in the order the web groups them: what needs a
 * person first, finished last.
 */
export const WORK_STATUSES = ['waiting', 'working', 'silent', 'turn_done', 'ended'] as const;
export type WorkStatus = (typeof WORK_STATUSES)[number];

/** A turn with no event for this long is silent: the agent may have crashed or the computer slept. */
export const SILENT_AFTER_MS = 30 * 60_000;

export interface SessionSignal {
  turnState: SessionTurnState;
  lastEventAt: Date;
  endedAt: Date | null;
}

export interface WorkSignals {
  endedAt: Date | null;
  waitingFor: string | null;
  hasSessions: boolean;
  lastActivityAt: Date;
  /** The sessions now attached to the work, ended ones included. */
  sessions: SessionSignal[];
}

/**
 * Without any session report (a client without hooks), the agent's own writes
 * are the only signal: recent means working, otherwise silent. With sessions,
 * the most pressing open session decides; when none is open, the agent is
 * waiting for its owner's next prompt.
 */
export function deriveWorkStatus(work: WorkSignals, now: Date): WorkStatus {
  if (work.endedAt) return 'ended';
  if (work.waitingFor) return 'waiting';
  const recent = (at: Date) => now.getTime() - at.getTime() < SILENT_AFTER_MS;
  if (!work.hasSessions) return recent(work.lastActivityAt) ? 'working' : 'silent';

  const open = work.sessions.filter((session) => !session.endedAt);
  if (open.some((session) => session.turnState === 'waiting')) return 'waiting';
  const inTurn = open.filter((session) => session.turnState === 'working');
  if (inTurn.some((session) => recent(session.lastEventAt))) return 'working';
  if (inTurn.length > 0) return 'silent';
  return 'turn_done';
}
