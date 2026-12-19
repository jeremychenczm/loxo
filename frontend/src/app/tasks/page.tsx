'use client';

import { Suspense, useCallback, useMemo, useState } from 'react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { Columns3, LayoutList, Plus, RotateCw, X } from 'lucide-react';
import { RequireAuth } from '@/components/auth/RequireAuth';
import { useShellData } from '@/components/shell/ShellData';
import { BoardCard } from '@/components/tasks/BoardCard';
import { NewTaskModal } from '@/components/tasks/NewTaskModal';
import { TaskBoard } from '@/components/tasks/TaskBoard';
import { TaskDetail } from '@/components/tasks/TaskDetail';
import { TaskList } from '@/components/tasks/TaskList';
import { Button, IconButton, LinkButton } from '@/components/ui/Button';
import { Segmented } from '@/components/ui/Controls';
import { ApiError } from '@/lib/api';
import { codeLocationOf, groupByColumn, noteOf } from '@/lib/board';
import { boardFilterOf, matchesBoardFilter, withQuery } from '@/lib/nav';
import { moveTask, type Task, type TaskStatus } from '@/lib/tasks';

type View = 'board' | 'list';
const VIEW_KEY = 'loxo.taskView';

const VIEW_OPTIONS = [
  { value: 'board', label: 'Board', icon: <Columns3 size={14} /> },
  { value: 'list', label: 'List', icon: <LayoutList size={14} /> },
] as const;

function EmptyState({ needsYou, newTaskHref }: { needsYou: boolean; newTaskHref: string }) {
  return (
    <div className="flex flex-1 flex-col items-center justify-center px-6 pb-24 text-center">
      <p className="text-[16px] font-semibold">{needsYou ? 'Nothing needs you right now' : 'No tasks here yet'}</p>
      <p className="mt-1.5 max-w-sm text-small text-fg-2">
        {needsYou
          ? 'When an agent asks a question or a change is ready to approve, it shows up here.'
          : 'Describe a change, pick a crew, and the agents plan and build it.'}
      </p>
      {!needsYou && (
        <LinkButton href={newTaskHref} scroll={false} variant="primary" icon={<Plus size={15} />} className="mt-5">
          New task
        </LinkButton>
      )}
    </div>
  );
}

