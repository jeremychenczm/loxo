'use client';

import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { usePathname } from 'next/navigation';
import { fetchAgents, type Agent } from '@/lib/agents';
import { fetchAllOpenRequests, type HumanRequest, type HumanRequestKind } from '@/lib/human-requests';
import { fetchProviders, type ProviderView } from '@/lib/providers';
import { fetchRepositories, type Repository } from '@/lib/repositories';
import { fetchTasks, type Task } from '@/lib/tasks';

export interface ShellData {
  agents: Agent[];
  repositories: Repository[];
  providers: ProviderView[];
  /** Every task that is not cancelled. */
  tasks: Task[];
  /** False until the first task list arrives. */
  tasksLoaded: boolean;
  tasksError: string | null;
  /** Tasks with an open request for the user, each with the kind of its oldest one. */
  needsYou: ReadonlyMap<string, HumanRequestKind>;
  /** Settles once every source has answered or failed. */
  refresh: () => Promise<void>;
}

const EMPTY: ShellData = {
  agents: [],
  repositories: [],
  providers: [],
  tasks: [],
  tasksLoaded: false,
  tasksError: null,
  needsYou: new Map(),
  refresh: async () => undefined,
};

function oldestKindPerTask(requests: HumanRequest[]): Map<string, HumanRequestKind> {
  const byTask = new Map<string, HumanRequest>();
  for (const request of requests) {
    const current = byTask.get(request.taskId);
    if (!current || request.createdAt < current.createdAt) byTask.set(request.taskId, request);
  }
  return new Map([...byTask].map(([taskId, request]) => [taskId, request.kind]));
}
const ShellDataContext = createContext<ShellData>(EMPTY);

/** Background counts change without user action (agents finish, requests open). */
const POLL_MS = 20_000;

export function ShellDataProvider({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const [agents, setAgents] = useState<Agent[]>([]);
  const [repositories, setRepositories] = useState<Repository[]>([]);
  const [providers, setProviders] = useState<ProviderView[]>([]);
  const [tasks, setTasks] = useState<Task[]>([]);
  const [tasksLoaded, setTasksLoaded] = useState(false);
  const [tasksError, setTasksError] = useState<string | null>(null);
  const [needsYou, setNeedsYou] = useState<ReadonlyMap<string, HumanRequestKind>>(new Map());

  // Each source settles on its own so one failing endpoint does not blank the rest.
  const refresh = useCallback(async () => {
    await Promise.allSettled([
      fetchAgents().then(setAgents),
      fetchRepositories().then(setRepositories),
      fetchProviders().then(setProviders),
      fetchTasks().then(
        ({ tasks: all }) => {
          setTasks(all.filter((t) => t.status !== 'cancelled'));
          setTasksError(null);
        },
        (err: unknown) => setTasksError(err instanceof Error ? err.message : 'Could not load tasks')
      ),
      fetchAllOpenRequests().then((requests) => setNeedsYou(oldestKindPerTask(requests))),
    ]);
    setTasksLoaded(true);
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh, pathname]);

  useEffect(() => {
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void refresh();
    }, POLL_MS);
    const onVisible = () => {
      if (document.visibilityState === 'visible') void refresh();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [refresh]);

  const value = useMemo(
    () => ({ agents, repositories, providers, tasks, tasksLoaded, tasksError, needsYou, refresh }),
    [agents, repositories, providers, tasks, tasksLoaded, tasksError, needsYou, refresh]
  );
  return <ShellDataContext.Provider value={value}>{children}</ShellDataContext.Provider>;
}

export function useShellData(): ShellData {
  return useContext(ShellDataContext);
}
