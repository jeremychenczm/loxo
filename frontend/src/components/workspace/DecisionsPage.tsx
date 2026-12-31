'use client';

import { useEffect, useMemo, useState, type ReactNode } from 'react';
import Link from 'next/link';
import { Plus, Search } from 'lucide-react';
import { PersonAvatar } from '@/components/ui/Avatar';
import { Button } from '@/components/ui/Button';
import { cx } from '@/lib/cx';
import { errorMessage } from '@/lib/error-copy';
import { relativeTime, shortAge } from '@/lib/time';
import { confirmDecision, fetchDecisions } from '@/lib/workspace/api';
import { deliveryStateText, deliverySummary, deliveryWhy, undeliveredHint } from '@/lib/workspace/delivery';
import { agentLabel, authorLabel, canDecide, canPropose, inSentence, personLabel } from '@/lib/workspace/overview';
import type { Decision, DecisionDelivery, DecisionStatus, Project } from '@/lib/workspace/types';
import { ProposeDecisionDialog, WithdrawDecisionDialog } from './Forms';
import { AffectedWorks, AgentFace, DecisionChip, DeliveryGlyph, FormError, PathCode } from './parts';
import { ProjectFrame } from './ProjectFrame';
import { useWorkspace, type ProjectData } from './WorkspaceData';

type StatusFilter = DecisionStatus | 'all';

const FILTERS: Array<{ key: StatusFilter; label: string }> = [
  { key: 'confirmed', label: 'In force' },
  { key: 'draft', label: 'Drafts' },
  { key: 'superseded', label: 'Replaced' },
  { key: 'withdrawn', label: 'Withdrawn' },
  { key: 'all', label: 'All' },
];

/** Drafts first: they are the ones waiting on a person. */
const GROUPS: Array<{ status: DecisionStatus; title: string }> = [
  { status: 'draft', title: 'Drafts' },
  { status: 'confirmed', title: 'In force' },
  { status: 'superseded', title: 'Replaced' },
  { status: 'withdrawn', title: 'Withdrawn' },
];

const PATH_FILTER_DELAY_MS = 300;

function Author({ decision, size = 16 }: { decision: Decision; size?: number }) {
  const { viewerId } = useWorkspace();
  const label = authorLabel(decision, viewerId);
  return (
    <span className="inline-flex min-w-0 items-center gap-1.5">
      {decision.proposedByAgent ? (
        <AgentFace connectionId={decision.proposedByAgent.connectionId} label={label} size={size} />
      ) : decision.proposedBy ? (
        <PersonAvatar name={decision.proposedBy.username} size={size + 4} />
      ) : null}
      <span className="truncate">{label}</span>
    </span>
  );
}

function ScopeSummary({ decision }: { decision: Decision }) {
  if (decision.scope === 'team') return <>Whole team</>;
  return (
    <>
      <PathCode className="text-[11.5px]">{decision.paths[0]}</PathCode>
      {decision.paths.length > 1 && ` and ${decision.paths.length - 1} more`}
    </>
  );
}

