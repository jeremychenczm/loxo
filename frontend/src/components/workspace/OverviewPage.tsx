'use client';

import Link from 'next/link';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Check, ChevronRight, GitBranch, Plug } from 'lucide-react';
import { PersonAvatar } from '@/components/ui/Avatar';
import { Button, LinkButton } from '@/components/ui/Button';
import { cx } from '@/lib/cx';
import { errorMessage } from '@/lib/error-copy';
import { ROLE_LABELS, sortMembers } from '@/lib/members';
import { relativeTime } from '@/lib/time';
import { confirmDecision, confirmGoal, withdrawGoal } from '@/lib/workspace/api';
import { behindHint, publisherLabel, workFileNote } from '@/lib/workspace/files';
import {
  activeGoal,
  agentLabel,
  authorLabel,
  buildOverview,
  canDecide,
  canPropose,
  changedFolders,
  CLIENT_LABELS,
  hooksSilent,
  inSentence,
  needsYouCount,
  personLabel,
  workNote,
} from '@/lib/workspace/overview';
import type { Connection, Decision, Goal, Project, SharedResource, Work } from '@/lib/workspace/types';
import { ConnectBlock } from './ConnectBlock';
import { DraftGoalDialog, EndWorkDialog, GoalHistoryDialog, WithdrawDecisionDialog } from './Forms';
import { AffectedWorks, AgentFace, FormError, GroupHeading, PathCode, WorkStatusIcon } from './parts';
import { ProjectFrame } from './ProjectFrame';
import { useWorkspace, type ProjectData } from './WorkspaceData';

function Group({ title, count, hot, children }: { title: string; count: number; hot?: boolean; children: ReactNode }) {
  return (
    <section className="border-t border-line pb-4 pt-3.5">
      <GroupHeading title={title} count={count} hot={hot} />
      {children}
    </section>
  );
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <>
      <dt className="text-[13px] text-fg-3">{label}</dt>
      <dd className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">{children}</dd>
    </>
  );
}

function GoalSection({ project, goals }: { project: Project; goals: Goal[] }) {
  const { viewerId, refresh } = useWorkspace();
  const [dialog, setDialog] = useState<'draft' | 'history' | null>(null);
  const goal = activeGoal(goals);
  const draft = goals.filter((g) => g.status === 'draft').sort((a, b) => b.number - a.number)[0];
  const deciding = canDecide(project.role);
  const waitingNote = draft
    ? deciding
      ? `Draft #${draft.number} is waiting for you under Needs you.`
      : `Draft #${draft.number} is waiting for a maintainer to confirm it.`
    : null;
  return (
    <section className="pb-[18px]">
      <div className="flex h-8 items-center justify-between gap-3">
        <h2 className="text-[13px] font-semibold">Goal</h2>
        {goal && (
          <span className="truncate text-[13px] text-fg-3">
            #{goal.number}
            {goal.decidedAt && `, confirmed by ${inSentence(personLabel(goal.decidedBy, viewerId))} ${relativeTime(goal.decidedAt)}`}
          </span>
        )}
      </div>
      {goal ? (
        <p className="max-w-[620px] text-[15px] leading-6">{goal.text}</p>
      ) : (
        <p className="max-w-[620px] text-[15px] leading-6 text-fg-2">
          No goal yet. {waitingNote ?? 'Write down what everyone is working toward, or ask your agent to draft it.'}
        </p>
      )}
      {goal && waitingNote && !deciding && <p className="mt-1.5 text-[13px] text-fg-3">{waitingNote}</p>}
      {goal ? (
        <div className="mt-2 flex gap-4 text-[13px] text-fg-2">
          {canPropose(project.role) && (
            <button type="button" onClick={() => setDialog('draft')} className="hover:text-fg">
              Draft a new version
            </button>
          )}
          {goals.length > 1 && (
            <button type="button" onClick={() => setDialog('history')} className="hover:text-fg">
              History
            </button>
          )}
        </div>
      ) : (
        canPropose(project.role) &&
        !draft && (
          <div className="mt-2.5">
            <Button size="sm" onClick={() => setDialog('draft')}>
              Write the goal
            </Button>
          </div>
        )
      )}
      {dialog === 'draft' && (
        <DraftGoalDialog
          projectId={project.id}
          current={goal}
          onClose={() => setDialog(null)}
          onDone={() => {
            setDialog(null);
            void refresh();
          }}
        />
      )}
      {dialog === 'history' && <GoalHistoryDialog goals={goals} viewerId={viewerId} onClose={() => setDialog(null)} />}
    </section>
  );
}

