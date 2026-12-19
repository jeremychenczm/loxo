'use client';

import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { usePathname } from 'next/navigation';
import { fetchAgents, type Agent } from '@/lib/agents';
import { fetchAllOpenRequests } from '@/lib/human-requests';
import { fetchRepositories, type Repository } from '@/lib/repositories';
import { fetchTasks, type Task } from '@/lib/tasks';

export interface ShellData {
  agents: Agent[];
  repositories: Repository[];
  /** Every task that is not cancelled. */
  tasks: Task[];
  /** Tasks with at least one open request for the user. */
  needsYou: ReadonlySet<string>;
  refresh: () => void;
}

const EMPTY: ShellData = { agents: [], repositories: [], tasks: [], needsYou: new Set(), refresh: () => undefined };
const ShellDataContext = createContext<ShellData>(EMPTY);

/** Background counts change without user action (agents finish, requests open). */
const POLL_MS = 20_000;

export function ShellDataProvider({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const [agents, setAgents] = useState<Agent[]>([]);
  const [repositories, setRepositories] = useState<Repository[]>([]);
  const [tasks, setTasks] = useState<Task[]>([]);
  const [needsYou, setNeedsYou] = useState<ReadonlySet<string>>(new Set());

  // Each source settles on its own so one failing endpoint does not blank the rest.
  const refresh = useCallback(() => {
    fetchAgents().then(setAgents, () => undefined);
    fetchRepositories().then(setRepositories, () => undefined);
    fetchTasks().then(
      ({ tasks: all }) => setTasks(all.filter((t) => t.status !== 'cancelled')),
      () => undefined
    );
    fetchAllOpenRequests().then(
      (requests) => setNeedsYou(new Set(requests.map((r) => r.taskId))),
      () => undefined
    );
  }, []);

  useEffect(() => {
    refresh();
  }, [refresh, pathname]);

  useEffect(() => {
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') refresh();
    }, POLL_MS);
    const onVisible = () => document.visibilityState === 'visible' && refresh();
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [refresh]);

  const value = useMemo(
    () => ({ agents, repositories, tasks, needsYou, refresh }),
    [agents, repositories, tasks, needsYou, refresh]
  );
  return <ShellDataContext.Provider value={value}>{children}</ShellDataContext.Provider>;
}

export function useShellData(): ShellData {
  return useContext(ShellDataContext);
}
