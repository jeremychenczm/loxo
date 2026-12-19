'use client';

import { useState, type ReactNode } from 'react';
import { Ban, Check, ChevronDown, CircleAlert, FileText, GitMerge, Info, Lock, Pause, X } from 'lucide-react';
import { AgentAvatar, PersonAvatar } from '@/components/ui/Avatar';
import { Button } from '@/components/ui/Button';
import { Tag } from '@/components/ui/Chip';
import { Textarea } from '@/components/ui/Field';
import { Dot, StatusIcon } from '@/components/ui/StatusIcon';
import { glyphOf } from '@/lib/board';
import { cx } from '@/lib/cx';
import type { HumanRequest } from '@/lib/human-requests';
import { choiceCopy, decisionText, noteFor, requestCopy } from '@/lib/request-copy';
import type { Run } from '@/lib/runs';
import { reviewDecisionOf, type Approval, type Task, type Turn } from '@/lib/tasks';
import { clockTime } from '@/lib/time';
import { formatDuration, runActivity, type Timeline, type TimelineEntry } from '@/lib/timeline';
import type { TaskWorkspace } from '@/lib/workspaces';
import type { WorkshopPackage, WorkshopPhase, WorkshopView } from '@/lib/workshop';
import { RichText } from './RichText';

export type NameOf = (agentId: string | null) => string;

export interface TimelineActions {
  busy: boolean;
  onAnswer: (request: HumanRequest, choice: string, note?: string) => void;
  onReconcile: () => void;
  onOpenDiff: (packageKey?: string) => void;
  /** Present while the brief can still change. */
  onSaveBrief?: (brief: string) => void;
}

function Time({ iso }: { iso: string }) {
  return (
    <time dateTime={iso} title={new Date(iso).toLocaleString()} className="text-[12.5px] text-fg-3">
      {clockTime(iso)}
    </time>
  );
}

function Message({
  avatar,
  name,
  tags,
  at,
  actions,
  children,
}: {
  avatar: ReactNode;
  name: string;
  tags?: ReactNode;
  at: string;
  actions?: ReactNode;
  children: ReactNode;
}) {
  return (
    <article className="group flex gap-3">
      <div className="pt-0.5">{avatar}</div>
      <div className="min-w-0 flex-1">
        <header className="flex flex-wrap items-baseline gap-x-2 text-ui leading-7">
          <span className="font-semibold">{name}</span>
          {tags}
          <Time iso={at} />
          {actions && <span className="ml-auto self-center">{actions}</span>}
        </header>
        <div className="mt-0.5 text-[15px] leading-6">{children}</div>
      </div>
    </article>
  );
}

function EventLine({ icon, children }: { icon: ReactNode; children: ReactNode }) {
  return (
    <div className="flex items-start gap-2 pl-10 text-small leading-5 text-fg-3">
      <span className="flex h-5 w-3.5 shrink-0 items-center justify-center">{icon}</span>
      <div className="min-w-0 flex-1">{children}</div>
    </div>
  );
}

const Actor = ({ children }: { children: ReactNode }) => <span className="font-medium text-fg-2">{children}</span>;

const PHASE_EVENT: Record<WorkshopPhase, string> = {
  brief: 'started the workshop',
  explore: 'asked the crew to explore the repo',
  plan: 'asked the lead for a plan',
  plan_review: 'sent the plan for review',
  build: 'started the build',
  check: 'started the checks',
  verify: 'sent the build for verification',
  triage: 'started sorting the findings',
  fix: 'started fixing findings',
  sign_off: 'asked the crew to sign off',
  approval: 'asked for your approval',
  merge: 'started the merge',
  done: 'merged it',
  stopped: 'stopped the workshop',
};

function PhaseEvent({ phase, cycle, at }: { phase: WorkshopPhase; cycle: number; at: string }) {
  const icon =
    phase === 'done' ? (
      <GitMerge size={14} className="text-accent-ink" />
    ) : phase === 'stopped' ? (
      <Ban size={14} />
    ) : (
      <StatusIcon glyph={glyphOf({ playbook: 'build', status: 'in_progress', phase })} size={14} />
    );
  return (
    <EventLine icon={icon}>
      <Actor>Loxo</Actor> {PHASE_EVENT[phase]}
      {cycle > 0 && phase === 'fix' ? ` (round ${cycle + 1})` : ''} · <Time iso={at} />
    </EventLine>
  );
}

