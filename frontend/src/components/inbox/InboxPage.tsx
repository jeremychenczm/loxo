'use client';

import Link from 'next/link';
import { useCallback, useMemo, useState } from 'react';
import { Folder } from 'lucide-react';
import { useShellData } from '@/components/shell/ShellData';
import { RequestCard, type NameOf } from '@/components/task-page/RequestCard';
import { ErrorNote, errorText } from '@/components/ui/Settings';
import { StatusIcon } from '@/components/ui/StatusIcon';
import { glyphOf } from '@/lib/board';
import { answerRequest, type HumanRequest } from '@/lib/human-requests';
import { groupByTask } from '@/lib/inbox';
import { usePageTitle } from '@/lib/page-title';
import { relativeTime } from '@/lib/time';

export function InboxPage() {
  const { openRequests, tasks, agents, repositories, tasksLoaded, refresh } = useShellData();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  // Answered requests drop out at once instead of waiting for the next refresh.
  const [answered, setAnswered] = useState<ReadonlySet<string>>(new Set());
  usePageTitle('Needs you');

  const tasksById = useMemo(() => new Map(tasks.map((t) => [t.id, t])), [tasks]);
  const repositoryNames = useMemo(() => new Map(repositories.map((r) => [r.id, r.name])), [repositories]);
  const nameOf = useCallback<NameOf>((id) => (id ? (agents.find((a) => a.id === id)?.name ?? 'An agent') : 'Loxo'), [agents]);
  const groups = groupByTask(openRequests, answered).filter((g) => tasksById.has(g.taskId));
  const count = groups.reduce((sum, g) => sum + g.requests.length, 0);

  const answer = async (request: HumanRequest, choice: string, note?: string) => {
    setBusy(true);
    setError('');
    try {
      await answerRequest(request.id, choice, note);
      setAnswered((prev) => new Set(prev).add(request.id));
    } catch (err) {
      const task = tasksById.get(request.taskId);
      setError(`${task ? `#${task.number}: ` : ''}${errorText(err, 'Could not send the answer.')}`);
    } finally {
      setBusy(false);
    }
    await refresh();
  };

  return (
    <div className="flex h-full min-h-0 flex-col">
      <header className="flex h-14 shrink-0 items-center gap-2 px-4 md:pl-6 md:pr-5">
        <h1 className="truncate text-[15px] font-semibold">Needs you</h1>
        {tasksLoaded && <span className="text-ui text-fg-3">{count}</span>}
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto px-4 pb-12 md:px-6">
        <div className="max-w-[720px]">
          {error && (
            <div className="mb-3">
              <ErrorNote>{error}</ErrorNote>
            </div>
          )}

          {!tasksLoaded ? (
            <p className="text-small text-fg-3">Loading...</p>
          ) : groups.length === 0 ? (
            <div className="flex flex-col items-center px-6 pb-24 pt-[18vh] text-center">
              <p className="text-[16px] font-semibold">Nothing needs you right now</p>
              <p className="mt-1.5 max-w-sm text-small text-fg-2">
                When an agent asks a question or a change is ready to approve, it shows up here.
              </p>
            </div>
          ) : (
            groups.map(({ taskId, requests }) => {
              const task = tasksById.get(taskId)!;
              const repository = task.repositoryId ? repositoryNames.get(task.repositoryId) : null;
              return (
                <section
                  key={taskId}
                  aria-label={`#${task.number} ${task.title}`}
                  className="border-t border-line py-5 first:border-t-0 first:pt-1"
                >
                  <div className="mb-2.5 flex min-w-0 items-center gap-2.5">
                    <StatusIcon glyph={glyphOf(task)} hot />
                    <Link href={`/tasks/${task.id}`} className="flex min-w-0 items-baseline gap-2 hover:underline">
                      <span className="shrink-0 text-ui text-fg-3">#{task.number}</span>
                      <span className="truncate text-[14px] font-semibold">{task.title}</span>
                    </Link>
                    {repository && (
                      <span className="hidden shrink-0 items-center gap-0.5 text-small text-fg-3 sm:flex">
                        <Folder size={13} />
                        {repository}
                      </span>
                    )}
                    <span className="ml-auto shrink-0 text-meta text-fg-3">{relativeTime(requests[0].createdAt)}</span>
                  </div>
                  <div className="flex flex-col gap-2">
                    {requests.map((request) => (
                      <RequestCard
                        key={request.id}
                        request={request}
                        nameOf={nameOf}
                        busy={busy}
                        onAnswer={(r, choice, note) => void answer(r, choice, note)}
                        reviewHref={`/tasks/${task.id}`}
                      />
                    ))}
                  </div>
                </section>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
}