function DecisionRow({ decision, selected, onSelect }: { decision: Decision; selected: boolean; onSelect: () => void }) {
  const past = decision.status === 'superseded' || decision.status === 'withdrawn';
  const hint = undeliveredHint(decision.delivery);
  return (
    <button
      type="button"
      onClick={onSelect}
      aria-pressed={selected}
      className={cx(
        'grid w-full grid-cols-[30px_1fr] gap-x-2 gap-y-[5px] rounded-[10px] px-2.5 pb-2.5 pt-[9px] text-left text-[14px] leading-[21px] transition-colors',
        selected ? 'bg-side shadow-[inset_0_0_0_1px_#E3E3E3]' : 'hover:bg-side [&+button:not([aria-pressed=true])]:shadow-[0_-1px_0_#ECECEC]'
      )}
    >
      <span className="font-mono text-[12px] text-fg-3">#{decision.number}</span>
      <span className={cx('min-w-0', past && 'text-fg-3')}>{decision.text}</span>
      <span className="col-start-2 flex min-w-0 items-center gap-2.5">
        <DecisionChip status={decision.status} replacedBy={decision.replacedBy} />
        <span className="min-w-0 truncate text-[12px] text-fg-3">
          <ScopeSummary decision={decision} />
        </span>
        <span className="hidden min-w-0 text-[12.5px] text-fg-2 sm:inline-flex">
          <Author decision={decision} />
        </span>
        {hint && <span className="ml-auto shrink-0 whitespace-nowrap text-[12px] font-medium text-accent-ink">{hint}</span>}
        <span className={cx('shrink-0 font-mono text-[11px] text-[#A8A8A8]', !hint && 'ml-auto')}>{shortAge(decision.createdAt)}</span>
      </span>
    </button>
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

/** The decisions it replaced and the ones that replaced it, oldest first. */
function chainOf(decision: Decision, all: Decision[]): Decision[] {
  const byNumber = new Map(all.map((d) => [d.number, d]));
  const chain = [decision];
  for (let at = decision; at.replaces !== null && byNumber.has(at.replaces) && chain.length < 50; ) {
    at = byNumber.get(at.replaces)!;
    chain.unshift(at);
  }
  for (let at = decision; at.replacedBy !== null && byNumber.has(at.replacedBy) && chain.length < 50; ) {
    at = byNumber.get(at.replacedBy)!;
    chain.push(at);
  }
  return chain;
}

function chainNote(decision: Decision, viewerId: string | null): string {
  switch (decision.status) {
    case 'confirmed':
      return `In force since ${decision.decidedAt ? relativeTime(decision.decidedAt) : 'it was confirmed'}. Proposed by ${inSentence(authorLabel(decision, viewerId))}, confirmed by ${inSentence(personLabel(decision.decidedBy, viewerId))}.`;
    case 'superseded':
      return `Replaced by #${decision.replacedBy}`;
    case 'withdrawn':
      return `Withdrawn by ${inSentence(personLabel(decision.decidedBy, viewerId))}${decision.withdrawReason ? `: ${decision.withdrawReason}` : ''}`;
    case 'draft':
      return decision.replaces !== null ? `Replaces #${decision.replaces} once confirmed` : 'Draft';
  }
}

function History({ decision, all, onSelect }: { decision: Decision; all: Decision[]; onSelect: (number: number) => void }) {
  const { viewerId } = useWorkspace();
  const chain = chainOf(decision, all);
  const pending = decision.status === 'confirmed' ? all.filter((d) => d.status === 'draft' && d.replaces === decision.number) : [];
  if (chain.length < 2 && pending.length === 0) return null;
  const rows = [...chain, ...pending];
  return (
    <div className="mt-5 border-t border-line pt-2.5">
      <p className="mb-1 text-[12.5px] text-fg-3">History</p>
      {rows.map((item, index) => (
        <div key={item.id}>
          {index > 0 && <div aria-hidden className="ml-2 h-2.5 border-l-[1.5px] border-dotted border-[#CFCFCF]" />}
          <button
            type="button"
            onClick={() => onSelect(item.number)}
            className={cx(
              'grid w-full grid-cols-[26px_1fr] gap-x-1.5 py-[5px] text-left text-[13.5px] leading-5',
              item.id === decision.id ? 'text-accent-ink' : 'hover:text-fg-2'
            )}
          >
            <span className="font-mono text-[12px] text-fg-3">#{item.number}</span>
            <span className="min-w-0">{item.text}</span>
            <span className="col-start-2 text-[12.5px] text-fg-3">
              {pending.includes(item) ? `Draft that would replace #${decision.number}` : chainNote(item, viewerId)}
            </span>
          </button>
        </div>
      ))}
    </div>
  );
}

/** Which open works a confirmed decision reached, and when the others will get it. */
function DeliveredTo({ project, delivery }: { project: Project; delivery: DecisionDelivery }) {
  const { viewerId } = useWorkspace();
  const summary = deliverySummary(delivery);
  const repeated = (connectionId: string) => delivery.works.filter((work) => work.agent.connectionId === connectionId).length > 1;
  return (
    <div className="mt-5 border-t border-line pt-3">
      <p className="mb-1.5 flex items-baseline justify-between text-[12.5px] text-fg-3">
        <span>Delivered to agents</span>
        {summary && <span>{summary}</span>}
      </p>
      {delivery.works.length === 0 && <p className="text-[13px] text-fg-2">No agent has open work right now.</p>}
      <div className="[&>*+*]:border-t [&>*+*]:border-dashed [&>*+*]:border-line">
        {delivery.works.map((work) => {
          const label = agentLabel(work.agent, work.owner, viewerId);
          const why = deliveryWhy(work);
          const later = work.state === 'later';
          return (
            <div key={work.workId} className="grid grid-cols-[14px_16px_minmax(0,1fr)_auto] items-center gap-x-2 gap-y-px py-[7px] text-[13.5px] leading-5">
              <DeliveryGlyph state={work.state} />
              <AgentFace connectionId={work.agent.connectionId} label={label} dim={later} />
              <span className={cx('truncate', later && 'text-fg-3')}>
                {label}
                {repeated(work.agent.connectionId) && <PathCode className="ml-1.5 text-[11.5px]">{work.branch}</PathCode>}
              </span>
              <span
                className={cx(
                  'whitespace-nowrap text-[12.5px]',
                  work.state === 'pending' ? 'font-medium text-accent-ink' : later ? 'text-fg-3' : 'text-fg-2'
                )}
              >
                {deliveryStateText(work)}
              </span>
              {why && (
                <span className="col-start-3 col-end-[-1] text-[12.5px] leading-[18px] text-fg-3">
                  {why}
                  {work.state === 'unreachable' && (
                    <>
                      {' '}
                      <Link
                        href={`/projects/${project.id}/connections?connection=${work.agent.connectionId}`}
                        className="text-fg-2 underline decoration-[#CFCFCF] underline-offset-2 hover:text-fg"
                      >
                        See Connections
                      </Link>
                    </>
                  )}
                </span>
              )}
            </div>
          );
        })}
      </div>
      <p className="mt-2.5 text-[12.5px] leading-[18px] text-fg-3">
        Delivered means Loxo added it to the agent&apos;s session and the agent&apos;s next hook call confirmed it. Whether the
        agent follows it shows in its work.
      </p>
    </div>
  );
}

function Detail({
  project,
  decision,
  all,
  onSelect,
  onReplace,
}: {
  project: Project;
  decision: Decision;
  all: Decision[];
  onSelect: (number: number) => void;
  onReplace: (number: number) => void;
}) {
  const { viewerId, refresh } = useWorkspace();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [withdrawing, setWithdrawing] = useState(false);
  const deciding = canDecide(project.role);

  useEffect(() => setError(null), [decision.id]);

  const confirm = async () => {
    setBusy(true);
    setError(null);
    try {
      await confirmDecision(project.id, decision.id);
    } catch (err) {
      setError(errorMessage(err, 'Could not confirm the decision.'));
    } finally {
      setBusy(false);
      void refresh();
    }
  };

  return (
    <div>
      <div className="flex items-center gap-2.5">
        <span className="font-mono text-[13px] text-fg-2">#{decision.number}</span>
        <DecisionChip status={decision.status} replacedBy={decision.replacedBy} />
        <span className="ml-auto text-[12px] text-fg-3">Proposed {relativeTime(decision.createdAt)}</span>
      </div>
      <p className="mt-3.5 border-l-2 border-line-strong pl-3 text-[15px] leading-[23px]">{decision.text}</p>
      <dl className="mt-3.5 grid grid-cols-[96px_1fr] gap-y-[7px] text-[13.5px] leading-5">
        <Fact label="Applies to">
          {decision.scope === 'team' ? 'Whole team' : decision.paths.map((path) => <PathCode key={path}>{path}</PathCode>)}
        </Fact>
        {decision.replaces !== null && (
          <Fact label="Replaces">
            <button type="button" onClick={() => onSelect(decision.replaces!)} className="text-left hover:underline">
              #{decision.replaces} {all.find((d) => d.number === decision.replaces)?.text}
            </button>
          </Fact>
        )}
        {decision.reason && <Fact label="Reason">{decision.reason}</Fact>}
        <Fact label="Proposed by">
          <Author decision={decision} />
          {decision.proposedInWork && (
            <span className="basis-full text-[12.5px] leading-[18px] text-fg-2">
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
        {decision.status === 'draft' && (
          <Fact label="Confirmed by">
            <span className="text-fg-3">Not yet</span>
          </Fact>
        )}
        {(decision.status === 'confirmed' || decision.status === 'superseded') && decision.decidedAt && (
          <Fact label="Confirmed by">
            {personLabel(decision.decidedBy, viewerId)}, {relativeTime(decision.decidedAt)}
          </Fact>
        )}
        {decision.status === 'withdrawn' && (
          <>
            <Fact label="Withdrawn by">
              {personLabel(decision.decidedBy, viewerId)}
              {decision.decidedAt && `, ${relativeTime(decision.decidedAt)}`}
            </Fact>
            {decision.withdrawReason && <Fact label="Why">{decision.withdrawReason}</Fact>}
          </>
        )}
      </dl>
      {decision.delivery ? <DeliveredTo project={project} delivery={decision.delivery} /> : <AffectedWorks decision={decision} compact />}
      {decision.status === 'draft' &&
        (deciding ? (
          <div className="mt-4 flex flex-wrap gap-2">
            <Button variant="primary" size="sm" disabled={busy} onClick={() => void confirm()}>
              Confirm
            </Button>
            <Button size="sm" disabled={busy} onClick={() => setWithdrawing(true)}>
              Withdraw
            </Button>
          </div>
        ) : (
          <p className="mt-4 text-[13px] text-fg-3">Waiting for a maintainer to confirm it.</p>
        ))}
      {decision.status === 'confirmed' && (canPropose(project.role) || deciding) && (
        <div className="mt-4 flex flex-wrap gap-2">
          {canPropose(project.role) && (
            <Button size="sm" onClick={() => onReplace(decision.number)}>
              Propose a replacement
            </Button>
          )}
          {deciding && (
            <Button variant="danger" size="sm" onClick={() => setWithdrawing(true)}>
              Withdraw
            </Button>
          )}
        </div>
      )}
      {error && (
        <div className="mt-2">
          <FormError>{error}</FormError>
        </div>
      )}
      <History decision={decision} all={all} onSelect={onSelect} />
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
    </div>
  );
}

/** Decisions whose scope covers a file or folder, asked of the server the way agents ask it. */
function usePathFilter(projectId: string, query: string, all: Decision[]) {
  const [result, setResult] = useState<{ path: string; decisions: Decision[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const path = query.trim();
  useEffect(() => {
    if (!path) {
      setResult(null);
      setError(null);
      return;
    }
    let stale = false;
    const timer = window.setTimeout(async () => {
      try {
        const decisions = await fetchDecisions(projectId, path);
        if (stale) return;
        setResult({ path, decisions });
        setError(null);
      } catch (err) {
        if (!stale) setError(errorMessage(err, 'Could not filter by that path.'));
      }
    }, PATH_FILTER_DELAY_MS);
    return () => {
      stale = true;
      window.clearTimeout(timer);
    };
    // Reread when the project's decisions change so the filtered list stays current.
  }, [projectId, path, all]);
  // While a new path loads, the previous result stays on screen.
  return { filtered: path ? (result?.decisions ?? null) : all, error };
}

interface Proposing {
  replaces: number | null;
}

function Decisions({
  project,
  data,
  proposing,
  setProposing,
}: {
  project: Project;
  data: ProjectData;
  proposing: Proposing | null;
  setProposing: (value: Proposing | null) => void;
}) {
  const [status, setStatus] = useState<StatusFilter>('all');
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState<number | null>(null);
  const { refresh } = useWorkspace();
  const { filtered, error } = usePathFilter(project.id, query, data.decisions);

  useEffect(() => {
    const asked = Number(new URLSearchParams(window.location.search).get('d'));
    if (Number.isSafeInteger(asked) && asked > 0) setSelected(asked);
  }, []);

  const base = filtered ?? [];
  const counts = useMemo(() => {
    const byStatus = { all: base.length } as Record<StatusFilter, number>;
    for (const { status: key } of GROUPS) byStatus[key] = base.filter((d) => d.status === key).length;
    return byStatus;
  }, [base]);
  const shown = status === 'all' ? base : base.filter((d) => d.status === status);
  const current =
    data.decisions.find((d) => d.number === selected) ?? shown[0] ?? null;

  return (
    <div className="flex min-h-full flex-col lg:flex-row">
      <div className="min-w-0 flex-1 px-4 pb-9 pt-2 md:pl-6 md:pr-7">
        <div className="flex flex-col gap-2.5 pb-3 pt-2">
          <div role="tablist" aria-label="Status" className="flex flex-wrap gap-0.5 self-start rounded-[10px] bg-chip p-[3px]">
            {FILTERS.map((filter) => (
              <button
                key={filter.key}
                type="button"
                role="tab"
                aria-selected={status === filter.key}
                onClick={() => setStatus(filter.key)}
                className={cx(
                  'flex h-7 items-center gap-1.5 rounded-lg px-2.5 text-[13px] transition-colors',
                  status === filter.key ? 'bg-white font-medium text-fg shadow-seg' : 'text-fg-2 hover:text-fg'
                )}
              >
                {filter.label}
                <span className="text-[12px] font-normal text-fg-3">{counts[filter.key] ?? 0}</span>
              </button>
            ))}
          </div>
          <label className="flex h-[34px] items-center gap-2 rounded-[9px] px-2.5 text-[13px] text-fg-3 shadow-[inset_0_0_0_1px_#E5E5E5] focus-within:shadow-[inset_0_0_0_1px_#0D9488]">
            <Search size={15} aria-hidden />
            <input
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Filter by file or folder"
              aria-label="Filter by file or folder"
              className="min-w-0 flex-1 bg-transparent font-mono text-[12.5px] text-fg placeholder:font-sans placeholder:text-[13px] placeholder:text-fg-3 focus-visible:outline-none"
            />
          </label>
          {error && <FormError>{error}</FormError>}
        </div>

        {filtered && shown.length === 0 && (
          <p className="py-2 text-ui text-fg-2">
            {query.trim()
              ? 'No decision covers that path.'
              : status === 'all'
                ? 'No decisions yet. Agents propose them as they work, and anyone with write access can propose one here.'
                : 'None.'}
          </p>
        )}
        {GROUPS.filter((group) => status === 'all' || status === group.status).map((group) => {
          const items = shown.filter((d) => d.status === group.status);
          if (items.length === 0) return null;
          return (
            <div key={group.status} className="mt-1.5">
              {status === 'all' && <h3 className="flex h-7 items-center text-[12.5px] font-medium text-fg-3">{group.title}</h3>}
              {items.map((decision) => (
                <DecisionRow
                  key={decision.id}
                  decision={decision}
                  selected={current?.id === decision.id}
                  onSelect={() => setSelected(decision.number)}
                />
              ))}
            </div>
          );
        })}
      </div>

      {current && (
        <aside className="shrink-0 border-t border-line px-4 pb-7 pt-3.5 md:px-6 lg:w-[400px] lg:border-l lg:border-t-0">
          <Detail
            project={project}
            decision={current}
            all={data.decisions}
            onSelect={setSelected}
            onReplace={(number) => setProposing({ replaces: number })}
          />
        </aside>
      )}

      {proposing && (
        <ProposeDecisionDialog
          projectId={project.id}
          decisions={data.decisions}
          replaces={proposing.replaces}
          onClose={() => setProposing(null)}
          onDone={(decision) => {
            setProposing(null);
            setStatus('all');
            setSelected(decision.number);
            void refresh();
          }}
        />
      )}
    </div>
  );
}

export function DecisionsPage() {
  const [proposing, setProposing] = useState<Proposing | null>(null);
  return (
    <ProjectFrame
      tab="decisions"
      title="Decisions"
      action={(project) =>
        canPropose(project.role) && (
          <Button
            variant="primary"
            size="sm"
            icon={<Plus size={15} />}
            onClick={() => setProposing({ replaces: null })}
          >
            Propose a decision
          </Button>
        )
      }
    >
      {(project, data) => <Decisions project={project} data={data} proposing={proposing} setProposing={setProposing} />}
    </ProjectFrame>
  );
}
