'use client';

import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { usePathname } from 'next/navigation';
import { fetchAgents, type Agent } from '@/lib/agents';
import { fetchMe } from '@/lib/api';
import { fetchAllOpenRequests, type HumanRequest, type HumanRequestKind } from '@/lib/human-requests';
import { fetchProviders, type ProviderView } from '@/lib/providers';
import { fetchRepositories, type Repository } from '@/lib/repositories';
import { canAddRepositories, useServerInfo, type ServerInfo } from '@/lib/server';
import { fetchTasks, type Task } from '@/lib/tasks';
import { useAuthStore } from '@/store/auth';

export interface ShellData {
  agents: Agent[];
  repositories: Repository[];
  providers: ProviderView[];
  /** Every task that is not cancelled. */
  tasks: Task[];
  /** False until the first task list arrives. */
  tasksLoaded: boolean;
  tasksError: string | null;
  /** Open requests for the user on tasks in `tasks`, oldest first. */
  openRequests: HumanRequest[];
  /** Tasks with an open request for the user, each with the kind of its oldest one. */
  needsYou: ReadonlyMap<string, HumanRequestKind>;
  /** Sign-up and repository rules; null until the server answers. */
  server: ServerInfo | null;
  /** Whether the signed-in person may add repositories to this server. */
  canAddRepositories: boolean;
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
  openRequests: [],
  needsYou: new Map(),
  server: null,
  canAddRepositories: false,
  refresh: async () => undefined,
};

/** Expects requests oldest first. */
function oldestKindPerTask(requests: HumanRequest[]): Map<string, HumanRequestKind> {
  const byTask = new Map<string, HumanRequestKind>();
  for (const request of requests) if (!byTask.has(request.taskId)) byTask.set(request.taskId, request.kind);
  return byTask;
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
  const [requests, setRequests] = useState<HumanRequest[]>([]);
  const user = useAuthStore((s) => s.user);
  const setUser = useAuthStore((s) => s.setUser);
  const { info: server } = useServerInfo();

  // The saved session can predate a role change such as becoming the operator.
  useEffect(() => {
    fetchMe().then(setUser, () => undefined);
  }, [setUser]);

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
      fetchAllOpenRequests().then(setRequests),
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

  // Requests on cancelled or unknown tasks would count here but show nowhere, so they are left out.
  const openRequests = useMemo(() => {
    const known = new Set(tasks.map((t) => t.id));
    return requests
      .filter((r) => tasksError !== null || known.has(r.taskId))
      .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
  }, [requests, tasks, tasksError]);
  const needsYou = useMemo(() => oldestKindPerTask(openRequests), [openRequests]);

  const addRepositories = canAddRepositories(user, server);
  const value = useMemo(
    () => ({
      agents,
      repositories,
      providers,
      tasks,
      tasksLoaded,
      tasksError,
      openRequests,
      needsYou,
      server,
      canAddRepositories: addRepositories,
      refresh,
    }),
    [agents, repositories, providers, tasks, tasksLoaded, tasksError, openRequests, needsYou, server, addRepositories, refresh]
  );
  return <ShellDataContext.Provider value={value}>{children}</ShellDataContext.Provider>;
}

export function useShellData(): ShellData {
  return useContext(ShellDataContext);
}
