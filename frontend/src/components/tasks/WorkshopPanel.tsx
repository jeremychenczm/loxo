'use client';

import { useState } from 'react';
import {
  PHASE_LABEL,
  fetchWorkshopDiff,
  phasesOf,
  type WorkshopDiff,
  type WorkshopPackage,
  type WorkshopView,
} from '@/lib/workshop';
import { BracketButton, Rule } from './task-detail-parts';

const SECTION = 'mb-2 font-pixel text-[10px] uppercase tracking-[0.2em] text-pixel-gray';

const STATUS_TONE: Record<string, string> = {
  integrated: 'text-pixel-green',
  passed: 'text-pixel-green',
  merged: 'text-pixel-green',
  fixed: 'text-pixel-green',
  skipped: 'text-pixel-gray',
  rejected: 'text-pixel-gray',
  void: 'text-pixel-gray',
  failed: 'text-pixel-red',
  timed_out: 'text-pixel-red',
  conflicted: 'text-pixel-red',
  open: 'text-pixel-orange',
  accepted: 'text-pixel-orange',
};

function tone(status: string): string {
  return STATUS_TONE[status] ?? 'text-pixel-black';
}

const ACTIVITY: Record<string, string> = {
  explore: 'exploring',
  plan: 'planning',
  plan_review: 'reviewing the plan',
  build: 'building',
  resolve: 'resolving a conflict in',
  verify: 'verifying',
  triage: 'triaging',
  fix: 'fixing',
  sign_off: 'signing off',
};

interface WorkshopPanelProps {
  taskId: string;
  workshop: WorkshopView;
  agentName: (id: string | null) => string;
}

/**
 * A workshop's state on the ticket: where it is in its phases, what each
 * member is doing, the plan and its packages with their diffs, the
 * candidate's checks, the findings, and who has signed.
 */
