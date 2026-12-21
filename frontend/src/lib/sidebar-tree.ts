import { columnOf } from './board';
import type { Task } from './tasks';

type TreeTask = Pick<
  Task,
  'id' | 'number' | 'title' | 'repositoryId' | 'status' | 'playbook' | 'phase' | 'updatedAt' | 'closedAt'
>;

export interface TaskGroup<T extends TreeTask> {
  /** Null for tasks without a repository. */
  repositoryId: string | null;
  name: string;
  /** Tasks still in progress: waiting on the user first, then the most recently updated. */
  open: T[];
  /** Finished tasks, most recently closed first. */
  done: T[];
}

/**
 * Whether a task matches a sidebar search. "#12" or "12" finds task 12;
 * other text must appear word by word in the title, in any case.
 */
export function matchesTaskSearch(task: Pick<Task, 'number' | 'title'>, query: string): boolean {
  const text = query.trim().toLowerCase();
  if (!text) return true;
  const number = /^#?(\d+)$/.exec(text);
  if (number && task.number === Number(number[1])) return true;
  const title = task.title.toLowerCase();
  return text.split(/\s+/).every((word) => title.includes(word));
}

/**
 * Tasks grouped under their repositories, in repository order, with tasks
 * that have no repository last. Without a search every repository is listed,
 * even an empty one; with a search only groups holding a match remain.
 */
export function groupTasksByRepository<T extends TreeTask>(
  tasks: readonly T[],
  repositories: ReadonlyArray<{ id: string; name: string }>,
  needsYou: { has(taskId: string): boolean },
  query = ''
): TaskGroup<T>[] {
  const searching = query.trim() !== '';
  const known = new Set(repositories.map((r) => r.id));
  const groups = new Map<string | null, TaskGroup<T>>();
  for (const repo of repositories) groups.set(repo.id, { repositoryId: repo.id, name: repo.name, open: [], done: [] });
  groups.set(null, { repositoryId: null, name: 'No repository', open: [], done: [] });

  for (const task of tasks) {
    if (!matchesTaskSearch(task, query)) continue;
    // A task whose repository is not visible to this user still shows, under "No repository".
    const group = groups.get(task.repositoryId !== null && known.has(task.repositoryId) ? task.repositoryId : null)!;
    if (columnOf(task) === 'done') group.done.push(task);
    else group.open.push(task);
  }

  const waiting = (task: T) => (needsYou.has(task.id) ? 0 : 1);
  const closed = (task: T) => task.closedAt ?? task.updatedAt;
  for (const group of groups.values()) {
    group.open.sort((a, b) => waiting(a) - waiting(b) || b.updatedAt.localeCompare(a.updatedAt));
    group.done.sort((a, b) => closed(b).localeCompare(closed(a)));
  }

  return [...groups.values()].filter((group) => {
    const count = group.open.length + group.done.length;
    if (group.repositoryId === null || searching) return count > 0;
    return true;
  });
}

/** The agents on a task, lead first, each once. */
export function crewOf(task: Pick<Task, 'leadAgentId' | 'memberAgentIds'>): string[] {
  const ids = task.leadAgentId ? [task.leadAgentId, ...task.memberAgentIds] : task.memberAgentIds;
  return [...new Set(ids)];
}

/** The task a pathname shows, or null off task pages. */
export function taskIdOf(pathname: string): string | null {
  const match = /^\/tasks\/([^/]+)$/.exec(pathname);
  return match && match[1] !== 'new' ? decodeURIComponent(match[1]) : null;
}