function DraftCard({ title, when, children }: { title: string; when: string; children: ReactNode }) {
  return (
    <article className="rounded-[14px] border border-[#E2E2E2] px-4 pb-4 pt-3.5 [&+article]:mt-2.5">
      <div className="flex items-center gap-2.5">
        <span aria-hidden className="h-[7px] w-[7px] shrink-0 rounded-full bg-accent" />
        <h3 className="min-w-0 text-ui font-semibold leading-5">{title}</h3>
        <span className="ml-auto shrink-0 text-[12px] text-fg-3">{when}</span>
      </div>
      <div className="ml-[17px]">{children}</div>
    </article>
  );
}

function useAction() {
  const { refresh } = useWorkspace();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async (action: () => Promise<unknown>, fallback: string) => {
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (err) {
      setError(errorMessage(err, fallback));
    } finally {
      setBusy(false);
      void refresh();
    }
  };
  return { busy, error, run };
}

function GoalDraftCard({ project, goal, active }: { project: Project; goal: Goal; active: Goal | null }) {
  const { viewerId } = useWorkspace();
  const { busy, error, run } = useAction();
  return (
    <DraftCard
      title={`${authorLabel(goal, viewerId)} proposed ${active ? 'a new version of the goal' : 'the goal'}`}
      when={relativeTime(goal.createdAt)}
    >
      <blockquote className="mt-2.5 border-l-2 border-line-strong pl-3 text-[15px] leading-[23px]">{goal.text}</blockquote>
      {active && (
        <dl className="mt-3.5 grid grid-cols-[84px_1fr] gap-y-[7px] text-[13.5px] leading-5">
          <Fact label="Replaces">
            <span className="text-fg-2">
              #{active.number} {active.text}
            </span>
          </Fact>
        </dl>
      )}
      <div className="mt-4 flex flex-wrap items-center gap-2">
        <Button
          variant="primary"
          size="sm"
          disabled={busy}
          onClick={() => void run(() => confirmGoal(project.id, goal.id, active?.number ?? 0), 'Could not confirm the goal.')}
        >
          Confirm
        </Button>
        <Button size="sm" disabled={busy} onClick={() => void run(() => withdrawGoal(project.id, goal.id), 'Could not withdraw it.')}>
          Withdraw
        </Button>
      </div>
      {error && (
        <div className="mt-2">
          <FormError>{error}</FormError>
        </div>
      )}
    </DraftCard>
  );
}

function ScopeCodes({ decision }: { decision: Decision }) {
  if (decision.scope === 'team') return <span>Whole team</span>;
  return (
    <>
      {decision.paths.map((path) => (
        <PathCode key={path}>{path}</PathCode>
      ))}
    </>
  );
}