export function WorkshopPanel({ taskId, workshop, agentName }: WorkshopPanelProps) {
  const [diffs, setDiffs] = useState<Record<string, WorkshopDiff | 'loading' | string>>({});
  const phases = phasesOf(workshop.playbook);
  const at = workshop.phase ? phases.indexOf(workshop.phase) : -1;
  const candidate = workshop.candidates.at(-1) ?? null;
  const signed = new Set(
    candidate ? workshop.signoffs.filter((s) => s.candidateId === candidate.id).map((s) => s.agentId) : []
  );

  const toggleDiff = async (key: string, packageKey?: string) => {
    if (diffs[key]) {
      setDiffs(({ [key]: _, ...rest }) => rest);
      return;
    }
    setDiffs((d) => ({ ...d, [key]: 'loading' }));
    try {
      const diff = await fetchWorkshopDiff(taskId, packageKey);
      setDiffs((d) => ({ ...d, [key]: diff }));
    } catch (err) {
      setDiffs((d) => ({ ...d, [key]: err instanceof Error ? err.message : 'Diff unavailable' }));
    }
  };

  const diffBlock = (key: string) => {
    const diff = diffs[key];
    if (!diff) return null;
    if (diff === 'loading') return <p className="pl-4 font-pixel text-xs text-pixel-gray">loading...</p>;
    if (typeof diff === 'string') return <p className="pl-4 font-pixel text-xs text-pixel-red">! {diff}</p>;
    return (
      <pre
        aria-label={`Diff ${key}`}
        className="mt-1 max-h-64 overflow-auto border border-dashed border-pixel-gray/60 p-2 font-mono text-[11px] leading-snug text-pixel-black"
      >
        {diff.diff || '(no changes)'}
        {diff.truncated ? '\n[diff truncated]' : ''}
      </pre>
    );
  };

  const packageRow = (p: WorkshopPackage) => (
    <div key={p.key} className="font-pixel text-sm">
      <div className="flex items-end gap-1">
        <span className="shrink-0 text-pixel-black">{p.key}</span>
        <span className="min-w-0 truncate text-xs text-pixel-gray">{p.title}</span>
        <span className="mb-[3px] min-w-2 flex-1 border-b border-dotted border-pixel-gray/50" />
        <span className="shrink-0 text-xs text-pixel-orange">{agentName(p.ownerAgentId).toUpperCase()}</span>
        <span className={`shrink-0 text-xs font-bold uppercase ${tone(p.status)}`}>{p.status}</span>
      </div>
      <div className="flex items-center justify-between pl-4 text-[10px] uppercase text-pixel-gray">
        <span>
          {p.dependsOn.length > 0 ? `after ${p.dependsOn.join(', ')}` : 'no dependencies'}
          {p.attempt > 0 ? ` · attempt ${p.attempt + 1}` : ''}
          {p.cycle > 0 ? ` · fix cycle ${p.cycle}` : ''}
        </span>
        {p.startCommit && p.headCommit && (
          <button type="button" className="underline hover:text-pixel-black" onClick={() => void toggleDiff(`p:${p.key}`, p.key)}>
            {diffs[`p:${p.key}`] ? 'hide diff' : 'diff'}
          </button>
        )}
      </div>
      {diffBlock(`p:${p.key}`)}
    </div>
  );

  return (
    <section aria-label="Workshop">
      <Rule dashed />
      <div className="mb-2 flex items-end justify-between">
        <p className={SECTION}>Workshop · {workshop.playbook === 'solo' ? 'solo' : 'team'}</p>
        <span className="font-pixel text-[10px] uppercase text-pixel-gray">
          {workshop.phase ? `${PHASE_LABEL[workshop.phase]}${workshop.cycle > 0 ? ` · cycle ${workshop.cycle}` : ''}` : 'not started'}
        </span>
      </div>
      <ol aria-label="Phases" className="flex flex-wrap gap-1">
        {phases.map((phase, i) => (
          <li
            key={phase}
            aria-current={phase === workshop.phase ? 'step' : undefined}
            className={`border px-1 font-pixel text-[10px] uppercase ${
              phase === workshop.phase
                ? 'border-pixel-black bg-pixel-black text-pixel-white'
                : i < at || workshop.phase === 'done'
                  ? 'border-pixel-gray/60 text-pixel-black'
                  : 'border-dashed border-pixel-gray/50 text-pixel-gray'
            }`}
          >
            {PHASE_LABEL[phase]}
          </li>
        ))}
        {workshop.phase === 'stopped' && (
          <li className="border border-pixel-red bg-pixel-red px-1 font-pixel text-[10px] uppercase text-pixel-white">Stopped</li>
        )}
      </ol>

      <p className={`${SECTION} mt-3`}>Members</p>
      <div className="flex flex-col gap-1">
        {workshop.members.map((m) => (
          <div key={m.agentId} className="flex items-end gap-1 font-pixel text-sm">
            <span className={`shrink-0 ${m.skipped ? 'text-pixel-gray line-through' : 'text-pixel-orange'}`}>{m.name.toUpperCase()}</span>
            {m.lead && <span className="shrink-0 border border-pixel-black px-1 text-[10px] uppercase">lead</span>}
            <span className="mb-[3px] min-w-2 flex-1 border-b border-dotted border-pixel-gray/50" />
            <span className="shrink-0 text-xs text-pixel-gray">
              {m.skipped
                ? 'skipped'
                : m.activity
                  ? `${ACTIVITY[m.activity.purpose] ?? m.activity.purpose}${m.activity.packageKey ? ` ${m.activity.packageKey}` : ''}${m.activity.status === 'pending' ? ' (waiting to start)' : ''}`
                  : 'idle'}
            </span>
          </div>
        ))}
      </div>

      {workshop.plan && (
        <>
          <p className={`${SECTION} mt-3`}>Plan v{workshop.plan.version}</p>
          <p className="whitespace-pre-wrap break-words font-pixel text-xs text-pixel-black">{workshop.plan.summary}</p>
        </>
      )}
      {workshop.packages.length > 0 && (
        <>
          <p className={`${SECTION} mt-3`}>Packages</p>
          <div className="flex flex-col gap-1.5">{workshop.packages.map(packageRow)}</div>
        </>
      )}

      {candidate && (
        <>
          <div className="mt-3 flex items-end justify-between">
            <p className={SECTION}>
              Candidate {candidate.version} · {candidate.commit.slice(0, 10)}
            </p>
            <span className={`mb-2 font-pixel text-xs font-bold uppercase ${tone(candidate.status)}`}>{candidate.status}</span>
          </div>
          <div className="flex flex-col gap-1">
            {candidate.checks.map((c) => (
              <details key={c.name} className="font-pixel text-sm">
                <summary className="flex cursor-pointer items-end gap-1">
                  <span className="shrink-0">{c.name}</span>
                  <span className="mb-[3px] min-w-2 flex-1 border-b border-dotted border-pixel-gray/50" />
                  <span className="shrink-0 text-xs text-pixel-gray">{(c.durationMs / 1000).toFixed(1)}s</span>
                  <span className={`shrink-0 text-xs font-bold uppercase ${tone(c.status)}`}>{c.status}</span>
                </summary>
                <pre className="mt-1 max-h-40 overflow-auto border border-dashed border-pixel-gray/60 p-2 font-mono text-[11px] text-pixel-black">
                  {c.log || '(no output)'}
                </pre>
              </details>
            ))}
            {candidate.checks.length === 0 && <p className="font-pixel text-xs text-pixel-gray">(no checks configured)</p>}
          </div>
          <div className="mt-1 flex justify-end">
            <BracketButton onClick={() => void toggleDiff('candidate')}>{diffs.candidate ? 'HIDE DIFF' : 'VIEW DIFF'}</BracketButton>
          </div>
          {diffBlock('candidate')}
        </>
      )}

      {workshop.findings.length > 0 && (
        <>
          <p className={`${SECTION} mt-3`}>Findings</p>
          <div className="flex flex-col gap-1">
            {workshop.findings.map((f) => (
              <details key={f.id} className="font-pixel text-sm">
                <summary className="flex cursor-pointer items-end gap-1">
                  <span className="shrink-0 text-[10px] uppercase text-pixel-gray">{f.severity}</span>
                  <span className="min-w-0 truncate">{f.title}</span>
                  <span className="mb-[3px] min-w-2 flex-1 border-b border-dotted border-pixel-gray/50" />
                  <span className={`shrink-0 text-xs font-bold uppercase ${tone(f.status)}`}>{f.status}</span>
                </summary>
                <p className="pl-4 text-[10px] uppercase text-pixel-gray">
                  {f.source}
                  {f.authorAgentId ? ` · ${agentName(f.authorAgentId)}` : ''}
                  {f.packageKey ? ` · ${f.packageKey}` : ' · whole result'}
                  {f.triageReason ? ` · ${f.triageReason}` : ''}
                </p>
                <p className="whitespace-pre-wrap break-words pl-4 text-xs text-pixel-black">{f.body}</p>
              </details>
            ))}
          </div>
        </>
      )}

      {candidate && workshop.playbook === 'build' && (
        <>
          <p className={`${SECTION} mt-3`}>Sign-off · candidate {candidate.version}</p>
          <div className="flex flex-wrap gap-2" aria-label="Sign-off matrix">
            {workshop.members
              .filter((m) => !m.skipped)
              .map((m) => (
                <span
                  key={m.agentId}
                  className={`border px-1 font-pixel text-xs ${signed.has(m.agentId) ? 'border-pixel-green text-pixel-green' : 'border-dashed border-pixel-gray/60 text-pixel-gray'}`}
                >
                  {m.name} {signed.has(m.agentId) ? 'signed' : 'pending'}
                </span>
              ))}
          </div>
        </>
      )}

      {workshop.reports.length > 0 && (
        <details className="mt-3">
          <summary className={`${SECTION} cursor-pointer`}>Reports ({workshop.reports.length})</summary>
          <div className="flex flex-col gap-1">
            {workshop.reports.map((r, i) => (
              <div key={i} className="font-pixel text-xs">
                <span className="text-pixel-orange">{agentName(r.agentId).toUpperCase()}</span>{' '}
                <span className="uppercase text-pixel-gray">
                  {PHASE_LABEL[r.phase]}
                  {r.packageKey ? ` ${r.packageKey}` : ''}
                  {r.cycle > 0 ? ` · cycle ${r.cycle}` : ''}
                </span>
                <p className="whitespace-pre-wrap break-words pl-4 text-pixel-black">{reportText(r.report)}</p>
              </div>
            ))}
          </div>
        </details>
      )}
    </section>
  );
}

function reportText(report: Record<string, unknown> | null): string {
  if (!report) return '(no report)';
  if (typeof report.summary === 'string' && report.summary) return report.summary;
  if (typeof report.verdict === 'string') return `${report.verdict}${typeof report.comments === 'string' && report.comments ? `: ${report.comments}` : ''}`;
  if (typeof report.decision === 'string') return `${report.decision}${typeof report.comments === 'string' && report.comments ? `: ${report.comments}` : ''}`;
  return JSON.stringify(report);
}
