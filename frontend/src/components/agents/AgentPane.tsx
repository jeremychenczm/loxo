'use client';

import Link from 'next/link';
import { useEffect, useState, type ReactNode } from 'react';
import { Settings } from 'lucide-react';
import { AgentAvatar, PersonAvatar } from '@/components/ui/Avatar';
import { LinkButton } from '@/components/ui/Button';
import { CheckList } from '@/components/ui/CheckList';
import { activityOf, placeOf, recentWorkOf, weekOf, workTime, type AgentActivity, type RecentWork } from '@/lib/agent-activity';
import { abilitiesOf, readinessOf } from '@/lib/agent-checks';
import { fetchDiagnostics, type Agent, type Diagnostics } from '@/lib/agents';
import { cx } from '@/lib/cx';
import { fetchProviders, type ProviderView } from '@/lib/providers';
import { fetchRuns, type Run } from '@/lib/runs';
import { fetchTasks } from '@/lib/tasks';
import { relativeTime } from '@/lib/time';
import { formatDuration } from '@/lib/timeline';

function Prop({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex min-h-9 items-center text-[13.5px]">
      <span className="w-24 shrink-0 text-small text-fg-2">{label}</span>
      <div className="flex min-w-0 flex-1 items-center gap-2">{children}</div>
    </div>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section aria-label={title} className="border-t border-line pt-3">
      <h2 className="mb-1.5 text-small font-semibold">{title}</h2>
      {children}
    </section>
  );
}

const OUTCOME: Record<Run['status'], string> = {
  queued: 'Queued',
  running: 'Working',
  succeeded: 'Done',
  failed: 'Failed',
  cancelled: 'Stopped',
  interrupted: 'Interrupted',
};

function WorkLine({ work, titleOf }: { work: RecentWork; titleOf: (taskId: string | null) => string }) {
  const live = work.status === 'running' || work.status === 'queued';
  return (
    <li className="py-1.5">
      {work.taskId ? (
        <Link href={`/tasks/${work.taskId}`} className="block truncate text-[13.5px] hover:underline">
          {titleOf(work.taskId)}
        </Link>
      ) : (
        <span className="block truncate text-[13.5px] text-fg-2">Not on a task</span>
      )}
      <span className={cx('text-meta', work.status === 'failed' ? 'text-danger' : 'text-fg-3')}>
        {OUTCOME[work.status]}
        {work.turns > 1 && ` · ${work.turns} turns`}
        {!live && work.ms > 0 && ` · ${formatDuration(work.ms)}`}
        {' · '}
        {live ? `started ${relativeTime(work.at)}` : relativeTime(work.at)}
      </span>
    </li>
  );
}

/** Live activity, shown as a tinted card at the top of the pane. */
function ActivityCard({ activity, titleOf }: { activity: AgentActivity; titleOf: (taskId: string | null) => string }) {
  if (activity.kind === 'idle') return null;
  const head =
    activity.kind === 'working'
      ? activity.since
        ? `Working for ${workTime(Date.now() - Date.parse(activity.since))}`
        : 'Working'
      : activity.kind === 'queued'
        ? 'Queued to start'
        : 'Waiting on you';
  return (
    <div className={cx('rounded-[10px] px-3 py-2.5', activity.kind === 'queued' ? 'bg-side' : 'bg-accent-wash')}>
      <p
        className={cx(
          'flex items-center gap-2 text-small font-medium',
          activity.kind === 'queued' ? 'text-fg-2' : 'text-accent-ink'
        )}
      >
        <span className={cx('h-1.5 w-1.5 rounded-full', activity.kind === 'queued' ? 'bg-fg-3' : 'bg-accent')} />
        {head}
      </p>
      {activity.taskId && (
        <Link href={`/tasks/${activity.taskId}`} className="mt-0.5 block truncate text-[13.5px] text-fg hover:underline">
          {titleOf(activity.taskId)}
        </Link>
      )}
    </div>
  );
}

