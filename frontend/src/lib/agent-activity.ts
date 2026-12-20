import type { Runtime } from './agents';
import { RUNTIME_LABELS } from './agents';
import type { Run } from './runs';

type RunFacts = Pick<Run, 'agentId' | 'actor' | 'status' | 'taskId' | 'startedAt' | 'finishedAt' | 'createdAt'>;

export type AgentActivity =
  | { kind: 'working'; taskId: string | null; since: string | null }
  | { kind: 'queued'; taskId: string | null }
  | { kind: 'waiting'; taskId: string }
  | { kind: 'idle' };

/** What an agent is doing now: its live run first, then a task it leads that waits on a person. */
export function activityOf(
  agentId: string,
  liveRuns: ReadonlyArray<RunFacts>,
  tasks: ReadonlyArray<{ id: string; leadAgentId: string | null }>,
  needsYou: { has(taskId: string): boolean }
): AgentActivity {
  const mine = liveRuns.filter((r) => r.agentId === agentId && r.actor === 'agent');
  // The longest-running one: "working for" should not reset when a second run starts.
  const running = mine
    .filter((r) => r.status === 'running')
    .sort((a, b) => (a.startedAt ?? a.createdAt).localeCompare(b.startedAt ?? b.createdAt))[0];
  if (running) return { kind: 'working', taskId: running.taskId, since: running.startedAt };
  const queued = mine.find((r) => r.status === 'queued');
  if (queued) return { kind: 'queued', taskId: queued.taskId };
  const waiting = tasks.find((t) => t.leadAgentId === agentId && needsYou.has(t.id));
  if (waiting) return { kind: 'waiting', taskId: waiting.id };
  return { kind: 'idle' };
}

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

/** An agent's last seven days: tasks it worked on and time spent in its runs. */
export function weekOf(runs: ReadonlyArray<RunFacts>, now: number): { tasks: number; ms: number } {
  const since = now - WEEK_MS;
  const tasks = new Set<string>();
  let ms = 0;
  for (const run of runs) {
    if (run.actor !== 'agent' || !run.startedAt) continue;
    const end = run.finishedAt ? Date.parse(run.finishedAt) : now;
    if (end < since) continue;
    ms += Math.max(0, end - Math.max(Date.parse(run.startedAt), since));
    if (run.taskId) tasks.add(run.taskId);
  }
  return { tasks: tasks.size, ms };
}

export interface RecentWork {
  taskId: string | null;
  /** The latest run's status. */
  status: Run['status'];
  turns: number;
  /** Time spent across the turns; a live turn counts up to now. */
  ms: number;
  /** When the latest turn started, or finished if it is over. */
  at: string;
}

/** An agent's latest tasks, newest first, one entry per task however many turns it took. */
export function recentWorkOf(runs: ReadonlyArray<RunFacts>, limit: number, now: number): RecentWork[] {
  const byTask = new Map<string | null, RecentWork>();
  const newestFirst = runs.filter((r) => r.actor === 'agent').sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  for (const run of newestFirst) {
    const ms = run.startedAt ? Math.max(0, (run.finishedAt ? Date.parse(run.finishedAt) : now) - Date.parse(run.startedAt)) : 0;
    const seen = byTask.get(run.taskId);
    if (seen) {
      seen.turns += 1;
      seen.ms += ms;
      continue;
    }
    if (byTask.size === limit) continue;
    const live = run.status === 'running' || run.status === 'queued';
    const at = (live ? run.startedAt : run.finishedAt) ?? run.createdAt;
    byTask.set(run.taskId, { taskId: run.taskId, status: run.status, turns: 1, ms, at });
  }
  return [...byTask.values()];
}

/** Time at work in the units people use for it: "12 min", "3h 40m". */
export function workTime(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 1) return 'under a minute';
  if (minutes < 60) return `${minutes} min`;
  const rest = minutes % 60;
  return rest ? `${Math.floor(minutes / 60)}h ${rest}m` : `${Math.floor(minutes / 60)}h`;
}

/** Where an agent runs, as one line under its name. */
export function placeOf(runtime: Runtime): string {
  return runtime === 'api' ? 'Calls the model API directly' : `${RUNTIME_LABELS[runtime]} on the Loxo server`;
}
