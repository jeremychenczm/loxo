'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import { ChevronLeft, ChevronRight, UserPlus } from 'lucide-react';
import { useShellData } from '@/components/shell/ShellData';
import { AgentAvatar, PersonAvatar } from '@/components/ui/Avatar';
import { LinkButton } from '@/components/ui/Button';
import { Tag } from '@/components/ui/Chip';
import { activityOf, type AgentActivity } from '@/lib/agent-activity';
import { RUNTIME_LABELS } from '@/lib/agents';
import { cx } from '@/lib/cx';
import { usePageTitle } from '@/lib/page-title';
import { fetchRuns, type Run } from '@/lib/runs';
import { useAuthStore } from '@/store/auth';
import { AgentPane } from './AgentPane';

const POLL_MS = 10_000;

/** Running and queued runs across all agents, refreshed while the tab is visible. */
function useLiveRuns(): Run[] {
  const [live, setLive] = useState<Run[]>([]);
  useEffect(() => {
    let current = true;
    const load = () =>
      Promise.all([fetchRuns({ status: 'running' }), fetchRuns({ status: 'queued' })]).then(
        ([running, queued]) => current && setLive([...running.runs, ...queued.runs]),
        () => undefined
      );
    void load();
    const timer = window.setInterval(() => document.visibilityState === 'visible' && void load(), POLL_MS);
    return () => {
      current = false;
      window.clearInterval(timer);
    };
  }, []);
  return live;
}

function ActivityText({ activity, titleOf }: { activity: AgentActivity; titleOf: (taskId: string | null) => string }) {
  if (activity.kind === 'idle') return <span className="text-fg-3">Idle</span>;
  const lead = { working: 'Working on', queued: 'Queued for', waiting: 'Waiting on you:' }[activity.kind];
  return (
    <span className="flex min-w-0 items-center gap-2">
      <span className={cx('h-1.5 w-1.5 shrink-0 rounded-full', activity.kind === 'queued' ? 'bg-fg-3' : 'bg-accent')} />
      <span className="min-w-0 truncate">
        <span className={activity.kind === 'queued' ? 'text-fg-2' : 'text-accent-ink'}>{lead}</span>{' '}
        <span className="font-medium text-fg">{titleOf(activity.taskId)}</span>
      </span>
    </span>
  );
}

/** The people-and-agents page; with an agent id it also shows that agent's details. */
export function AgentsPage({ selectedId }: { selectedId?: string }) {
  const { agents, tasks, tasksLoaded, needsYou } = useShellData();
  const user = useAuthStore((s) => s.user);
  const live = useLiveRuns();
  const ownerName = user?.username ?? 'You';

  const selected = selectedId ? agents.find((a) => a.id === selectedId) : agents[0];
  const titleOf = (taskId: string | null) => (taskId && tasks.find((t) => t.id === taskId)?.title) || 'a task';
  const count = `1 person, ${agents.length} ${agents.length === 1 ? 'agent' : 'agents'}`;
  usePageTitle(!selectedId ? 'People and agents' : (selected?.name ?? (tasksLoaded ? 'Agent not found' : null)));

  return (
    <div className="flex h-full min-h-0 flex-col">
      <header className="flex h-14 shrink-0 items-center gap-2 px-4 md:pl-6 md:pr-5">
        {selectedId && (
          <Link
            href="/agents"
            aria-label="People and agents"
            className="-ml-1 grid h-8 w-8 place-items-center rounded-lg text-fg-2 hover:bg-chip xl:hidden"
          >
            <ChevronLeft size={18} />
          </Link>
        )}
        <h1 className={cx('truncate text-[15px] font-semibold', selectedId && 'hidden sm:block xl:block')}>People and agents</h1>
        {tasksLoaded && (
          <span className={cx('hidden whitespace-nowrap text-ui text-fg-3', selectedId ? 'xl:inline' : 'sm:inline')}>
            {count}
          </span>
        )}
        <LinkButton href="/agents/new" variant="primary" icon={<UserPlus size={15} />} className="ml-auto">
          New agent
        </LinkButton>
      </header>

      <div className="flex min-h-0 flex-1">
        <div className={cx('min-h-0 flex-1 overflow-y-auto px-3 pb-10 md:px-5', selectedId && 'hidden xl:block')}>
          <section aria-label={ownerName} className="max-w-[760px]">
            <div className="flex items-center gap-3 px-3 py-2.5">
              <PersonAvatar name={ownerName} size={32} />
              <div className="min-w-0">
                <p className="truncate text-[14px] font-semibold">
                  {ownerName} <span className="font-normal text-fg-3">(you)</span>
                </p>
                <p className="text-small text-fg-3">Owner</p>
              </div>
            </div>
            <ul className="ml-0 sm:ml-8">
              {agents.map((agent) => {
                const active = agent.id === selected?.id && !!selectedId;
                // Without a selection the wide layout still shows the first agent beside the list.
                const shownByDefault = !selectedId && agent.id === selected?.id;
                return (
                  <li key={agent.id}>
                    <Link
                      href={`/agents/${agent.id}`}
                      aria-current={active ? 'page' : undefined}
                      className={cx(
                        'flex min-h-[46px] items-center gap-3 rounded-[10px] px-3 py-2 transition-colors',
                        active ? 'bg-sel' : shownByDefault ? 'hover:bg-side xl:bg-sel' : 'hover:bg-side'
                      )}
                    >
                      <AgentAvatar agentId={agent.id} name={agent.name} size={28} />
                      <span className="flex min-w-0 flex-1 flex-col gap-0.5 sm:flex-row sm:items-center sm:gap-3">
                        <span className="flex min-w-0 items-center gap-2">
                          <span className="truncate text-[14px] font-semibold">{agent.name}</span>
                          <Tag className="shrink-0">{RUNTIME_LABELS[agent.runtime]}</Tag>
                        </span>
                        <span className="min-w-0 text-small sm:flex-1">
                          <ActivityText activity={activityOf(agent.id, live, tasks, needsYou)} titleOf={titleOf} />
                        </span>
                      </span>
                      <ChevronRight size={15} className="shrink-0 text-fg-3" />
                    </Link>
                  </li>
                );
              })}
            </ul>
            {tasksLoaded && agents.length === 0 && (
              <div className="ml-0 rounded-[10px] bg-side px-4 py-5 sm:ml-8">
                <p className="text-[14px] font-medium">No agents yet</p>
                <p className="mt-1 text-small text-fg-2">An agent is a coding tool Loxo runs for you. Add one to start a task.</p>
                <LinkButton href="/agents/new" variant="primary" icon={<UserPlus size={15} />} className="mt-3">
                  New agent
                </LinkButton>
              </div>
            )}
          </section>
        </div>

        {selected ? (
          <AgentPane
            key={selected.id}
            agent={selected}
            liveRuns={live}
            tasks={tasks}
            needsYou={needsYou}
            ownerName={ownerName}
            className={cx(
              'min-h-0 w-full px-5 pb-8 pt-1 xl:w-[340px] xl:shrink-0 xl:border-l xl:border-line',
              selectedId ? 'flex max-xl:mx-auto max-xl:max-w-[560px]' : 'hidden xl:flex'
            )}
          />
        ) : (
          selectedId &&
          tasksLoaded && (
            <div className="flex flex-1 flex-col items-center justify-center px-6 pb-24 text-center">
              <p className="text-[16px] font-semibold">This agent does not exist</p>
              <Link href="/agents" className="mt-2 text-small text-accent-ink hover:underline">
                Back to people and agents
              </Link>
            </div>
          )
        )}
      </div>
    </div>
  );
}
