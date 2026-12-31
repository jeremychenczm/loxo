'use client';

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { usePathname } from 'next/navigation';
import { assignCreatures, creatureFor, type Creature } from '@/lib/avatars';
import { errorMessage } from '@/lib/error-copy';
import {
  fetchConnections,
  fetchDecisions,
  fetchFiles,
  fetchGoals,
  fetchLastSeq,
  fetchMembers,
  fetchProjects,
  fetchWorks,
} from '@/lib/workspace/api';
import type { Connection, Decision, Goal, Member, Project, SharedResource, Work } from '@/lib/workspace/types';
import { useAuthStore } from '@/store/auth';

export interface ProjectData {
  works: Work[];
  goals: Goal[];
  decisions: Decision[];
  members: Member[];
  connections: Connection[];
  files: SharedResource[];
}

interface WorkspaceState {
  viewerId: string | null;
  projects: Project[] | null;
  projectsError: string | null;
  reloadProjects: () => Promise<void>;
  /** The project in the address, when there is one. */
  projectId: string | null;
  project: Project | null;
  data: ProjectData | null;
  dataError: string | null;
  /** Reloads the current project's data, after an action or on demand. */
  refresh: () => Promise<void>;
  creatureOf: (connectionId: string) => Creature;
}

const WorkspaceContext = createContext<WorkspaceState | null>(null);

/** How often the page asks whether anything in the project moved. */
const CHANGE_POLL_MS = 4_000;
/** Statuses and activity times change without log entries, so works are reread on this beat too. */
const ACTIVITY_POLL_MS = 15_000;

const PROJECT_PATH = /^\/projects\/([0-9a-f-]{36})(?:\/|$)/i;

export function projectIdOf(pathname: string): string | null {
  return PROJECT_PATH.exec(pathname)?.[1] ?? null;
}

async function loadProjectData(projectId: string): Promise<ProjectData> {
  const [works, goals, decisions, members, connections, files] = await Promise.all([
    fetchWorks(projectId),
    fetchGoals(projectId),
    fetchDecisions(projectId),
    fetchMembers(projectId),
    fetchConnections(projectId),
    fetchFiles(projectId),
  ]);
  return { works, goals, decisions, members, connections, files };
}

/** Projects for the sidebar and the data of the project in the address, kept fresh by polling. */
export function WorkspaceDataProvider({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const viewerId = useAuthStore((state) => state.user?.id ?? null);
  const projectId = projectIdOf(pathname);
  const [projects, setProjects] = useState<Project[] | null>(null);
  const [projectsError, setProjectsError] = useState<string | null>(null);
  const [data, setData] = useState<{ projectId: string; value: ProjectData } | null>(null);
  const [dataError, setDataError] = useState<string | null>(null);
  const lastSeq = useRef<number | null>(null);

  const reloadProjects = useCallback(async () => {
    try {
      setProjects(await fetchProjects());
      setProjectsError(null);
    } catch (err) {
      setProjectsError(errorMessage(err, 'Could not load your projects.'));
    }
  }, []);

  const refresh = useCallback(async () => {
    if (!projectId) return;
    try {
      const value = await loadProjectData(projectId);
      setData({ projectId, value });
      setDataError(null);
    } catch (err) {
      setDataError(errorMessage(err, 'Could not load this project.'));
    }
  }, [projectId]);

  useEffect(() => {
    void reloadProjects();
  }, [reloadProjects]);

  useEffect(() => {
    lastSeq.current = null;
    setDataError(null);
    if (!projectId) return;
    void refresh();
    let stopped = false;
    const checkChanges = async () => {
      try {
        const seq = await fetchLastSeq(projectId, lastSeq.current ?? 0);
        if (stopped) return;
        if (lastSeq.current !== null && seq !== lastSeq.current) {
          await Promise.all([refresh(), reloadProjects()]);
        }
        lastSeq.current = seq;
      } catch {
        // The next beat tries again; a lasting failure shows up when a reload fails.
      }
    };
    void checkChanges();
    const changes = window.setInterval(() => void checkChanges(), CHANGE_POLL_MS);
    const activity = window.setInterval(() => void refresh(), ACTIVITY_POLL_MS);
    const onFocus = () => void refresh();
    window.addEventListener('focus', onFocus);
    return () => {
      stopped = true;
      window.clearInterval(changes);
      window.clearInterval(activity);
      window.removeEventListener('focus', onFocus);
    };
  }, [projectId, refresh, reloadProjects]);

  const current = data && data.projectId === projectId ? data.value : null;
  const creatures = useMemo(
    () => assignCreatures((current?.connections ?? []).map((c) => ({ id: c.id, createdAt: c.createdAt }))),
    [current?.connections]
  );

  const value: WorkspaceState = {
    viewerId,
    projects,
    projectsError,
    reloadProjects,
    projectId,
    project: projects?.find((project) => project.id === projectId) ?? null,
    data: current,
    dataError,
    refresh,
    creatureOf: (connectionId) => creatures.get(connectionId) ?? creatureFor(connectionId),
  };
  return <WorkspaceContext.Provider value={value}>{children}</WorkspaceContext.Provider>;
}

export function useWorkspace(): WorkspaceState {
  const state = useContext(WorkspaceContext);
  if (!state) throw new Error('useWorkspace needs the WorkspaceDataProvider');
  return state;
}