function DecisionDraftCard({ project, decision, decisions }: { project: Project; decision: Decision; decisions: Decision[] }) {
  const { viewerId, refresh } = useWorkspace();
  const { busy, error, run } = useAction();
  const [withdrawing, setWithdrawing] = useState(false);
  const replaced = decision.replaces !== null ? decisions.find((d) => d.number === decision.replaces) : undefined;
  const author = authorLabel(decision, viewerId);
  return (
    <DraftCard title={`${author} proposed decision #${decision.number}`} when={relativeTime(decision.createdAt)}>
      <blockquote className="mt-2.5 border-l-2 border-line-strong pl-3 text-[15px] leading-[23px]">{decision.text}</blockquote>
      <dl className="mt-3.5 grid grid-cols-[84px_1fr] gap-y-[7px] text-[13.5px] leading-5">
        <Fact label="Applies to">
          <ScopeCodes decision={decision} />
        </Fact>
        {replaced && (
          <Fact label="Replaces">
            <span>
              #{replaced.number} {replaced.text}
            </span>
            {replaced.status === 'confirmed' && replaced.decidedAt && (
              <span className="text-[12.5px] text-fg-3">
                in force since {inSentence(personLabel(replaced.decidedBy, viewerId))} confirmed it {relativeTime(replaced.decidedAt)}
              </span>
            )}
          </Fact>
        )}
        {decision.reason && <Fact label="Reason">{decision.reason}</Fact>}
        {decision.proposedByAgent && decision.proposedBy && (
          <Fact label="From">
            <span className="inline-flex items-center gap-1.5">
              <AgentFace connectionId={decision.proposedByAgent.connectionId} label={author} />
              {author}
            </span>
            {decision.proposedInWork && (
              <span className="text-fg-2">
                on <PathCode>{decision.proposedInWork.branch}</PathCode>
                {decision.commit && (
                  <>
                    {' '}
                    at <PathCode>{decision.commit.slice(0, 7)}</PathCode>
                  </>
                )}
              </span>
            )}
          </Fact>
        )}
      </dl>
      <AffectedWorks decision={decision} />
      <div className="mt-4 flex flex-wrap items-center gap-2">
        <Button
          variant="primary"
          size="sm"
          disabled={busy}
          onClick={() => void run(() => confirmDecision(project.id, decision.id), 'Could not confirm the decision.')}
        >
          Confirm
        </Button>
        <Button size="sm" disabled={busy} onClick={() => setWithdrawing(true)}>
          Withdraw
        </Button>
        <span className="ml-2 text-[12.5px] text-fg-3">Agents can propose decisions. Only maintainers can confirm them.</span>
      </div>
      {error && (
        <div className="mt-2">
          <FormError>{error}</FormError>
        </div>
      )}
      {withdrawing && (
        <WithdrawDecisionDialog
          projectId={project.id}
          decision={decision}
          onClose={() => setWithdrawing(false)}
          onDone={() => {
            setWithdrawing(false);
            void refresh();
          }}
        />
      )}
    </DraftCard>
  );
}

function PlanSteps({ work }: { work: Work }) {
  return (
    <ol className="ml-[46px] mt-2 grid gap-px">
      {work.plan.map((step, index) => (
        <li
          key={index}
          className={cx(
            'flex items-center gap-2.5 text-[13px] leading-[21px]',
            step.status === 'done' ? 'text-fg-2' : step.status === 'in_progress' ? 'font-medium text-fg' : 'text-fg-3'
          )}
        >
          <span
            aria-hidden
            className={cx(
              'grid h-[18px] w-[18px] shrink-0 place-items-center rounded-full font-mono text-[10.5px]',
              step.status === 'done'
                ? 'bg-[#B9B9B9] text-white'
                : step.status === 'in_progress'
                  ? 'bg-accent text-white'
                  : 'text-fg-3 shadow-[inset_0_0_0_1.25px_#D6D6D6]'
            )}
          >
            {step.status === 'done' ? <Check size={11} strokeWidth={2.5} /> : index + 1}
          </span>
          <span className="min-w-0">
            {step.text}
            <span className="sr-only">{step.status === 'done' ? ' (done)' : step.status === 'in_progress' ? ' (in progress)' : ''}</span>
          </span>
        </li>
      ))}
    </ol>
  );
}

function ChangedFiles({ work }: { work: Work }) {
  const folders = changedFolders(work.changedPaths?.recent ?? []);
  if (folders.length === 0) return null;
  const shown = folders.slice(0, 3);
  const codes = shown.map((folder, index) => (
    <span key={folder}>
      {index > 0 && (index === shown.length - 1 && folders.length <= 3 ? ' and ' : ', ')}
      <PathCode className="text-[11.5px]">{folder}</PathCode>
    </span>
  ));
  return (
    <p className="ml-[46px] mt-2 text-[12.5px] text-fg-3">
      Changed files in {codes}
      {folders.length > 3 && `, and ${folders.length - 3} more folders`}
    </p>
  );
}

/** The shared file most worth a look among those the work took; a version it is behind on comes first. */
function WorkFiles({ work, project, files }: { work: Work; project: Project; files: SharedResource[] }) {
  const note = workFileNote(files, work.id);
  if (!note) return null;
  const filesPage = `/projects/${project.id}/files`;
  return (
    <p className={cx('ml-[46px] mt-1.5 text-[13px]', note.behind ? 'font-medium text-accent-ink' : 'text-fg-2')}>
      {note.verb}{' '}
      <Link href={`${filesPage}?f=${encodeURIComponent(note.name)}`} className="font-mono text-[12px] text-fg hover:underline">
        {note.name}
      </Link>{' '}
      {note.rest}
      {note.others > 0 && (
        <>
          {' '}
          <Link href={filesPage} className="whitespace-nowrap font-normal text-fg-3 hover:text-fg">
            +{note.others} more
          </Link>
        </>
      )}
    </p>
  );
}

