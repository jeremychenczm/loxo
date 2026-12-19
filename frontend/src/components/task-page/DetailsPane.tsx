'use client';

import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Check, ChevronDown, CircleAlert, FileDiff, X } from 'lucide-react';
import { BranchLabel, RepositoryLabel } from '@/components/tasks/BoardCard';
import { AgentAvatar } from '@/components/ui/Avatar';
import { Button, IconButton } from '@/components/ui/Button';
import { Tag } from '@/components/ui/Chip';
import { Checkbox } from '@/components/ui/Controls';
import { StatusIcon } from '@/components/ui/StatusIcon';
import type { Agent } from '@/lib/agents';
import { glyphOf, type CardNote, type CodeLocation } from '@/lib/board';
import { cx } from '@/lib/cx';
import type { Task } from '@/lib/tasks';
import { clockTime, relativeTime } from '@/lib/time';
import { formatDuration } from '@/lib/timeline';
import type { TaskWorkspace } from '@/lib/workspaces';
import { PHASE_LABEL, type WorkshopCandidate, type WorkshopView } from '@/lib/workshop';
import type { NameOf } from './Timeline';

function Prop({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex min-h-9 items-center text-[13.5px]">
      <span className="w-24 shrink-0 text-small text-fg-2">{label}</span>
      <div className="flex min-w-0 flex-1 items-center">{children}</div>
    </div>
  );
}

function Section({ title, aside, children }: { title: string; aside?: ReactNode; children: ReactNode }) {
  return (
    <section aria-label={title} className="border-t border-line pt-1.5">
      <div className="flex h-8 items-center justify-between">
        <h2 className="text-small font-semibold">{title}</h2>
        {aside && <span className="text-small text-fg-3">{aside}</span>}
      </div>
      {children}
    </section>
  );
}

function Muted({ children }: { children: ReactNode }) {
  return <span className="text-fg-3">{children}</span>;
}

const CHECK_PASSED = new Set(['passed']);

function checkSummary(candidate: WorkshopCandidate): {
  text: string;
  ok: boolean;
} {
  const total = candidate.checks.length;
  if (total === 0) return { text: 'None configured', ok: true };
  const passed = candidate.checks.filter((c) => CHECK_PASSED.has(c.status)).length;
  return passed === total ? { text: `${total} passed`, ok: true } : { text: `${passed} of ${total} passed`, ok: false };
}

