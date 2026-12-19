export type AppSection = 'tasks' | 'team' | 'repos' | 'settings';

/** Which rail item a route belongs to; it decides what the sidebar lists. */
export function sectionOf(pathname: string): AppSection {
  if (pathname.startsWith('/agents')) return 'team';
  if (pathname.startsWith('/repositories')) return 'repos';
  if (pathname.startsWith('/settings')) return 'settings';
  return 'tasks';
}

/** Board filters carried in the query string so sidebar rows can link to them. */
export interface BoardFilter {
  /** A repository id, or "none" for tasks without one. */
  repo: string | null;
  needsYou: boolean;
}

export function boardFilterOf(params: { get(name: string): string | null }): BoardFilter {
  return { repo: params.get('repo') || null, needsYou: params.get('needs') === '1' };
}

export function boardHref(filter: Partial<BoardFilter> = {}): string {
  const query = new URLSearchParams();
  if (filter.repo) query.set('repo', filter.repo);
  if (filter.needsYou) query.set('needs', '1');
  const text = query.toString();
  return text ? `/tasks?${text}` : '/tasks';
}

/** The new-task page, with the repository preselected when the board is filtered to one. */
export function newTaskHref(repo: string | null = null): string {
  return repo && repo !== 'none' ? `/tasks/new?repo=${encodeURIComponent(repo)}` : '/tasks/new';
}

/** Whether a task shows on the board under the given filter. */
export function matchesBoardFilter(
  task: { id: string; repositoryId: string | null },
  filter: BoardFilter,
  needsYou: { has(taskId: string): boolean }
): boolean {
  if (filter.needsYou && !needsYou.has(task.id)) return false;
  if (filter.repo === 'none') return task.repositoryId === null;
  return filter.repo === null || task.repositoryId === filter.repo;
}

/** The current URL with some query params set or removed (null removes). */
export function withQuery(
  pathname: string,
  params: { toString(): string },
  changes: Record<string, string | null>
): string {
  const next = new URLSearchParams(params.toString());
  for (const [name, value] of Object.entries(changes)) {
    if (value === null) next.delete(name);
    else next.set(name, value);
  }
  const query = next.toString();
  return query ? `${pathname}?${query}` : pathname;
}
