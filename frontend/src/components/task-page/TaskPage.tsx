'use client';

import Link from 'next/link';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { X } from 'lucide-react';
import { useShellData } from '@/components/shell/ShellData';
import { IconButton } from '@/components/ui/Button';
import { ApiError } from '@/lib/api';
import { codeLocationOf, noteOf } from '@/lib/board';
import { answerRequest, fetchTaskRequests, type HumanRequest } from '@/lib/human-requests';
import { boardHref } from '@/lib/nav';
import { ACTIVE_RUN_STATUSES, fetchRuns, wakeTask, type Run } from '@/lib/runs';
import {
  CLIENT_TRANSITIONS,
  addTurn,
  deleteTask,
  fetchApprovals,
  fetchTask,
  fetchTurns,
  moveTask,
  submitApproval,
  updateTask,
  type Approval,
  type Task,
  type TaskStatus,
  type Turn,
} from '@/lib/tasks';
import { usePageTitle } from '@/lib/page-title';
import { buildTimeline } from '@/lib/timeline';
import { fetchTaskWorkspace, reconcileTaskWorkspace, type TaskWorkspace } from '@/lib/workspaces';
import { fetchWorkshop, startWorkshop, stopWorkshop, type WorkshopView } from '@/lib/workshop';
import { useAuthStore } from '@/store/auth';
import { Composer, type ComposerHandle } from './Composer';
import { DetailsPane, type PrimaryAction } from './DetailsPane';
import { DiffDialog } from './DiffDialog';
import { TaskHeader, type MenuItem } from './TaskHeader';
import { TimelineView, type TimelineActions } from './Timeline';

interface TaskData {
  task: Task;
  turns: Turn[];
  runs: Run[];
  approvals: Approval[];
  requests: HumanRequest[];
  workspace: TaskWorkspace | null;
  workshop: WorkshopView | null;
}

async function loadTask(taskId: string): Promise<TaskData> {
  const [{ task }, { turns }, { runs }, { approvals }, { requests }, { workspace }] = await Promise.all([
    fetchTask(taskId),
    fetchTurns(taskId),
    fetchRuns({ taskId }),
    fetchApprovals(taskId),
    fetchTaskRequests(taskId),
    fetchTaskWorkspace(taskId),
  ]);
  const workshop = task.playbook === 'legacy' ? null : (await fetchWorkshop(taskId)).workshop;
  return { task, turns, runs, approvals, requests, workspace, workshop };
}

const LIVE_POLL_MS = 2_000;
const IDLE_POLL_MS = 15_000;
/** Within this many pixels of the bottom, new activity keeps the view pinned there. */
const STICK_PX = 120;

const MOVE_LABEL: Record<TaskStatus, string> = {
  backlog: 'Backlog',
  todo: 'To do',
  in_progress: 'In progress',
  in_review: 'In review',
  blocked: 'Blocked',
  done: 'Done',
  cancelled: 'Cancelled',
};

const WAITING_TEXT: Partial<Record<NonNullable<Task['phase']>, string>> = {
  sign_off: 'The crew is signing off.',
  merge: 'Merging now.',
};

/** Task ids are UUIDs; anything else in the URL cannot name a task. */
const TASK_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function messageOf(err: unknown, fallback: string): string {
  return err instanceof Error ? err.message : fallback;
}