const RUN_STATUS: Record<Run['status'], { label: string; icon: ReactNode; tone?: string }> = {
  succeeded: { label: 'Done', icon: <Check size={14} /> },
  failed: { label: 'Failed', icon: <X size={14} />, tone: 'text-danger' },
  interrupted: { label: 'Interrupted', icon: <Pause size={14} />, tone: 'text-danger' },
  cancelled: { label: 'Stopped', icon: <Ban size={13} /> },
  running: { label: 'Working', icon: <Dot className="animate-pulse" /> },
  queued: { label: 'Queued', icon: <Dot on={false} /> },
};

function RunRow({ run, nameOf, now }: { run: Run; nameOf: NameOf; now: number }) {
  const [open, setOpen] = useState(false);
  const live = run.status === 'running' || run.status === 'queued';
  const activity = runActivity(run);
  const started = run.startedAt ? Date.parse(run.startedAt) : null;
  const ended = run.finishedAt ? Date.parse(run.finishedAt) : now;
  const took = started !== null ? formatDuration(ended - started) : null;
  const status = RUN_STATUS[run.status];
  const name = run.agentId ? nameOf(run.agentId) : run.agentName;
  return (
    <div className="ml-10 rounded-xl bg-[#F7F7F7]">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="flex w-full min-w-0 items-center gap-2.5 rounded-xl px-3.5 py-[9px] text-left text-[13.5px]"
      >
        {run.agentId ? <AgentAvatar agentId={run.agentId} name={name} size={24} /> : <PersonAvatar name={name} size={24} />}
        <span className="shrink-0 font-semibold">{name}</span>
        <span className="min-w-0 truncate text-fg-2">
          {live ? activity.doing : activity.done}
          {took && (live ? ` · ${took}` : ` for ${took}`)}
        </span>
        <span className={cx('hidden shrink-0 items-center gap-1 text-fg-3 sm:flex', status.tone)}>
          {status.icon}
          {status.label}
        </span>
        <span className="ml-auto hidden shrink-0 sm:inline">{run.finishedAt && <Time iso={run.finishedAt} />}</span>
        <ChevronDown size={15} className={cx('ml-auto shrink-0 text-fg-3 transition-transform sm:ml-0', open && 'rotate-180')} />
      </button>
      {open && (
        <div className="border-t border-[#EDEDED] px-3.5 pb-3 pt-2.5">
          {run.error && <p className="mb-2 whitespace-pre-wrap break-words text-small text-danger">{run.error}</p>}
          {run.output ? (
            <pre className="max-h-80 overflow-auto whitespace-pre-wrap break-words font-mono text-[12.5px] leading-5 text-fg">
              {run.output}
            </pre>
          ) : (
            !run.error && <p className="text-small text-fg-3">{live ? 'No output yet.' : 'No output.'}</p>
          )}
        </div>
      )}
    </div>
  );
}

function CardFrame({ icon, title, children }: { icon: ReactNode; title: string; children: ReactNode }) {
  return (
    <section aria-label={title} className="ml-10 rounded-[14px] border border-[#E5E5E5] bg-white px-4 py-3.5">
      <div className="flex items-start gap-2.5">
        <span className="flex h-5 shrink-0 items-center">{icon}</span>
        <div className="min-w-0 flex-1">
          <h3 className="text-ui font-semibold leading-5">{title}</h3>
          {children}
        </div>
      </div>
    </section>
  );
}

