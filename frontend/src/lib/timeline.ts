import type { HumanRequest } from './human-requests';
import type { Run } from './runs';
import type { Approval, Task, Turn } from './tasks';
import type { WorkshopPhase, WorkshopView } from './workshop';

/** One thing that already happened on a task, in the order it is shown. */
export type TimelineEntry =
  | { kind: 'brief'; key: string; at: string }
  | { kind: 'plan'; key: string; at: string }
  | { kind: 'phase'; key: string; at: string; phase: WorkshopPhase; cycle: number }
  | { kind: 'turn'; key: string; at: string; turn: Turn }
  | { kind: 'run'; key: string; at: string; run: Run }
  | { kind: 'decision'; key: string; at: string; request: HumanRequest }
  | { kind: 'verdict'; key: string; at: string; approval: Approval };

export interface Timeline {
  past: TimelineEntry[];
  /** Agent runs still queued or running, oldest first; shown after the past. */
  live: Run[];
  /** Requests waiting on the user, oldest first; shown last, above the composer. */
  open: HumanRequest[];
}

/** Entries at the same instant: the plan or a decision before the move it causes, a move before what follows it. */
const RANK: Record<TimelineEntry['kind'], number> = {
  brief: 0,
  plan: 1,
  decision: 2,
  phase: 3,
  turn: 4,
  run: 5,
  verdict: 6,
};

const LIVE_RUN: ReadonlySet<Run['status']> = new Set(['queued', 'running']);

/** A legacy verdict also posts a stamped copy of itself as a person's turn. */
const VERDICT_STAMP = /^\[(APPROVED|CHANGES REQUESTED)\] /;

function resolvedAt(request: HumanRequest): string {
  if (request.status === 'answered') return request.answeredAt ?? request.createdAt;
  if (request.status === 'expired') return request.expiresAt ?? request.createdAt;
  return request.createdAt;
}

export function buildTimeline(input: {
  task: Pick<Task, 'brief' | 'createdAt' | 'playbook'>;
  turns: readonly Turn[];
  runs: readonly Run[];
  requests: readonly HumanRequest[];
  approvals: readonly Approval[];
  workshop: Pick<WorkshopView, 'transitions' | 'plan'> | null;
}): Timeline {
  const past: TimelineEntry[] = [];
  if (input.task.brief.trim()) past.push({ kind: 'brief', key: 'brief', at: input.task.createdAt });
  const legacy = input.task.playbook === 'legacy';
  for (const turn of input.turns) {
    if (legacy && turn.kind === 'human' && VERDICT_STAMP.test(turn.content)) continue;
    past.push({ kind: 'turn', key: `turn:${turn.id}`, at: turn.createdAt, turn });
  }

  const live: Run[] = [];
  for (const run of input.runs) {
    if (run.actor === 'platform') continue;
    if (LIVE_RUN.has(run.status)) live.push(run);
    // A run sits where it started, ahead of what it said and did, like a collapsed stretch of work.
    else past.push({ kind: 'run', key: `run:${run.id}`, at: run.startedAt ?? run.createdAt, run });
  }

  const open: HumanRequest[] = [];
  for (const request of input.requests) {
    if (request.status === 'open') open.push(request);
    else past.push({ kind: 'decision', key: `request:${request.id}`, at: resolvedAt(request), request });
  }

  // A workshop also records the answer to its approval request as an approval; the decision entry already shows it.
  for (const approval of legacy ? input.approvals : []) {
    past.push({ kind: 'verdict', key: `approval:${approval.id}`, at: approval.createdAt, approval });
  }

  const transitions = input.workshop?.transitions ?? [];
  transitions.forEach((t, i) => {
    past.push({ kind: 'phase', key: `phase:${i}`, at: t.createdAt, phase: t.toPhase, cycle: t.cycle });
  });

  const byTime = (a: { at: string }, b: { at: string }) => Date.parse(a.at) - Date.parse(b.at);
  past.sort((a, b) => byTime(a, b) || RANK[a.kind] - RANK[b.kind]);

  if (input.workshop?.plan) {
    // The plan has no time of its own; it is shown where its review began, or for a solo workshop, where the build began.
    const anchor =
      [...transitions].reverse().find((t) => t.toPhase === 'plan_review') ?? transitions.find((t) => t.toPhase === 'build');
    const plan: TimelineEntry = { kind: 'plan', key: 'plan', at: anchor?.createdAt ?? '' };
    const index = anchor ? past.findIndex((e) => byTime(e, plan) > 0 || (byTime(e, plan) === 0 && RANK[e.kind] > RANK.plan)) : -1;
    if (index === -1) past.push(plan);
    else past.splice(index, 0, plan);
  }

  live.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
  open.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
  return { past, live, open };
}

/** "42s", "6m 12s", "1h 5m". */
export function formatDuration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

interface Activity {
  done: string;
  doing: string;
}

const WORKSHOP_ACTIVITY: Record<string, Activity> = {
  explore: { done: 'explored the repo', doing: 'is exploring the repo' },
  plan: { done: 'drafted the plan', doing: 'is drafting the plan' },
  'plan review': { done: 'reviewed the plan', doing: 'is reviewing the plan' },
  build: { done: 'worked on the build', doing: 'is building' },
  verify: { done: 'verified the build', doing: 'is verifying the build' },
  triage: { done: 'sorted the findings', doing: 'is sorting the findings' },
  fix: { done: 'fixed findings', doing: 'is fixing findings' },
  'sign off': { done: 'reviewed for sign-off', doing: 'is reviewing for sign-off' },
};

const GENERIC: Activity = { done: 'worked', doing: 'is working' };

/** What a run was for, read from the phase a workshop names at the end of its reason. */
export function runActivity(run: Pick<Run, 'reason'>): Activity {
  const phase = /^Workshop on task #\d+ .*: ([a-z ]+)$/.exec(run.reason)?.[1];
  return (phase && WORKSHOP_ACTIVITY[phase]) || GENERIC;
}
