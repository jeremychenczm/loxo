import type { Task, TaskStatus } from './tasks';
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

/** The status a hand-run task takes when dropped into a column. */
export const COLUMN_DROP_STATUS: Record<BoardColumn, TaskStatus> = {
  planning: 'todo',
  building: 'in_progress',
  review: 'in_review',
  done: 'done',
};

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
