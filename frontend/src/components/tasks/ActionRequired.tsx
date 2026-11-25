'use client';

import type { HumanRequest } from '@/lib/human-requests';
import type { TaskWorkspace } from '@/lib/workspaces';
import { BracketButton, Rule, formatTime } from './task-detail-parts';

const CHOICE_META: Record<string, { label: string; hint: string; danger?: boolean }> = {
  continue: { label: 'CONTINUE', hint: 'run again on the worktree as it is now' },
  discard: { label: 'DISCARD CHANGES', hint: 'restore the worktree to how the run found it, then run again', danger: true },
  stop: { label: 'STOP', hint: 'end the run; the workspace stays locked until you reconcile it' },
  allow: { label: 'ALLOW', hint: 'let the agent go ahead' },
  deny: { label: 'DENY', hint: 'refuse; the agent carries on without it', danger: true },
  retry: { label: 'RETRY', hint: 'try again; you can leave a note for the member' },
  skip: { label: 'SKIP', hint: 'go on without it', danger: true },
  proceed: { label: 'GO AHEAD', hint: 'build it without the skipped work' },
  keep: { label: 'KEEP CHANGES', hint: 'take the worktree as it is and go on' },
  another_round: { label: 'ANOTHER ROUND', hint: 'fix the accepted findings once more' },
  sign_off: { label: 'SIGN OFF AS IS', hint: 'go to sign-off with the known issues' },
  approve: { label: 'APPROVE & MERGE', hint: 'merge this candidate into the base branch' },
  request_changes: { label: 'REQUEST CHANGES', hint: 'say what to change; the owners fix it before you are asked again', danger: true },
};

/** Choices that carry a note for the members. */
export const NOTE_CHOICES = new Set(['retry', 'request_changes']);

const REASSIGN = 'reassign:';

/** A choice's button label; reassignments name the member. */
export function choiceLabel(choice: string, agentName: (id: string | null) => string): string {
  if (choice.startsWith(REASSIGN)) return `REASSIGN TO ${agentName(choice.slice(REASSIGN.length)).toUpperCase()}`;
  return CHOICE_META[choice]?.label ?? choice.toUpperCase();
}

function count(value: unknown, noun: string): string | null {
  return typeof value === 'number' ? `${value} ${noun}${value === 1 ? '' : 's'}` : null;
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null;
}

interface ActionRequiredProps {
  requests: HumanRequest[];
  workspace: TaskWorkspace | null;
  agentName: (id: string | null) => string;
  /** A request is being answered; every button waits for it. */
  busy: boolean;
  onAnswer: (request: HumanRequest, choice: string) => void;
  onReconcile: () => void;
}

/**
 * Decisions waiting on a person for this task: retry decisions for runs that
 * lost their owner, permission requests from a running agent, and a workspace
 * left locked after a run was stopped.
 */
export function ActionRequired({ requests, workspace, agentName, busy, onAnswer, onReconcile }: ActionRequiredProps) {
  const retryPending = requests.some((r) => r.kind === 'retry');
  const locked = workspace?.status === 'quarantined' && !retryPending;
  if (requests.length === 0 && !locked) return null;

  return (
    <section aria-label="Action required">
      <Rule dashed />
      <p className="mb-2 font-pixel text-[10px] uppercase tracking-[0.2em] text-pixel-red">! Action required</p>
      <div className="flex flex-col gap-3">
        {requests.map((request) => (
          <div key={request.id} className="border-l-2 border-pixel-red pl-2 font-pixel">
            <RequestSummary request={request} agentName={agentName} />
            <div className="mt-1 flex flex-wrap justify-end gap-2">
              {request.choices.map((choice) => {
                const meta = CHOICE_META[choice] ?? { label: choice.toUpperCase(), hint: '' };
                return (
                  <span key={choice} title={meta.hint}>
                    <BracketButton danger={meta.danger} disabled={busy} onClick={() => onAnswer(request, choice)}>
                      {choiceLabel(choice, agentName)}
                    </BracketButton>
                  </span>
                );
              })}
            </div>
            {request.kind === 'retry' && (
              <ul className="mt-1 text-[10px] text-pixel-gray">
                {request.choices.map((choice) => (
                  <li key={choice}>
                    {CHOICE_META[choice]?.label ?? choice}: {CHOICE_META[choice]?.hint}
                  </li>
                ))}
              </ul>
            )}
          </div>
        ))}
        {locked && (
          <div className="border-l-2 border-pixel-red pl-2 font-pixel">
            <p className="text-sm text-pixel-black">WORKSPACE LOCKED</p>
            {workspace?.lastError && (
              <p className="whitespace-pre-wrap break-words text-xs text-pixel-gray">{workspace.lastError}</p>
            )}
            <div className="mt-1 flex justify-end" title="Re-check the worktree and unlock it">
              <BracketButton disabled={busy} onClick={onReconcile}>
                RECONCILE
              </BracketButton>
            </div>
          </div>
        )}
      </div>
    </section>
  );
}