function RequestCard({ request, nameOf, actions }: { request: HumanRequest; nameOf: NameOf; actions: TimelineActions }) {
  const [noting, setNoting] = useState<string | null>(null);
  const [note, setNote] = useState('');
  const copy = requestCopy(request, nameOf);
  const freeText = request.choices.length === 0;

  const choose = (choice: string) => {
    if (choice === 'discard' && !window.confirm('Put the worktree back the way the run found it, then run again?')) return;
    if (noteFor(choice) === 'required') {
      setNoting(choice);
      return;
    }
    actions.onAnswer(request, choice);
  };

  const send = () => {
    const text = note.trim();
    if (!text) return;
    actions.onAnswer(request, freeText ? text : noting!, freeText ? undefined : text);
    setNote('');
    setNoting(null);
  };

  return (
    <CardFrame icon={<Dot />} title={copy.title}>
      {copy.detail && <p className="mt-1 text-small leading-5 text-fg-2">{copy.detail}</p>}
      {copy.quote && (
        <blockquote className="mt-2 whitespace-pre-wrap break-words border-l-2 border-line-strong pl-3 text-[14px] leading-[22px]">
          {copy.quote}
        </blockquote>
      )}
      {copy.command && (
        <pre className="mt-2 overflow-x-auto rounded-[10px] bg-side px-3 py-2 font-mono text-[12.5px]">$ {copy.command}</pre>
      )}
      {copy.lines.length > 0 && (
        <ul className="mt-2 flex flex-col gap-0.5 text-small text-fg-2">
          {copy.lines.map((line) => (
            <li key={line} className="break-words">
              {line}
            </li>
          ))}
        </ul>
      )}
      {request.expiresAt && copy.timeout && (
        <p className="mt-2 text-meta text-fg-3">
          If nobody answers by {clockTime(request.expiresAt)}, it {copy.timeout}.
        </p>
      )}
      {freeText || noting ? (
        <div className="mt-3 flex flex-col gap-2">
          <Textarea
            value={note}
            onChange={(e) => setNote(e.target.value)}
            rows={2}
            autoFocus
            aria-label={freeText ? 'Your answer' : 'What should change'}
            placeholder={freeText ? 'Your answer' : 'What should change?'}
          />
          <div className="flex gap-2">
            <Button variant="primary" size="sm" disabled={actions.busy || !note.trim()} onClick={send}>
              {freeText ? 'Answer' : choiceCopy(noting!, nameOf).label}
            </Button>
            {noting && (
              <Button size="sm" variant="ghost" onClick={() => setNoting(null)}>
                Cancel
              </Button>
            )}
          </div>
        </div>
      ) : (
        <div className="mt-3 flex flex-wrap gap-2">
          {request.choices.map((choice) => {
            const choiceText = choiceCopy(choice, nameOf);
            return (
              <Button
                key={choice}
                size="sm"
                variant={choiceText.tone}
                title={choiceText.hint}
                disabled={actions.busy}
                onClick={() => choose(choice)}
              >
                {choiceText.label}
              </Button>
            );
          })}
        </div>
      )}
    </CardFrame>
  );
}

const PACKAGE_STATUS: Record<string, { label: string; tone: string }> = {
  pending: { label: 'Not started', tone: 'text-fg-3' },
  branched: { label: 'In progress', tone: 'text-fg-2' },
  built: { label: 'Built', tone: 'text-fg-2' },
  conflicted: { label: 'Conflict', tone: 'text-danger' },
  resolving: { label: 'Resolving', tone: 'text-fg-2' },
  integrated: { label: 'Merged in', tone: 'text-accent-ink' },
  skipped: { label: 'Skipped', tone: 'text-fg-3' },
};

function PackageRow({
  index,
  pkg,
  nameOf,
  onOpenDiff,
}: {
  index: number;
  pkg: WorkshopPackage;
  nameOf: NameOf;
  onOpenDiff: () => void;
}) {
  const status = PACKAGE_STATUS[pkg.status] ?? { label: pkg.status, tone: 'text-fg-2' };
  return (
    <div className="flex gap-3 border-t border-line px-4 py-3">
      <span className="mt-px grid h-[22px] w-[22px] shrink-0 place-items-center rounded-full bg-chip text-meta font-semibold text-fg-2">
        {index}
      </span>
      <div className="min-w-0 flex-1">
        <p className={cx('text-[14.5px] font-medium leading-[22px]', pkg.status === 'skipped' && 'text-fg-3 line-through')}>
          {pkg.title}
        </p>
        <div className="mt-1 flex flex-wrap items-center gap-x-[7px] gap-y-1 text-small text-fg-2">
          {pkg.ownerAgentId && <AgentAvatar agentId={pkg.ownerAgentId} name={nameOf(pkg.ownerAgentId)} size={22} />}
          <span>{nameOf(pkg.ownerAgentId)}</span>
          {pkg.area && (
            <>
              <span className="text-fg-3">·</span>
              {/\s/.test(pkg.area.trim()) ? (
                <span>{pkg.area}</span>
              ) : (
                <code className="rounded-md bg-chip px-1.5 py-px font-mono text-meta text-fg">{pkg.area}</code>
              )}
            </>
          )}
          {pkg.dependsOn.length > 0 && <span className="text-fg-3">after {pkg.dependsOn.join(', ')}</span>}
        </div>
      </div>
      <div className="flex shrink-0 flex-col items-end gap-1 text-meta">
        <span className={status.tone}>{status.label}</span>
        {pkg.startCommit && pkg.headCommit && (
          <button type="button" onClick={onOpenDiff} className="text-fg-3 underline-offset-2 hover:text-fg hover:underline">
            Changes
          </button>
        )}
      </div>
    </div>
  );
}