function WorkRow({ work, project, connection }: { work: Work; project: Project; connection: Connection | undefined }) {
  const { viewerId, refresh, data } = useWorkspace();
  const [ending, setEnding] = useState(false);
  const own = work.owner.userId === viewerId;
  const label = agentLabel(work.agent, work.owner, viewerId);
  const silentHooks = hooksSilent(connection);
  const note = workNote(work, { viewerId, hooksSilent: silentHooks });
  return (
    <article id={`work-${work.id}`} className="scroll-mt-4 py-2.5 [&+article]:border-t [&+article]:border-dashed [&+article]:border-line">
      <div className="flex min-w-0 items-center gap-2 text-[13.5px]">
        <WorkStatusIcon status={work.status} hot={note.tone === 'hot'} />
        <AgentFace connectionId={work.agent.connectionId} label={label} dim={work.agent.status === 'revoked'} />
        <b className="truncate font-semibold">{label}</b>
        <span className="inline-flex min-w-0 items-center gap-1 text-[11.5px] text-fg-3">
          <GitBranch size={12} aria-hidden className="shrink-0" />
          <span className="truncate">{work.branch}</span>
        </span>
        <span className="ml-auto shrink-0 text-[12px] text-fg-3">{relativeTime(work.lastActivityAt)}</span>
      </div>
      {work.summary && <p className="ml-[46px] mt-1 text-[15px] leading-[23px]">{work.summary}</p>}
      <p
        className={cx(
          'ml-[46px] mt-1 text-[13px]',
          note.tone === 'hot' ? 'font-medium text-accent-ink' : note.tone === 'idle' ? 'text-fg-3' : 'text-fg-2'
        )}
      >
        {note.text}
        {work.status === 'silent' && silentHooks && (
          <>
            {' '}
            <Link
              href={`/projects/${project.id}/connections?connection=${work.agent.connectionId}`}
              className="font-medium text-accent-ink hover:underline"
            >
              See Connections
            </Link>
          </>
        )}
      </p>
      {work.status === 'working' && work.plan.length > 0 && <PlanSteps work={work} />}
      <WorkFiles work={work} project={project} files={data?.files ?? []} />
      <ChangedFiles work={work} />
      {own && work.status !== 'ended' && (
        <div className="ml-[46px] mt-1.5">
          <button type="button" onClick={() => setEnding(true)} className="text-[12.5px] text-fg-3 hover:text-fg">
            End this work
          </button>
        </div>
      )}
      {ending && (
        <EndWorkDialog
          work={work}
          onClose={() => setEnding(false)}
          onDone={() => {
            setEnding(false);
            void refresh();
          }}
        />
      )}
    </article>
  );
}

function WorkList({ works, project, connections }: { works: Work[]; project: Project; connections: Connection[] }) {
  return (
    <>
      {works.map((work) => (
        <WorkRow key={work.id} work={work} project={project} connection={connections.find((c) => c.id === work.agent.connectionId)} />
      ))}
    </>
  );
}

function People({ data }: { data: ProjectData }) {
  const { viewerId } = useWorkspace();
  const members = sortMembers(data.members);
  return (
    <section>
      <div className="flex h-8 items-center justify-between">
        <h2 className="text-[13px] font-semibold">People</h2>
        <span className="text-[13px] text-fg-3">{members.length}</span>
      </div>
      {members.map((member) => {
        const agents = data.connections.filter((c) => c.owner.userId === member.userId && c.status !== 'revoked');
        const self = member.userId === viewerId;
        return (
          <div key={member.userId} className="flex gap-2.5 py-1.5">
            <PersonAvatar name={member.username} size={28} />
            <div className="min-w-0">
              <b className="block truncate text-[13.5px] font-semibold">{member.username}</b>
              <span className="block text-[12.5px] text-fg-3">
                {self ? `You, ${ROLE_LABELS[member.role].toLowerCase()}` : ROLE_LABELS[member.role]}
              </span>
              {agents.map((agent) => (
                <span key={agent.id} className="mt-[3px] flex items-center gap-1 text-[12.5px] text-fg-2">
                  <AgentFace connectionId={agent.id} label={agentLabel(agent, agent.owner, viewerId)} />
                  <span className="truncate">
                    {CLIENT_LABELS[agent.client]}
                    {agent.name && ` (${agent.name})`}
                    {agent.status === 'paused'
                      ? ', paused'
                      : agent.lastActivityAt
                        ? `, active ${relativeTime(agent.lastActivityAt)}`
                        : ', no activity yet'}
                  </span>
                </span>
              ))}
            </div>
          </div>
        );
      })}
    </section>
  );
}