export function TaskPage({ taskId }: { taskId: string }) {
  const router = useRouter();
  const userName = useAuthStore((s) => s.user?.username ?? 'You');
  const { agents, repositories, refresh: refreshShell } = useShellData();
  const [data, setData] = useState<TaskData | null>(null);
  const [missing, setMissing] = useState(() => !TASK_ID.test(taskId));
  const [loadError, setLoadError] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [diff, setDiff] = useState<{ packageKey?: string } | null>(null);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const composer = useRef<ComposerHandle>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const stick = useRef(true);

  const load = useCallback(async () => {
    try {
      setData(await loadTask(taskId));
      setLoadError('');
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) setMissing(true);
      else setLoadError(messageOf(err, 'The task could not be loaded.'));
    }
  }, [taskId]);

  useEffect(() => {
    if (TASK_ID.test(taskId)) void load();
  }, [load, taskId]);

  const task = data?.task ?? null;
  usePageTitle(missing ? 'Task not found' : task?.title);
  const workshopLive =
    task !== null && task.playbook !== 'legacy' && task.phase !== null && task.phase !== 'done' && task.phase !== 'stopped';
  const runActive = data?.runs.some((r) => ACTIVE_RUN_STATUSES.includes(r.status)) ?? false;
  const live = workshopLive || runActive;

  // Agents move the task on their own; follow quickly while something is under way.
  const polling = useRef(false);
  useEffect(() => {
    if (missing) return;
    const timer = window.setInterval(
      () => {
        if (polling.current || document.visibilityState !== 'visible') return;
        polling.current = true;
        void load().finally(() => {
          polling.current = false;
        });
      },
      live ? LIVE_POLL_MS : IDLE_POLL_MS
    );
    return () => window.clearInterval(timer);
  }, [live, load, missing]);

  useEffect(() => {
    if (!detailsOpen) return;
    const escape = (e: KeyboardEvent) => e.key === 'Escape' && setDetailsOpen(false);
    window.addEventListener('keydown', escape);
    return () => window.removeEventListener('keydown', escape);
  }, [detailsOpen]);

  const mutate = useCallback(
    async (action: () => Promise<unknown>) => {
      setError('');
      setBusy(true);
      try {
        await action();
      } catch (err) {
        setError(messageOf(err, 'That did not go through.'));
      }
      await load();
      setBusy(false);
      void refreshShell();
    },
    [load, refreshShell]
  );

  const timeline = useMemo(
    () =>
      data
        ? buildTimeline({
            task: data.task,
            turns: data.turns,
            runs: data.runs,
            requests: data.requests,
            approvals: data.approvals,
            workshop: data.workshop,
          })
        : null,
    [data]
  );
  const size = timeline ? timeline.past.length + timeline.live.length + timeline.open.length : 0;

  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [size]);

  const agentsById = useMemo(() => new Map(agents.map((a) => [a.id, a])), [agents]);
  const repositoriesById = useMemo(() => new Map(repositories.map((r) => [r.id, r])), [repositories]);
  const nameOf = useCallback((id: string | null) => (id ? (agentsById.get(id)?.name ?? 'An agent') : 'Loxo'), [agentsById]);

  if (missing) {
    return (
      <div className="flex h-full flex-col items-center justify-center px-6 pb-24 text-center">
        <p className="text-[16px] font-semibold">This task does not exist</p>
        <p className="mt-1.5 max-w-sm text-small text-fg-2">It may have been deleted, or the link is wrong.</p>
        <Link href="/tasks" className="mt-4 text-small font-medium text-accent-ink hover:underline">
          Back to all tasks
        </Link>
      </div>
    );
  }
  if (!data || !task || !timeline) {
    return (
      <div className="flex h-full items-center justify-center px-6 pb-24 text-small text-fg-3">
        {loadError ? <span className="text-danger">{loadError}</span> : 'Loading task...'}
      </div>
    );
  }

  const { workshop, workspace } = data;
  const isWorkshop = task.playbook !== 'legacy';
  const started = task.phase !== null;
  const closed = task.status === 'done' || task.status === 'cancelled';
  const approval = timeline.open.find((r) => r.kind === 'approval') ?? null;
  const oldestOpen = timeline.open[0];
  const note = noteOf(task, oldestOpen?.kind);
  const location = codeLocationOf(task, repositoriesById);
  const repository = task.repositoryId ? repositoriesById.get(task.repositoryId) : undefined;
  const back = repository
    ? {
        href: boardHref({ repo: repository.id }),
        label: `# ${repository.name}`,
      }
    : { href: '/tasks', label: 'All tasks' };
  const editable = !closed && (!isWorkshop || !started);

  const answer = (request: HumanRequest, choice: string, note?: string) =>
    void mutate(() => answerRequest(request.id, choice, note));
  const start = () => void mutate(() => startWorkshop(task.id));
  const stop = () => {
    if (window.confirm(`Stop the workshop on #${task.number}? Every agent on it is told to stop.`))
      void mutate(() => stopWorkshop(task.id));
  };
  const approveLegacy = () => void mutate(() => submitApproval(task.id, { decision: 'approved', body: 'Approved.' }));
  const askForChanges = approval
    ? (text: string) => answer(approval, 'request_changes', text)
    : !isWorkshop && task.status === 'in_review'
      ? (text: string) =>
          void mutate(() =>
            submitApproval(task.id, {
              decision: 'changes_requested',
              body: text,
            })
          )
      : undefined;

  let primary: PrimaryAction | null = null;
  if (approval) {
    primary = {
      label: 'Approve and merge',
      onClick: () => answer(approval, 'approve'),
      secondary: {
        label: 'Ask for changes',
        onClick: () => composer.current?.askForChanges(),
      },
    };
  } else if (isWorkshop && !started && !closed) {
    primary = { label: 'Start workshop', onClick: start };
  } else if (
    isWorkshop &&
    workshopLive &&
    task.phase !== 'brief' &&
    task.phase !== 'explore' &&
    task.phase !== 'plan' &&
    task.phase !== 'plan_review'
  ) {
    primary = {
      label: 'Approve and merge',
      waiting:
        (task.phase && WAITING_TEXT[task.phase]) ??
        (task.playbook === 'build' ? 'Ready once the checks pass and the crew signs off.' : 'Ready once the checks pass.'),
    };
  } else if (!isWorkshop && task.status === 'in_review') {
    primary = {
      label: 'Approve',
      onClick: approveLegacy,
      secondary: {
        label: 'Ask for changes',
        onClick: () => composer.current?.askForChanges(),
      },
    };
  }

  const menu: MenuItem[] = [];
  if (isWorkshop && !started && !closed) menu.push({ label: 'Start workshop', onSelect: start });
  if (workshopLive) menu.push({ label: 'Stop workshop', onSelect: stop, danger: true });
  if (!isWorkshop) {
    for (const status of CLIENT_TRANSITIONS[task.status]) {
      if (status !== 'cancelled') {
        menu.push({
          label: `Move to ${MOVE_LABEL[status]}`,
          onSelect: () => void mutate(() => moveTask(task.id, { status })),
        });
      }
    }
    if (task.leadAgentId && !closed)
      menu.push({
        label: 'Wake the lead',
        onSelect: () => void mutate(() => wakeTask(task.id)),
      });
    if (CLIENT_TRANSITIONS[task.status].includes('cancelled')) {
      menu.push({
        label: 'Cancel task',
        danger: true,
        onSelect: () => {
          if (window.confirm(`Cancel #${task.number}? This cannot be undone.`))
            void mutate(() => moveTask(task.id, { status: 'cancelled' }));
        },
      });
    }
  }
  menu.push({
    label: 'Delete task',
    danger: true,
    onSelect: async () => {
      if (!window.confirm(`Delete #${task.number} and everything on it permanently?`)) return;
      setError('');
      try {
        await deleteTask(task.id);
        void refreshShell();
        router.push(back.href);
      } catch (err) {
        setError(messageOf(err, 'The task could not be deleted.'));
      }
    },
  });

  const actions: TimelineActions = {
    busy,
    onAnswer: answer,
    onReconcile: () => void mutate(() => reconcileTaskWorkspace(task.id)),
    onOpenDiff: (packageKey) => setDiff({ packageKey }),
    onSaveBrief: editable ? (brief) => void mutate(() => updateTask(task.id, { brief })) : undefined,
  };

  const details = (className: string, onClose?: () => void) => (
    <DetailsPane
      task={task}
      note={note}
      location={location}
      workshop={workshop}
      workspace={workspace}
      agents={agents}
      nameOf={nameOf}
      primary={primary}
      busy={busy}
      onChangeCrew={
        editable
          ? (leadAgentId, memberAgentIds) => void mutate(() => updateTask(task.id, { leadAgentId, memberAgentIds }))
          : undefined
      }
      onOpenDiff={() => setDiff({})}
      onClose={onClose}
      className={className}
    />
  );

  return (
    <div className="flex h-full min-h-0 flex-col">
      <TaskHeader
        title={task.title}
        back={back}
        menu={menu}
        onRename={(title) => void mutate(() => updateTask(task.id, { title }))}
        onToggleDetails={() => setDetailsOpen((open) => !open)}
      />
      <div className="flex min-h-0 flex-1">
        <div className="flex min-w-0 flex-1 flex-col">
          <div
            ref={scroller}
            onScroll={(e) => {
              const el = e.currentTarget;
              stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < STICK_PX;
            }}
            className="min-h-0 flex-1 overflow-y-auto px-4 md:px-8"
          >
            <div className="mx-auto flex w-full max-w-[700px] flex-col gap-[18px] pb-6 pt-2">
              {timeline.past.length === 0 && timeline.live.length === 0 && timeline.open.length === 0 && (
                <p className="py-10 text-center text-small text-fg-3">
                  {isWorkshop && !started
                    ? 'Nothing has happened yet. Start the workshop when the crew is ready.'
                    : 'Nothing has happened yet.'}
                </p>
              )}
              <TimelineView
                timeline={timeline}
                task={task}
                workshop={workshop}
                workspace={workspace}
                userName={userName}
                nameOf={nameOf}
                actions={actions}
              />
            </div>
          </div>
          <div className="shrink-0 px-4 pb-4 md:px-8 md:pb-5">
            <div className="mx-auto w-full max-w-[700px]">
              {error && (
                <div
                  role="alert"
                  className="mb-2 flex items-center gap-3 rounded-[10px] bg-danger-soft py-1.5 pl-3 pr-1.5 text-small text-danger"
                >
                  <span className="min-w-0 flex-1">{error}</span>
                  <IconButton label="Dismiss" onClick={() => setError('')} className="text-danger hover:bg-white/60">
                    <X size={15} />
                  </IconButton>
                </div>
              )}
              <Composer
                ref={composer}
                placeholder={isWorkshop ? 'Reply to the agents...' : 'Write to the lead...'}
                disabled={busy || task.status === 'cancelled'}
                onAskForChanges={askForChanges}
                onSend={(text) => {
                  stick.current = true;
                  void mutate(() => addTurn(task.id, text));
                }}
              />
            </div>
          </div>
        </div>

        {details('hidden xl:flex')}
      </div>
      {detailsOpen && (
        <div
          className="fixed inset-0 z-40 flex justify-end bg-black/20 xl:hidden"
          onMouseDown={(e) => e.target === e.currentTarget && setDetailsOpen(false)}
        >
          {details('h-full max-w-[calc(100vw-48px)] bg-white shadow-pop', () => setDetailsOpen(false))}
        </div>
      )}

      {diff && <DiffDialog taskId={task.id} packageKey={diff.packageKey} onClose={() => setDiff(null)} />}
    </div>
  );
}