function PlanCard({
  workshop,
  nameOf,
  onOpenDiff,
}: {
  workshop: WorkshopView;
  nameOf: NameOf;
  onOpenDiff: (packageKey?: string) => void;
}) {
  const plan = workshop.plan!;
  // Fix rounds add packages of their own (cycle 1 and up); the plan is only what was planned.
  const planned = workshop.packages.filter((p) => p.cycle === 0);
  const parts = planned.length;
  return (
    <section aria-label="Plan" className="ml-10 overflow-hidden rounded-[14px] border border-[#E5E5E5]">
      <div className="flex items-center gap-2 bg-side px-4 py-[11px]">
        <FileText size={15} className="text-fg-2" aria-hidden />
        <h3 className="text-[13.5px] font-semibold">Plan</h3>
        <span className="text-[12.5px] text-fg-3">
          {parts > 0 && `${parts} ${parts === 1 ? 'part' : 'parts'} · `}version {plan.version}
        </span>
      </div>
      {plan.summary && <RichText source={plan.summary} className="border-t border-line px-4 py-3 text-ui leading-[22px]" />}
      {planned.map((pkg, i) => (
        <PackageRow key={pkg.key} index={i + 1} pkg={pkg} nameOf={nameOf} onOpenDiff={() => onOpenDiff(pkg.key)} />
      ))}
      {(plan.integration || plan.verification) && (
        <div className="flex flex-col gap-1.5 border-t border-line px-4 py-[11px] text-small leading-5 text-fg-2">
          {plan.integration && (
            <p className="flex gap-2">
              <GitMerge size={14} className="mt-[3px] shrink-0 text-fg-3" aria-hidden />
              {plan.integration}
            </p>
          )}
          {plan.verification && (
            <p className="flex gap-2">
              <Check size={14} className="mt-[3px] shrink-0 text-fg-3" aria-hidden />
              {plan.verification}
            </p>
          )}
        </div>
      )}
    </section>
  );
}

function Brief({ task, userName, onSave }: { task: Task; userName: string; onSave?: (brief: string) => void }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(task.brief);
  return (
    <Message
      avatar={<PersonAvatar name={userName} />}
      name={userName}
      at={task.createdAt}
      actions={
        onSave &&
        !editing && (
          <button
            type="button"
            onClick={() => {
              setDraft(task.brief);
              setEditing(true);
            }}
            className="rounded-md px-1.5 text-meta text-fg-3 opacity-0 hover:bg-chip hover:text-fg focus-visible:opacity-100 group-hover:opacity-100"
          >
            Edit
          </button>
        )
      }
    >
      {editing ? (
        <div className="flex flex-col gap-2">
          <Textarea value={draft} onChange={(e) => setDraft(e.target.value)} rows={4} autoFocus aria-label="Brief" />
          <div className="flex gap-2">
            <Button
              size="sm"
              variant="primary"
              disabled={!draft.trim()}
              onClick={() => {
                onSave?.(draft.trim());
                setEditing(false);
              }}
            >
              Save
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setEditing(false)}>
              Cancel
            </Button>
          </div>
        </div>
      ) : (
        <RichText source={task.brief} />
      )}
    </Message>
  );
}

const VERDICT_TAG: Record<string, string> = { approved: 'Approved', changes_requested: 'Changes requested' };