function DecisionsInForce({ project, decisions }: { project: Project; decisions: Decision[] }) {
  const inForce = decisions.filter((d) => d.status === 'confirmed').sort((a, b) => b.number - a.number);
  const drafts = decisions.filter((d) => d.status === 'draft');
  return (
    <section>
      <div className="flex h-8 items-center justify-between">
        <h2 className="text-[13px] font-semibold">Decisions in force</h2>
        <Link href={`/projects/${project.id}/decisions`} className="text-[13px] text-fg-3 hover:text-fg">
          All
        </Link>
      </div>
      {inForce.length === 0 && <p className="text-[13px] text-fg-3">None yet.</p>}
      {inForce.map((decision) => {
        const replacing = drafts.find((d) => d.replaces === decision.number);
        return (
          <Link
            key={decision.id}
            href={`/projects/${project.id}/decisions?d=${decision.number}`}
            className="grid grid-cols-[26px_1fr] gap-x-1.5 py-1.5 text-[13.5px] leading-5 [&+a]:border-t [&+a]:border-line"
          >
            <span className="font-mono text-[12px] text-fg-3">#{decision.number}</span>
            <span className="min-w-0">{decision.text}</span>
            <span className="col-start-2 truncate text-[12px] text-fg-3">
              {decision.scope === 'team' ? (
                'Whole team'
              ) : (
                <>
                  <PathCode className="text-[11.5px]">{decision.paths[0]}</PathCode>
                  {decision.paths.length > 1 && ` and ${decision.paths.length - 1} more`}
                </>
              )}
            </span>
            {replacing && (
              <span className="col-start-2 text-[12px] font-medium text-accent-ink">Draft #{replacing.number} would replace it</span>
            )}
          </Link>
        );
      })}
    </section>
  );
}

const SHARED_FILES_SHOWN = 5;

function SharedFiles({ project, files }: { project: Project; files: SharedResource[] }) {
  const { viewerId } = useWorkspace();
  return (
    <section>
      <div className="flex h-8 items-center justify-between">
        <h2 className="text-[13px] font-semibold">Shared files</h2>
        <Link href={`/projects/${project.id}/files`} className="text-[13px] text-fg-3 hover:text-fg">
          All
        </Link>
      </div>
      {files.length === 0 && <p className="text-[13px] text-fg-3">None yet.</p>}
      {files.slice(0, SHARED_FILES_SHOWN).map((resource) => {
        const hint = behindHint(resource, viewerId);
        const latest = resource.versions[0];
        return (
          <Link
            key={resource.id}
            href={`/projects/${project.id}/files?f=${encodeURIComponent(resource.name)}`}
            className="block py-1.5 text-[13.5px] leading-5 [&+a]:border-t [&+a]:border-line"
          >
            <span className="flex items-baseline gap-2">
              <code className="min-w-0 truncate font-mono text-[12.5px]">{resource.name}</code>
              <span className="ml-auto shrink-0 font-mono text-[12px] text-fg-2">v{resource.latestVersion}</span>
            </span>
            {hint ? (
              <span className="block text-[12px] font-medium text-accent-ink">{hint}</span>
            ) : (
              latest && (
                <span className="block truncate text-[12px] text-fg-3">
                  {publisherLabel(latest, viewerId)}, {relativeTime(latest.createdAt)}
                </span>
              )
            )}
          </Link>
        );
      })}
    </section>
  );
}

/** Scrolls to the work named in the address; the rows exist only once the project's data has loaded. */
function useWorkAnchor() {
  useEffect(() => {
    const id = window.location.hash.slice(1);
    if (id.startsWith('work-')) document.getElementById(id)?.scrollIntoView({ block: 'start' });
  }, []);
}

