import type { HumanRequestKind } from './human-requests';
import type { Repository } from './repositories';
import { CLIENT_TRANSITIONS, type Task, type TaskStatus } from './tasks';
import type { WorkshopPhase } from './workshop';

export const BOARD_COLUMNS = ['planning', 'building', 'review', 'done'] as const;
export type BoardColumn = (typeof BOARD_COLUMNS)[number];

export const COLUMN_LABEL: Record<BoardColumn, string> = {
  planning: 'Planning',
  building: 'Building',
  review: 'In review',
  done: 'Done',
};

const STATUS_COLUMN: Record<TaskStatus, BoardColumn | null> = {
  backlog: 'planning',
  todo: 'planning',
  in_progress: 'building',
  blocked: 'building',
  in_review: 'review',
  done: 'done',
  cancelled: null,
};

const PHASE_COLUMN: Record<Exclude<WorkshopPhase, 'stopped'>, BoardColumn> = {
  brief: 'planning',
  explore: 'planning',
  plan: 'planning',
  plan_review: 'planning',
  build: 'building',
  check: 'building',
  verify: 'building',
  triage: 'building',
  fix: 'building',
  sign_off: 'review',
  approval: 'review',
  merge: 'review',
  done: 'done',
};

type BoardTask = Pick<Task, 'status' | 'playbook' | 'phase'>;

/** Where a task sits on the board; null keeps it off the board (cancelled). */
export function columnOf(task: BoardTask): BoardColumn | null {
  if (task.status === 'cancelled') return null;
  if (task.playbook !== 'legacy' && task.phase && task.phase !== 'stopped') return PHASE_COLUMN[task.phase];
  return STATUS_COLUMN[task.status];
}

/** Statuses a column holds; the first is where a hand-run task lands when dropped there. */
const COLUMN_STATUSES: Record<BoardColumn, readonly TaskStatus[]> = {
  planning: ['todo', 'backlog'],
  building: ['in_progress', 'blocked'],
  review: ['in_review'],
  done: ['done'],
};

/**
 * The status a hand-run task takes when dropped into another column, or null
 * when no single legal move gets it there. Workshop tasks never move by hand.
 */
export function dropStatus(from: TaskStatus, column: BoardColumn): TaskStatus | null {
  if (STATUS_COLUMN[from] === column) return null;
  return COLUMN_STATUSES[column].find((status) => CLIENT_TRANSITIONS[from].includes(status)) ?? null;
}

/**
 * Tasks split into board columns. Within a column, tasks waiting on the user
 * come first, then the most recently active.
 */
export function groupByColumn<T extends BoardTask & { id: string; updatedAt: string }>(
  tasks: readonly T[],
  needsYou: { has(taskId: string): boolean }
): Record<BoardColumn, T[]> {
  const columns: Record<BoardColumn, T[]> = { planning: [], building: [], review: [], done: [] };
  for (const task of tasks) {
    const column = columnOf(task);
    if (column) columns[column].push(task);
  }
  const rank = (task: T) => (needsYou.has(task.id) ? 0 : 1);
  for (const column of BOARD_COLUMNS) {
    columns[column].sort((a, b) => rank(a) - rank(b) || b.updatedAt.localeCompare(a.updatedAt));
  }
  return columns;
}

export type StatusGlyph = 'todo' | 'plan' | 'progress' | 'review' | 'done' | 'blocked' | 'stopped';

/** The small circle drawn before a task's title in lists and cards. */
export function glyphOf(task: BoardTask): StatusGlyph {
  if (task.status === 'blocked') return 'blocked';
  if (task.playbook !== 'legacy' && task.phase === 'stopped') return 'stopped';
  if (task.status === 'cancelled') return 'stopped';
  const column = columnOf(task);
  if (column === 'planning') {
    return task.playbook !== 'legacy' && task.phase !== null && task.phase !== 'brief' ? 'plan' : 'todo';
  }
  if (column === 'building') return 'progress';
  if (column === 'review') return 'review';
  return 'done';
}

/** hot: waiting on the user; active: agents are on it; idle: nothing is happening. */
export type NoteTone = 'hot' | 'active' | 'idle' | 'done' | 'stopped';

export interface CardNote {
  text: string;
  tone: NoteTone;
}

const WAITING_NOTE: Record<HumanRequestKind, string> = {
  approval: 'Ready for your approval',
  input: 'Has a question for you',
  permission: 'Asking for permission',
  retry: 'Run interrupted, retry?',
  budget: 'Hit its budget',
  base_drift: 'Base branch moved',
  member_failed: 'An agent failed',
  engine_error: 'Stopped on an error',
  plan_dispute: 'Plan still disputed',
  package_blocked: 'A work package is stuck',
  workspace_recovery: 'Worktree needs a decision',
  fix_limit: 'Fix limit reached',
};

const PHASE_NOTE: Record<WorkshopPhase, CardNote> = {
  brief: { text: 'Starting', tone: 'active' },
  explore: { text: 'Reading the repo', tone: 'active' },
  plan: { text: 'Drafting the plan', tone: 'active' },
  plan_review: { text: 'Reviewing the plan', tone: 'active' },
  build: { text: 'Building', tone: 'active' },
  check: { text: 'Running checks', tone: 'active' },
  verify: { text: 'Verifying the build', tone: 'active' },
  triage: { text: 'Sorting findings', tone: 'active' },
  fix: { text: 'Fixing findings', tone: 'active' },
  sign_off: { text: 'Signing off', tone: 'active' },
  approval: { text: 'Awaiting approval', tone: 'idle' },
  merge: { text: 'Merging', tone: 'active' },
  done: { text: 'Merged', tone: 'done' },
  stopped: { text: 'Stopped', tone: 'stopped' },
};

const STATUS_NOTE: Record<TaskStatus, CardNote> = {
  backlog: { text: 'Backlog', tone: 'idle' },
  todo: { text: 'To do', tone: 'idle' },
  in_progress: { text: 'In progress', tone: 'active' },
  blocked: { text: 'Blocked', tone: 'stopped' },
  in_review: { text: 'In review', tone: 'idle' },
  done: { text: 'Done', tone: 'done' },
  cancelled: { text: 'Cancelled', tone: 'stopped' },
};

/** One line under a card's title: what the task is waiting on, or what is happening. */
export function noteOf(task: BoardTask, waitingOn?: HumanRequestKind): CardNote {
  if (waitingOn) return { text: WAITING_NOTE[waitingOn], tone: 'hot' };
  if (task.playbook === 'legacy') return STATUS_NOTE[task.status];
  if (task.phase === null) return { text: 'Not started', tone: 'idle' };
  return PHASE_NOTE[task.phase];
}

/** Where a task's code lives: its repository and the branch it builds on. */
export interface CodeLocation {
  repository: string;
  branch: string;
}

/** Null when the task has no repository, or its repository is not loaded. */
export function codeLocationOf(
  task: { repositoryId: string | null; baseRef: string | null },
  repositories: ReadonlyMap<string, Pick<Repository, 'name' | 'defaultBranch'>>
): CodeLocation | null {
  const repository = task.repositoryId ? repositories.get(task.repositoryId) : undefined;
  return repository ? { repository: repository.name, branch: task.baseRef ?? repository.defaultBranch } : null;
}