function TurnEntry({ turn, userName, nameOf }: { turn: Turn; userName: string; nameOf: NameOf }) {
  if (turn.kind === 'system') {
    return (
      <EventLine icon={<Info size={14} />}>
        <span className="whitespace-pre-wrap break-words">{turn.content}</span> · <Time iso={turn.createdAt} />
      </EventLine>
    );
  }
  if (turn.kind === 'human') {
    return (
      <Message avatar={<PersonAvatar name={userName} />} name={userName} at={turn.createdAt}>
        <RichText source={turn.content} />
      </Message>
    );
  }
  const name = nameOf(turn.agentId);
  const verdict = reviewDecisionOf(turn);
  return (
    <Message
      avatar={turn.agentId ? <AgentAvatar agentId={turn.agentId} name={name} /> : <PersonAvatar name={name} />}
      name={name}
      tags={
        <>
          <Tag>Agent</Tag>
          {verdict && <Tag className={verdict === 'approved' ? 'text-accent-ink' : 'text-danger'}>{VERDICT_TAG[verdict]}</Tag>}
        </>
      }
      at={turn.createdAt}
    >
      <RichText source={turn.content} />
    </Message>
  );
}

function DecisionEntry({ request, userName, nameOf }: { request: HumanRequest; userName: string; nameOf: NameOf }) {
  const { byYou, text } = decisionText(request, nameOf);
  const said = request.kind === 'input' ? request.answer?.choice : request.answer?.note;
  return (
    <EventLine icon={byYou ? <Check size={14} /> : <CircleAlert size={14} />}>
      {byYou && <Actor>{userName}</Actor>} {text} · <Time iso={request.answeredAt ?? request.createdAt} />
      {said && <p className="mt-0.5 whitespace-pre-wrap break-words text-fg-2">&ldquo;{said}&rdquo;</p>}
    </EventLine>
  );
}

function VerdictEntry({ approval, userName }: { approval: Approval; userName: string }) {
  const approved = approval.decision === 'approved';
  return (
    <EventLine icon={approved ? <Check size={14} className="text-accent-ink" /> : <CircleAlert size={14} />}>
      <Actor>{userName}</Actor> {approved ? 'approved it' : 'asked for changes'} · <Time iso={approval.createdAt} />
      {approval.body && approval.body !== 'Approved.' && (
        <p className="mt-0.5 whitespace-pre-wrap break-words text-fg-2">&ldquo;{approval.body}&rdquo;</p>
      )}
    </EventLine>
  );
}

export function TimelineView({
  timeline,
  task,
  workshop,
  workspace,
  userName,
  nameOf,
  actions,
}: {
  timeline: Timeline;
  task: Task;
  workshop: WorkshopView | null;
  workspace: TaskWorkspace | null;
  userName: string;
  nameOf: NameOf;
  actions: TimelineActions;
}) {
  const now = Date.now();
  const entry = (e: TimelineEntry) => {
    switch (e.kind) {
      case 'brief':
        return <Brief key={e.key} task={task} userName={userName} onSave={actions.onSaveBrief} />;
      case 'turn':
        return <TurnEntry key={e.key} turn={e.turn} userName={userName} nameOf={nameOf} />;
      case 'run':
        return <RunRow key={e.key} run={e.run} nameOf={nameOf} now={now} />;
      case 'phase':
        return <PhaseEvent key={e.key} phase={e.phase} cycle={e.cycle} at={e.at} />;
      case 'plan':
        return workshop?.plan ? (
          <PlanCard key={e.key} workshop={workshop} nameOf={nameOf} onOpenDiff={actions.onOpenDiff} />
        ) : null;
      case 'decision':
        return <DecisionEntry key={e.key} request={e.request} userName={userName} nameOf={nameOf} />;
      case 'verdict':
        return <VerdictEntry key={e.key} approval={e.approval} userName={userName} />;
    }
  };
  const retryOpen = timeline.open.some((r) => r.kind === 'retry');
  const locked = workspace?.status === 'quarantined' && !retryOpen;

  return (
    <>
      {timeline.past.map(entry)}
      {timeline.live.map((run) => (
        <RunRow key={`live:${run.id}`} run={run} nameOf={nameOf} now={now} />
      ))}
      {locked && (
        <CardFrame icon={<Lock size={14} className="text-fg-2" />} title="The worktree is locked">
          <p className="mt-1 text-small leading-5 text-fg-2">
            {workspace?.lastError ?? 'A run stopped partway through. Check the worktree before anything else runs there.'}
          </p>
          <Button size="sm" className="mt-3" disabled={actions.busy} onClick={actions.onReconcile}>
            Check and unlock
          </Button>
        </CardFrame>
      )}
      {timeline.open.map((request) => (
        <RequestCard key={request.id} request={request} nameOf={nameOf} actions={actions} />
      ))}
    </>
  );
}