function Overview({ project, data }: { project: Project; data: ProjectData }) {
  const { viewerId } = useWorkspace();
  const [showFinished, setShowFinished] = useState(false);
  const groups = useMemo(
    () => buildOverview({ works: data.works, goals: data.goals, decisions: data.decisions, viewerId, role: project.role }),
    [data, viewerId, project.role]
  );
  useWorkAnchor();
  const active = activeGoal(data.goals);
  const needsYou = needsYouCount(groups);
  const anyWork = data.works.length > 0;
  const noAgents = data.connections.every((c) => c.status === 'revoked');

  return (
    <div className="flex min-h-full">
      <div className="min-w-0 flex-1 px-4 pb-9 pt-1 md:pl-6 md:pr-7">
        <GoalSection project={project} goals={data.goals} />

        {needsYou > 0 && (
          <Group title="Needs you" count={needsYou} hot>
            {groups.goalDrafts.map((goal) => (
              <GoalDraftCard key={goal.id} project={project} goal={goal} active={active} />
            ))}
            {groups.decisionDrafts.map((decision) => (
              <DecisionDraftCard key={decision.id} project={project} decision={decision} decisions={data.decisions} />
            ))}
            {groups.needsYou.length > 0 && (groups.goalDrafts.length > 0 || groups.decisionDrafts.length > 0) && <div className="h-1.5" />}
            <WorkList works={groups.needsYou} project={project} connections={data.connections} />
          </Group>
        )}
        {groups.working.length > 0 && (
          <Group title="Working" count={groups.working.length}>
            <WorkList works={groups.working} project={project} connections={data.connections} />
          </Group>
        )}
        {groups.waitingOnOthers.length > 0 && (
          <Group title="Waiting on teammates" count={groups.waitingOnOthers.length}>
            <WorkList works={groups.waitingOnOthers} project={project} connections={data.connections} />
          </Group>
        )}
        {groups.silent.length > 0 && (
          <Group title="Gone quiet" count={groups.silent.length}>
            <WorkList works={groups.silent} project={project} connections={data.connections} />
          </Group>
        )}
        {groups.finished.length > 0 && (
          <section className={cx('border-t border-line pt-3.5', showFinished ? 'pb-4' : 'pb-1.5')}>
            <GroupHeading title="Turn done or ended" count={groups.finished.length}>
              <button
                type="button"
                aria-expanded={showFinished}
                onClick={() => setShowFinished((v) => !v)}
                className="flex items-center gap-1 text-[12.5px] text-fg-3 hover:text-fg-2"
              >
                <ChevronRight size={14} aria-hidden className={cx('transition-transform', showFinished && 'rotate-90')} />
                {showFinished ? 'Hide' : 'Show'}
              </button>
            </GroupHeading>
            {showFinished && <WorkList works={groups.finished} project={project} connections={data.connections} />}
          </section>
        )}

        {noAgents ? (
          <section className="border-t border-line pb-4 pt-3.5">
            <GroupHeading title="Agents" count={0} />
            {canPropose(project.role) ? (
              <>
                <p className="text-ui text-fg-2">
                  No agents yet. Connect yours from your checkout of{' '}
                  <code className="font-mono text-[12.5px] text-fg">{project.repository}</code>:
                </p>
                <ConnectBlock project={project} connections={data.connections} intro={false} />
                <p className="mt-2.5 text-[12.5px] text-fg-3">
                  Teammates join from an invite link on{' '}
                  <Link href={`/projects/${project.id}/members`} className="font-medium text-accent-ink hover:underline">
                    Members
                  </Link>
                  , then connect their own agents.
                </p>
              </>
            ) : (
              <p className="text-ui text-fg-2">No agents yet. Members with write access connect their agents from Connections.</p>
            )}
          </section>
        ) : (
          !anyWork && (
            <section className="border-t border-line pb-4 pt-3.5">
              <p className="text-ui text-fg-2">
                No work yet. When a connected agent starts on a branch, its work shows up here.
              </p>
            </section>
          )
        )}
      </div>

      <aside className="hidden w-[300px] shrink-0 flex-col gap-[18px] border-l border-line px-5 pb-6 pt-1 lg:flex">
        <People data={data} />
        <DecisionsInForce project={project} decisions={data.decisions} />
        <SharedFiles project={project} files={data.files} />
      </aside>
    </div>
  );
}

export function OverviewPage() {
  return (
    <ProjectFrame
      tab="overview"
      title="Overview"
      action={(project) =>
        canPropose(project.role) && (
          <LinkButton href={`/projects/${project.id}/connections`} variant="primary" size="sm" icon={<Plug size={15} />}>
            Connect an agent
          </LinkButton>
        )
      }
    >
      {(project, data) => <Overview project={project} data={data} />}
    </ProjectFrame>
  );
}