/** Lead and crew pickers; the lead always stays in the crew. */
function CrewEditor({
  task,
  agents,
  crewLabel,
  onChange,
}: {
  task: Task;
  agents: Agent[];
  crewLabel: string;
  onChange: (leadAgentId: string | null, memberAgentIds: string[]) => void;
}) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const others = task.memberAgentIds.filter((id) => id !== task.leadAgentId);

  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => !box.current?.contains(e.target as Node) && setOpen(false);
    const escape = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('mousedown', close);
      document.removeEventListener('keydown', escape);
    };
  }, [open]);

  const setLead = (id: string) => {
    const lead = id || null;
    onChange(lead, [...(lead ? [lead] : []), ...others.filter((m) => m !== lead)]);
  };
  const toggle = (id: string) => {
    const next = others.includes(id) ? others.filter((m) => m !== id) : [...others, id];
    onChange(task.leadAgentId, [...(task.leadAgentId ? [task.leadAgentId] : []), ...next]);
  };

  const lead = task.leadAgentId ? agents.find((a) => a.id === task.leadAgentId) : undefined;

  return (
    <>
      <Prop label="Lead">
        {/* The native select sits invisibly over the row, so the picker keeps the platform's keyboard and screen reader behavior. */}
        <div className="relative -ml-1.5 flex h-8 min-w-0 items-center rounded-lg px-1.5 hover:bg-chip">
          {lead ? (
            <>
              <AgentAvatar agentId={lead.id} name={lead.name} size={24} />
              <span className="ml-[7px] truncate">{lead.name}</span>
            </>
          ) : (
            <Muted>Choose a lead</Muted>
          )}
          <ChevronDown size={14} className="ml-1.5 shrink-0 text-fg-3" />
          <select
            value={task.leadAgentId ?? ''}
            onChange={(e) => setLead(e.target.value)}
            aria-label="Lead"
            className="absolute inset-0 cursor-pointer opacity-0"
          >
            <option value="">No lead</option>
            {agents.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
              </option>
            ))}
          </select>
        </div>
      </Prop>
      {task.playbook !== 'solo' && (
        <Prop label={crewLabel}>
          <div ref={box} className="relative">
            <button
              type="button"
              aria-expanded={open}
              aria-label={`${crewLabel}: ${others.length === 0 ? 'none' : others.map((id) => agents.find((a) => a.id === id)?.name ?? 'agent').join(', ')}`}
              onClick={() => setOpen(!open)}
              className="-ml-1.5 flex h-8 items-center rounded-lg px-1.5 hover:bg-chip"
            >
              {others.length === 0 ? (
                <Muted>Add agents</Muted>
              ) : (
                <>
                  <span className="flex gap-[3px]">
                    {others.slice(0, 4).map((id) => (
                      <AgentAvatar key={id} agentId={id} name={agents.find((a) => a.id === id)?.name ?? 'Agent'} size={24} />
                    ))}
                  </span>
                  <span className="ml-2 text-small text-fg-2">
                    {others.length} {others.length === 1 ? 'agent' : 'agents'}
                  </span>
                </>
              )}
              <ChevronDown size={14} className="ml-1.5 text-fg-3" />
            </button>
            {open && (
              <div className="absolute left-0 top-9 z-20 w-56 rounded-xl border border-line bg-white p-1.5 shadow-pop">
                {agents
                  .filter((a) => a.id !== task.leadAgentId)
                  .map((a) => (
                    <label
                      key={a.id}
                      className="flex h-9 cursor-pointer items-center gap-2.5 rounded-lg px-2 text-[13.5px] hover:bg-side"
                    >
                      <Checkbox checked={others.includes(a.id)} onChange={() => toggle(a.id)} label={a.name} />
                      <AgentAvatar agentId={a.id} name={a.name} size={20} />
                      <span className="truncate">{a.name}</span>
                    </label>
                  ))}
                {agents.length <= 1 && <p className="px-2 py-1.5 text-small text-fg-3">Add more agents on the Team page.</p>}
              </div>
            )}
          </div>
        </Prop>
      )}
    </>
  );
}

export interface PrimaryAction {
  label: string;
  onClick?: () => void;
  /** Shown under a disabled button: what has to happen first. */
  waiting?: string;
  secondary?: { label: string; onClick: () => void };
}