function TasksBoardPage() {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const { repo: repoFilter, needsYou: needsYouOnly } = boardFilterOf(searchParams);
  const openTaskId = searchParams.get('task');
  const creating = searchParams.get('new') === '1';
  const { tasks, tasksLoaded, tasksError, needsYou, agents, repositories, refresh } = useShellData();

  // Rendered only after the auth store rehydrates on the client, so storage is readable.
  const [view, setView] = useState<View>(() => (window.localStorage.getItem(VIEW_KEY) === 'list' ? 'list' : 'board'));
  const [moving, setMoving] = useState<ReadonlyMap<string, TaskStatus>>(new Map());
  const [printEntrance, setPrintEntrance] = useState(false);
  const [error, setError] = useState('');

  const agentsById = useMemo(() => new Map(agents.map((a) => [a.id, a])), [agents]);
  const repositoriesById = useMemo(() => new Map(repositories.map((r) => [r.id, r])), [repositories]);

  // A dragged card shows in its new column until the server confirms or refuses.
  const visible = useMemo(() => {
    const filter = { repo: repoFilter, needsYou: needsYouOnly };
    return tasks
      .map((t) => (moving.has(t.id) ? { ...t, status: moving.get(t.id)! } : t))
      .filter((t) => matchesBoardFilter(t, filter, needsYou));
  }, [tasks, moving, repoFilter, needsYouOnly, needsYou]);
  const columns = useMemo(() => groupByColumn(visible, needsYou), [visible, needsYou]);

  const hrefWith = useCallback(
    (changes: Record<string, string | null>) => withQuery(pathname, searchParams, changes),
    [pathname, searchParams]
  );
  const taskHref = (task: Task) => hrefWith({ task: task.id, new: null });
  const newTaskHref = hrefWith({ new: '1', task: null });
  const locationOf = (task: Task) => codeLocationOf(task, repositoriesById);
  const showRepository = !repoFilter;
  const noteFor = (task: Task) => noteOf(task, needsYou.get(task.id));

  const chooseView = (next: View) => {
    setView(next);
    window.localStorage.setItem(VIEW_KEY, next);
  };

  const move = useCallback(
    async (task: Task, status: TaskStatus) => {
      setError('');
      setMoving((prev) => new Map(prev).set(task.id, status));
      try {
        await moveTask(task.id, { status });
      } catch (err) {
        // The board offers only legal drops, so a refused one means the task changed elsewhere.
        setError(
          err instanceof ApiError && err.code === 'invalid_transition'
            ? `#${task.number} changed since the board loaded, so it can't move to ${noteOf({ ...task, playbook: 'legacy', status }).text}. The board is up to date now.`
            : err instanceof Error
              ? err.message
              : 'Move failed.'
        );
      }
      await refresh();
      setMoving((prev) => {
        const next = new Map(prev);
        next.delete(task.id);
        return next;
      });
    },
    [refresh]
  );

  const blockToggle = (task: Task) =>
    task.playbook === 'legacy' && (task.status === 'in_progress' || task.status === 'blocked') ? (
      <button
        type="button"
        onClick={() => void move(task, task.status === 'blocked' ? 'in_progress' : 'blocked')}
        className="rounded-md px-1.5 text-meta text-fg-3 opacity-0 transition-opacity hover:bg-chip hover:text-fg focus-visible:opacity-100 group-hover:opacity-100"
      >
        {task.status === 'blocked' ? 'Unblock' : 'Block'}
      </button>
    ) : undefined;

  const repositoryLabel =
    repoFilter === 'none' ? 'No repository' : repoFilter ? `# ${repositoriesById.get(repoFilter)?.name ?? 'Repository'}` : null;
  const title = needsYouOnly ? 'Needs you' : (repositoryLabel ?? 'All tasks');
  const openTask = openTaskId ? tasks.find((t) => t.id === openTaskId) : undefined;
  const problem = error || (tasksError ? `Couldn't load tasks: ${tasksError}` : '');

  return (
    <div className="flex h-full min-h-0 flex-col">
      <header className="flex h-14 shrink-0 items-center gap-2 px-4 md:pl-6 md:pr-5">
        <h1 className="truncate text-[15px] font-semibold">{title}</h1>
        {needsYouOnly && repositoryLabel && <span className="truncate text-ui text-fg-2">{repositoryLabel}</span>}
        {tasksLoaded && <span className="text-ui text-fg-3">{visible.length}</span>}
        <div className="ml-auto flex shrink-0 items-center gap-2">
          <Segmented label="View" options={VIEW_OPTIONS} value={view} onChange={chooseView} />
          <LinkButton
            href={newTaskHref}
            scroll={false}
            variant="primary"
            icon={<Plus size={15} />}
            className="hidden md:inline-flex"
          >
            New task
          </LinkButton>
        </div>
      </header>

      {problem && (
        <div
          role="alert"
          className="mx-4 mb-3 flex items-center gap-3 rounded-[10px] bg-danger-soft py-1.5 pl-3 pr-1.5 text-small text-danger md:mx-6"
        >
          <span className="min-w-0 flex-1">{problem}</span>
          {error ? (
            <IconButton label="Dismiss" onClick={() => setError('')} className="text-danger hover:bg-white/60">
              <X size={15} />
            </IconButton>
          ) : (
            <Button size="sm" icon={<RotateCw size={14} />} onClick={() => void refresh()}>
              Retry
            </Button>
          )}
        </div>
      )}

      {!tasksLoaded ? (
        <p className="px-6 text-small text-fg-3">Loading tasks...</p>
      ) : visible.length === 0 ? (
        <EmptyState needsYou={needsYouOnly} newTaskHref={newTaskHref} />
      ) : view === 'board' ? (
        <TaskBoard
          columns={columns}
          onMove={(task, status) => void move(task, status)}
          newTaskHref={newTaskHref}
          renderCard={(task, dragging) => (
            <BoardCard
              task={task}
              href={taskHref(task)}
              note={noteFor(task)}
              location={locationOf(task)}
              showRepository={showRepository}
              agents={agentsById}
              dragging={dragging}
              action={blockToggle(task)}
            />
          )}
        />
      ) : (
        <div className="min-h-0 flex-1 overflow-y-auto">
          <TaskList
            columns={columns}
            hrefOf={taskHref}
            noteFor={noteFor}
            locationOf={locationOf}
            showRepository={showRepository}
            agents={agentsById}
          />
        </div>
      )}

      {creating && (
        <NewTaskModal
          agents={agents}
          repositories={repositories}
          initialRepositoryId={repoFilter && repoFilter !== 'none' ? repoFilter : undefined}
          onClose={() => router.replace(hrefWith({ new: null }), { scroll: false })}
          onCreated={(task) => {
            setPrintEntrance(true);
            router.replace(hrefWith({ new: null, task: task.id }), { scroll: false });
            void refresh();
          }}
        />
      )}

      {openTaskId && (
        <TaskDetail
          key={openTaskId}
          taskId={openTaskId}
          printEntrance={printEntrance}
          repositoryName={openTask?.repositoryId ? repositoriesById.get(openTask.repositoryId)?.name : undefined}
          agents={agents}
          onClose={() => {
            setPrintEntrance(false);
            router.replace(hrefWith({ task: null }), { scroll: false });
            void refresh();
          }}
          onChanged={() => void refresh()}
        />
      )}
    </div>
  );
}

export default function TasksPage() {
  return (
    <RequireAuth>
      <Suspense fallback={null}>
        <TasksBoardPage />
      </Suspense>
    </RequireAuth>
  );
}