function RequestSummary({ request, agentName }: { request: HumanRequest; agentName: (id: string | null) => string }) {
  const p = request.payload;
  const deadline = request.expiresAt ? formatTime(request.expiresAt) : null;

  if (request.kind === 'retry') {
    const facts = [count(p.controlPlaneWrites, 'platform write'), count(p.changedFiles, 'changed file')].filter(Boolean);
    return (
      <>
        <p className="text-sm text-pixel-black">RUN INTERRUPTED · {(text(p.agentName) ?? 'agent').toUpperCase()}</p>
        <p className="text-xs text-pixel-gray">
          The backend lost track of this run partway through{facts.length > 0 ? ` (${facts.join(', ')})` : ''}.
          {deadline && (
            <>
              {' '}Stops on its own at <span className="whitespace-nowrap">{deadline}</span> if nobody decides.
            </>
          )}
        </p>
      </>
    );
  }

  if (request.kind === 'permission') {
    const paths = Array.isArray(p.paths) ? p.paths.filter((x): x is string => typeof x === 'string') : [];
    const command = text(p.command);
    return (
      <>
        <p className="text-sm text-pixel-black">
          PERMISSION · {agentName(text(p.agentId)).toUpperCase()}
        </p>
        <p className="break-words text-xs text-pixel-black">{text(p.title) ?? text(p.toolKind) ?? 'Tool call'}</p>
        {command && <p className="break-all bg-pixel-black/5 px-1 text-xs text-pixel-black">$ {command}</p>}
        {paths.map((path) => (
          <p key={path} className="break-all text-[10px] text-pixel-gray">
            {path}
          </p>
        ))}
        {text(p.reason) && <p className="text-[10px] uppercase text-pixel-gray">{text(p.reason)}</p>}
        {deadline && (
          <p className="text-[10px] text-pixel-gray">
            Denied automatically at <span className="whitespace-nowrap">{deadline}</span>.
          </p>
        )}
      </>
    );
  }

  const who = (id: unknown) => agentName(text(id)).toUpperCase();
  const pkg = text(p.packageKey);
  switch (request.kind) {
    case 'package_blocked': {
      const cause: Record<string, string> = {
        blocked: `${who(p.agentId)} reported it blocked`,
        failed: `${who(p.agentId)}'s run failed`,
        cancelled: `${who(p.agentId)} ran out of time`,
        no_report: `${who(p.agentId)} gave no report, even asked again`,
        operation_failed: `the platform could not ${String(p.operation ?? 'finish an operation').replace('_', ' ')}`,
        owner_removed: 'its owner was removed',
        owner_skipped: 'its owner no longer takes part',
        dependency_skipped: `it depends on ${Array.isArray(p.dependencies) ? p.dependencies.join(', ') : 'a package'}, which was skipped`,
      };
      return (
        <>
          <p className="text-sm text-pixel-black">PACKAGE {pkg?.toUpperCase()} CANNOT GO ON</p>
          <p className="text-xs text-pixel-gray">{cause[String(p.cause)] ?? String(p.cause)}.</p>
          {text(p.reason) && <p className="break-words text-xs text-pixel-black">&quot;{text(p.reason)}&quot;</p>}
        </>
      );
    }
    case 'workspace_recovery':
      return (
        <>
          <p className="text-sm text-pixel-black">WORKTREE OF {who(p.agentId)} LOCKED</p>
          <p className="text-xs text-pixel-gray">A run there lost its owner; its agent may have kept writing. Keep what is there, or put it back.</p>
        </>
      );
    case 'member_failed':
      return (
        <>
          <p className="text-sm text-pixel-black">{who(p.agentId)} FAILED IN {String(p.phase ?? '').toUpperCase()}</p>
          <p className="text-xs text-pixel-gray">It gave no usable report ({String(p.outcome ?? 'no report')}).</p>
        </>
      );
    case 'plan_dispute':
      return (
        <>
          <p className="text-sm text-pixel-black">PLAN STILL DISPUTED</p>
          <p className="text-xs text-pixel-gray">Members still object to plan version {String(p.version ?? '')} after its revision.</p>
        </>
      );
    case 'fix_limit':
      return (
        <>
          <p className="text-sm text-pixel-black">FIX LIMIT REACHED</p>
          <p className="text-xs text-pixel-gray">{count(p.accepted, 'accepted finding')} still to fix after {String(p.cycle ?? '')} cycles.</p>
        </>
      );
    case 'approval':
      return (
        <>
          <p className="text-sm text-pixel-black">APPROVE CANDIDATE {String(p.version ?? '')}?</p>
          <p className="text-xs text-pixel-gray">
            {p.candidateId ? 'Every member signed it; approving merges it into the base branch.' : 'Approve the members\' work to finish the workshop.'}
            {typeof p.knownIssues === 'number' && p.knownIssues > 0 ? ` ${count(p.knownIssues, 'known issue')} remain.` : ''}
          </p>
        </>
      );
    case 'input':
      return (
        <>
          <p className="text-sm text-pixel-black">QUESTION{Array.isArray(p.questions) && p.questions.length > 1 ? 'S' : ''}</p>
          {(Array.isArray(p.questions) ? (p.questions as { agentId?: string; question?: string }[]) : [{ agentId: text(p.agentId) ?? undefined, question: text(p.question) ?? '' }]).map((q, i) => (
            <p key={i} className="break-words text-xs text-pixel-black">
              {who(q.agentId)}: {q.question}
            </p>
          ))}
        </>
      );
    default:
      return (
        <>
          <p className="text-sm uppercase text-pixel-black">{request.kind.replace('_', ' ')}</p>
          {text(p.error) && <p className="break-words text-xs text-pixel-gray">{text(p.error)}</p>}
        </>
      );
  }
}