export function DetailsPane({
  task,
  note,
  location,
  workshop,
  workspace,
  agents,
  nameOf,
  primary,
  busy,
  onChangeCrew,
  onOpenDiff,
  onClose,
  className,
}: {
  task: Task;
  note: CardNote;
  location: CodeLocation | null;
  workshop: WorkshopView | null;
  workspace: TaskWorkspace | null;
  agents: Agent[];
  nameOf: NameOf;
  primary: PrimaryAction | null;
  busy: boolean;
  /** Present while the lead and crew can still change. */
  onChangeCrew?: (leadAgentId: string | null, memberAgentIds: string[]) => void;
  onOpenDiff: () => void;
  /** Present when the pane opens over the page on narrow screens. */
  onClose?: () => void;
  className?: string;
}) {
  const candidate = workshop?.candidates.at(-1) ?? null;
  const checks = candidate ? checkSummary(candidate) : null;
  const signers = workshop?.playbook === 'build' && candidate ? workshop.members : [];
  const signed = new Set(candidate ? workshop!.signoffs.filter((s) => s.candidateId === candidate.id).map((s) => s.agentId) : []);
  const activeSigners = signers.filter((m) => !m.skipped);
  const crewLabel = task.playbook === 'legacy' ? 'Reviewers' : 'Crew';
  const crew = task.memberAgentIds.filter((id) => id !== task.leadAgentId);
  const hot = note.tone === 'hot';

  return (
    <aside
      aria-label="Task details"
      className={cx('flex w-[300px] shrink-0 flex-col gap-3 overflow-y-auto border-l border-line px-5 pb-6 pt-1.5', className)}
    >
      <section aria-label="Details">
        <div className="flex h-8 items-center justify-between">
          <h2 className="text-small font-semibold">Details</h2>
          {onClose && (
            <IconButton label="Close details" onClick={onClose} className="-mr-2">
              <X size={16} />
            </IconButton>
          )}
        </div>
        <Prop label="Status">
          <StatusIcon glyph={glyphOf(task)} hot={hot} size={15} />
          <span className={cx('ml-[7px] py-2 leading-5', hot && 'font-medium text-accent-ink')}>{note.text}</span>
        </Prop>
        {task.playbook !== 'legacy' && workshop?.phase && (
          <Prop label="Phase">
            {PHASE_LABEL[workshop.phase]}
            {workshop.cycle > 0 && <Muted>&nbsp;· round {workshop.cycle + 1}</Muted>}
          </Prop>
        )}
        <Prop label="Repository">{location ? <RepositoryLabel name={location.repository} /> : <Muted>None</Muted>}</Prop>
        {location && (
          <Prop label="Base">
            <BranchLabel name={location.branch} />
          </Prop>
        )}
        {location && (
          <Prop label="Branch">
            {workspace?.branchName ? (
              <BranchLabel name={workspace.branchName} />
            ) : (
              <Muted>{task.status === 'done' ? 'Merged' : 'Made when work starts'}</Muted>
            )}
          </Prop>
        )}
        {onChangeCrew ? (
          <CrewEditor task={task} agents={agents} crewLabel={crewLabel} onChange={onChangeCrew} />
        ) : (
          <>
            <Prop label="Lead">
              {task.leadAgentId ? (
                <>
                  <AgentAvatar agentId={task.leadAgentId} name={nameOf(task.leadAgentId)} size={24} />
                  <span className="ml-[7px] truncate">{nameOf(task.leadAgentId)}</span>
                </>
              ) : (
                <Muted>None</Muted>
              )}
            </Prop>
            {task.playbook !== 'solo' && (
              <Prop label={crewLabel}>
                {crew.length === 0 ? (
                  <Muted>None</Muted>
                ) : (
                  <>
                    <span className="flex gap-[3px]">
                      {crew.slice(0, 4).map((id) => (
                        <AgentAvatar key={id} agentId={id} name={nameOf(id)} size={24} />
                      ))}
                    </span>
                    <span className="ml-2 text-small text-fg-2">
                      {crew.length} {crew.length === 1 ? 'agent' : 'agents'}
                    </span>
                  </>
                )}
              </Prop>
            )}
          </>
        )}
        {checks && (
          <Prop label="Checks">
            {checks.ok ? <Check size={14} className="text-fg-2" /> : <CircleAlert size={14} className="text-danger" />}
            <span className={cx('ml-1.5', !checks.ok && 'text-danger')}>{checks.text}</span>
          </Prop>
        )}
      </section>

      <section aria-label="Dates" className="border-t border-line pt-1.5">
        <Prop label="Created">{clockTime(task.createdAt)}</Prop>
        <Prop label="Updated">{relativeTime(task.updatedAt)}</Prop>
      </section>

      {signers.length > 0 && (
        <Section
          title="Sign-off"
          aside={`${activeSigners.filter((m) => signed.has(m.agentId)).length} of ${activeSigners.length}`}
        >
          <ul className="flex flex-col">
            {signers.map((m) => (
              <li key={m.agentId} className="flex h-[34px] items-center gap-2.5 text-[13.5px]">
                <AgentAvatar agentId={m.agentId} name={m.name} size={22} />
                <span className={cx('min-w-0 flex-1 truncate', m.skipped && 'text-fg-3 line-through')}>{m.name}</span>
                {m.skipped ? (
                  <Muted>skipped</Muted>
                ) : signed.has(m.agentId) ? (
                  <Check size={15} className="text-accent" aria-label="Signed" />
                ) : m.activity?.purpose === 'sign_off' ? (
                  <span className="text-small text-fg-3">reviewing</span>
                ) : (
                  <span className="text-small text-fg-3">waiting</span>
                )}
              </li>
            ))}
          </ul>
        </Section>
      )}

      {primary && (
        <div className="flex flex-col gap-2">
          <Button variant="primary" className="h-9 w-full" disabled={busy || !primary.onClick} onClick={primary.onClick}>
            {primary.label}
          </Button>
          {primary.secondary && (
            <Button className="h-9 w-full" disabled={busy} onClick={primary.secondary.onClick}>
              {primary.secondary.label}
            </Button>
          )}
          {!primary.onClick && primary.waiting && <p className="text-center text-meta text-fg-3">{primary.waiting}</p>}
        </div>
      )}

      {candidate && (
        <Section
          title="Checks"
          aside={
            <button type="button" onClick={onOpenDiff} className="flex items-center gap-1 hover:text-fg">
              <FileDiff size={13} />
              Changes
            </button>
          }
        >
          {candidate.checks.length === 0 ? (
            <p className="text-small text-fg-3">No checks configured for this repository.</p>
          ) : (
            <ul className="flex flex-col">
              {candidate.checks.map((check) => (
                <li key={check.name}>
                  <details className="group/check">
                    <summary className="flex h-8 cursor-pointer list-none items-center gap-2 text-[13.5px]">
                      {CHECK_PASSED.has(check.status) ? (
                        <Check size={14} className="text-fg-2" />
                      ) : (
                        <X size={14} className="text-danger" />
                      )}
                      <span className="min-w-0 flex-1 truncate font-mono text-[12.5px]">{check.name}</span>
                      <span className="text-meta text-fg-3">{formatDuration(check.durationMs)}</span>
                    </summary>
                    <pre className="mb-2 max-h-56 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-side px-2.5 py-2 font-mono text-[11.5px] leading-[18px]">
                      {check.log || 'No output.'}
                    </pre>
                  </details>
                </li>
              ))}
            </ul>
          )}
        </Section>
      )}

      {workshop && workshop.findings.length > 0 && (
        <Section title="Findings" aside={workshop.findings.length}>
          <ul className="flex flex-col gap-1">
            {workshop.findings.map((f) => (
              <li key={f.id}>
                <details>
                  <summary className="flex cursor-pointer list-none items-start gap-2 py-1 text-[13.5px] leading-5">
                    <Tag className="mt-px shrink-0 capitalize">{f.severity}</Tag>
                    <span
                      className={cx(
                        'min-w-0 flex-1',
                        (f.status === 'rejected' || f.status === 'void') && 'text-fg-3 line-through'
                      )}
                    >
                      {f.title}
                    </span>
                    <span className="shrink-0 text-meta text-fg-3">{f.status.replace(/_/g, ' ')}</span>
                  </summary>
                  <div className="mb-2 pl-1 text-small leading-5 text-fg-2">
                    <p className="text-meta text-fg-3">
                      {f.authorAgentId ? nameOf(f.authorAgentId) : f.source}
                      {f.packageKey ? ` · package ${f.packageKey}` : ''}
                      {f.triageReason ? ` · ${f.triageReason}` : ''}
                    </p>
                    <p className="mt-1 whitespace-pre-wrap break-words">{f.body}</p>
                  </div>
                </details>
              </li>
            ))}
          </ul>
        </Section>
      )}

      {workshop && workshop.reports.length > 0 && (
        <Section title="Reports" aside={workshop.reports.length}>
          <ul className="flex flex-col gap-2.5">
            {workshop.reports.map((r, i) => (
              <li key={i} className="text-small leading-5">
                <div className="flex items-center gap-2">
                  {r.agentId && <AgentAvatar agentId={r.agentId} name={nameOf(r.agentId)} size={18} />}
                  <span className="font-medium">{nameOf(r.agentId)}</span>
                  <span className="text-meta text-fg-3">
                    {PHASE_LABEL[r.phase]}
                    {r.packageKey ? ` · ${r.packageKey}` : ''}
                  </span>
                </div>
                <p className="mt-0.5 line-clamp-4 whitespace-pre-wrap break-words text-fg-2">{reportText(r.report)}</p>
              </li>
            ))}
          </ul>
        </Section>
      )}
    </aside>
  );
}

function reportText(report: Record<string, unknown> | null): string {
  if (!report) return 'No report.';
  const words = (value: unknown) => (typeof value === 'string' && value.trim() ? value.trim() : null);
  const summary = words(report.summary);
  if (summary) return summary;
  const verdict = words(report.verdict) ?? words(report.decision);
  if (verdict) {
    const comments = words(report.comments);
    return comments ? `${verdict.replace(/_/g, ' ')}: ${comments}` : verdict.replace(/_/g, ' ');
  }
  return JSON.stringify(report);
}