export function AgentPane({
  agent,
  liveRuns,
  tasks,
  needsYou,
  ownerName,
  className,
}: {
  agent: Agent;
  liveRuns: Run[];
  tasks: ReadonlyArray<{ id: string; title: string; leadAgentId: string | null }>;
  needsYou: { has(taskId: string): boolean };
  ownerName: string;
  className?: string;
}) {
  const [runs, setRuns] = useState<Run[] | null>(null);
  const [diagnostics, setDiagnostics] = useState<Diagnostics | null>(null);
  const [providers, setProviders] = useState<ProviderView[]>([]);
  const [cancelledTitles, setCancelledTitles] = useState<Map<string, string>>(new Map());

  useEffect(() => {
    let current = true;
    setRuns(null);
    setDiagnostics(null);
    fetchRuns({ agentId: agent.id }).then(
      ({ runs: all }) => current && setRuns(all),
      () => current && setRuns([])
    );
    fetchDiagnostics(agent.id).then(
      (d) => current && setDiagnostics(d),
      () => undefined
    );
    return () => {
      current = false;
    };
  }, [agent.id, agent.providerId]);

  useEffect(() => {
    fetchProviders().then(setProviders, () => setProviders([]));
    // The shell leaves cancelled tasks out, but past runs still point at them.
    fetchTasks({ status: 'cancelled' }).then(
      ({ tasks: cancelled }) => setCancelledTitles(new Map(cancelled.map((t) => [t.id, t.title]))),
      () => undefined
    );
  }, []);

  const titleOf = (taskId: string | null) =>
    (taskId && (tasks.find((t) => t.id === taskId)?.title ?? cancelledTitles.get(taskId))) || 'A task';
  const activity = activityOf(agent.id, liveRuns, tasks, needsYou);
  const provider = providers.find((p) => p.id === agent.providerId) ?? null;
  const week = runs ? weekOf(runs, Date.now()) : null;
  const recent = runs ? recentWorkOf(runs, 5, Date.now()) : [];
  const abilities = abilitiesOf(agent.runtime, agent.permissionLevel);

  return (
    <aside aria-label={`${agent.name} details`} className={cx('flex-col gap-4 overflow-y-auto', className)}>
      <div className="flex items-center gap-3">
        <AgentAvatar agentId={agent.id} name={agent.name} size={44} />
        <div className="min-w-0">
          <h2 className="truncate text-[16px] font-semibold">{agent.name}</h2>
          <p className="truncate text-small text-fg-3">{placeOf(agent.runtime)}</p>
        </div>
      </div>

      <ActivityCard activity={activity} titleOf={titleOf} />

      <div className="border-t border-line pt-1.5">
        <Prop label="Owner">
          <PersonAvatar name={ownerName} size={20} />
          <span className="truncate">{ownerName}</span>
        </Prop>
        <Prop label="Provider">
          {provider ? <span className="truncate">{provider.name}</span> : <span className="text-fg-3">None</span>}
        </Prop>
        <Prop label="Model">
          <span className="truncate">{agent.model ?? <span className="text-fg-3">Default</span>}</span>
        </Prop>
        <Prop label="This week">
          {week === null ? (
            <span className="text-fg-3">...</span>
          ) : week.tasks === 0 ? (
            <span className="text-fg-3">No work yet</span>
          ) : (
            <span>
              {week.tasks} {week.tasks === 1 ? 'task' : 'tasks'}, {workTime(week.ms)} of work
            </span>
          )}
        </Prop>
      </div>

      {agent.description && (
        <Section title="About">
          <p className="whitespace-pre-wrap text-[13.5px] leading-5 text-fg-2">{agent.description}</p>
        </Section>
      )}

      <Section title="Can">
        <CheckList items={abilities.can.map((text) => ({ tone: 'ok' as const, text }))} />
      </Section>
      <Section title="Can't">
        <CheckList items={abilities.cannot.map((text) => ({ tone: 'off' as const, text }))} />
      </Section>

      <Section title="Ready to work">
        {diagnostics ? (
          <CheckList items={readinessOf(agent.runtime, diagnostics, provider?.name)} />
        ) : (
          <p className="py-1 text-small text-fg-3">Checking...</p>
        )}
      </Section>

      <Section title="Recent work">
        {runs === null ? (
          <p className="py-1 text-small text-fg-3">Loading...</p>
        ) : recent.length === 0 ? (
          <p className="py-1 text-small text-fg-3">Nothing yet. Add this agent to a task to put it to work.</p>
        ) : (
          <ul>
            {recent.map((work) => (
              <WorkLine key={work.taskId ?? 'none'} work={work} titleOf={titleOf} />
            ))}
          </ul>
        )}
      </Section>

      <div className="pt-1">
        <LinkButton href={`/agents/${agent.id}/settings`} icon={<Settings size={15} />}>
          Settings
        </LinkButton>
      </div>
    </aside>
  );
}
