import type {
  CandidateStatus,
  DispatchPurpose,
  FindingSource,
  FindingStatus,
  PlanSource,
  DispatchStatus,
  HumanRequestKind,
  HumanRequestStatus,
  PlatformOpStatus,
  WorkPackageStatus,
  WorkshopPhase,
} from '../../db/schema';
import { agentPhase, FINISHED_PHASES, type AgentPhaseSpec } from './phases';
import { questionsOf } from './reports';

/**
 * The workshop engine's decision function. It reads a snapshot of one task's
 * workshop state and returns what should happen next; it does no IO. The
 * advancing transaction loads the state, applies the actions, and runs it
 * again later. Deciding on the state the actions produce must return nothing
 * new, so a repeated or interrupted advance is harmless.
 */

export interface MemberView {
  agentId: string;
  skipped: boolean;
}

export interface DispatchView {
  id: string;
  phase: WorkshopPhase;
  purpose: DispatchPurpose;
  packageKey: string;
  cycle: number;
  round: number;
  agentId: string | null;
  status: DispatchStatus;
  report: Record<string, unknown> | null;
  /** Start of the current running span; null before the first run starts or while paused. */
  startedAtMs: number | null;
  pausedAtMs: number | null;
  elapsedMs: number;
  timeoutMs: number;
  cancelRequested: boolean;
  /** The dispatch's run is interrupted or has an open request: the clock stops. */
  waitingOnPerson: boolean;
}

export interface RequestView {
  id: string;
  kind: HumanRequestKind;
  dedupeKey: string | null;
  status: HumanRequestStatus;
  payload: Record<string, unknown>;
  answer: Record<string, unknown> | null;
  /** Null for a request that does not expire. */
  expiresAtMs: number | null;
}

/** A recorded plan version. */
export interface PlanView {
  id: string;
  cycle: number;
  version: number;
  /** The plan-phase instance (task round) it was recorded in. */
  round: number;
  source: PlanSource;
  dispatchId: string | null;
}

/** A work package of the pinned plan. */
export interface PackageView {
  key: string;
  /** 0 for the plan's packages; the fix cycle for a fix package. */
  cycle: number;
  /** Null once the owner's agent was deleted. */
  ownerAgentId: string | null;
  dependsOn: string[];
  status: WorkPackageStatus;
  attempt: number;
  /** Conflicts resolved on the package branch so far. */
  resolves: number;
}

export const PACKAGE_OP_KINDS = ['branch_package', 'checkpoint', 'integrate', 'begin_resolve', 'finish_resolve', 'park_package'] as const;

export type PackageOpKind = (typeof PACKAGE_OP_KINDS)[number];

/**
 * A member worktree quarantined after a run there lost its owner: its agent
 * may still have been writing. A person decides what happens to it, unless
 * the run's dispatch was read-only (its worktree is put back) or an
 * interrupted run there already has its own retry request.
 */
export interface QuarantineView {
  workspaceId: string;
  agentId: string | null;
  /** The last agent run in the worktree; null when there was none. */
  runId: string | null;
  dispatchId: string | null;
  readOnly: boolean;
  /** The run pinned a before-state to put the worktree back to. */
  canDiscard: boolean;
  awaitingRetry: boolean;
}

export type RecoveryOpKind = 'reset_to_before' | 'reconcile_worktree';

/** A finding about a candidate, as the engine needs it. */
export interface FindingView {
  id: string;
  cycle: number;
  source: FindingSource;
  status: FindingStatus;
  authorAgentId: string | null;
  dispatchId: string | null;
  /** The person's request for changes that raised it. */
  requestId: string | null;
}

/** Fix cycles before a person is asked whether to go on. */
export const MAX_FIX_CYCLES = 3;

/** Phases whose members read the candidate in their own worktree. */
const CANDIDATE_PHASES: readonly WorkshopPhase[] = ['verify', 'triage', 'sign_off'];

export function checkoutCandidateKey(candidateId: string, agentId: string): string {
  return `checkout_candidate:${candidateId}:${agentId}`;
}

export function fixLimitKey(cycle: number): string {
  return `fix_limit:${cycle}`;
}

export function approvalKey(candidateId: string): string {
  return `approval:${candidateId}`;
}

export function mergeKey(candidateId: string): string {
  return `merge_candidate:${candidateId}`;
}

/**
 * Who reviews which of the plan's packages: each package goes to the next
 * member after its owner in roster order who is still taking part, never to
 * its owner. A package whose owner is gone goes to the first member left.
 */
export function assignReviews(
  members: MemberView[],
  packages: Pick<PackageView, 'key' | 'ownerAgentId' | 'status' | 'cycle'>[]
): Map<string, string[]> {
  const active = members.filter((m) => !m.skipped).map((m) => m.agentId);
  const roster = members.map((m) => m.agentId);
  const out = new Map<string, string[]>(active.map((id) => [id, []]));
  if (active.length < 2) return out;
  for (const p of packages) {
    if (p.cycle !== 0 || p.status === 'skipped') continue;
    const at = p.ownerAgentId ? roster.indexOf(p.ownerAgentId) : -1;
    let reviewer = active[0]!;
    if (at >= 0) {
      for (let step = 1; step <= roster.length; step += 1) {
        const next = roster[(at + step) % roster.length]!;
        if (next !== p.ownerAgentId && active.includes(next)) {
          reviewer = next;
          break;
        }
      }
    }
    out.get(reviewer)!.push(p.key);
  }
  return out;
}

/** The latest candidate recorded for the task. */
export interface CandidateView {
  id: string;
  version: number;
  cycle: number;
  round: number;
  status: CandidateStatus;
}

export type CheckOpKind = 'record_candidate' | 'run_checks';

export function recordCandidateKey(cycle: number, round: number): string {
  return `record_candidate:${cycle}:${round}`;
}

export function runChecksKey(candidateId: string): string {
  return `run_checks:${candidateId}`;
}

export function recoveryOpKey(kind: RecoveryOpKind, runId: string): string {
  return `${kind === 'reset_to_before' ? 'reset' : 'reconcile'}:${runId}`;
}

export function workspaceRecoveryKey(q: Pick<QuarantineView, 'workspaceId' | 'runId'>): string {
  return `workspace_recovery:${q.workspaceId}:${q.runId}`;
}

export interface WorkshopState {
  taskId: string;
  playbook: 'build' | 'solo';
  /** Null until the workshop starts. */
  phase: WorkshopPhase | null;
  cycle: number;
  round: number;
  leadAgentId: string;
  /** Frozen roster in speaking order. */
  members: MemberView[];
  parallelism: number;
  snapshotFrozen: boolean;
  /**
   * The members' worktrees: absent before any are asked for (always, for a
   * workshop without a repository), preparing while their operations run,
   * ready once all are prepared, cleaning and cleaned after the workshop ends.
   */
  worktrees: WorktreeState;
  hasRepository: boolean;
  dispatches: DispatchView[];
  requests: RequestView[];
  plans: PlanView[];
  /** A plan has been pinned and its work packages written. */
  planPinned: boolean;
  /** The pinned plan's packages, in plan order. */
  packages: PackageView[];
  /** Status of each package operation asked for, by operation key. */
  packageOps: Record<string, PlatformOpStatus>;
  /** When each failed package operation last failed, by operation key. */
  opFailedAtMs: Record<string, number>;
  /** Quarantined member worktrees. */
  quarantines: QuarantineView[];
  /** The latest candidate; null before the first is recorded. */
  candidate: CandidateView | null;
  findings: FindingView[];
  /** The frozen base commit; null without a repository. */
  baseCommit: string | null;
  /** The integration worktree's head as last recorded; null without a repository. */
  integrationHead: string | null;
  nowMs: number;
}

export type WorktreeState = 'absent' | 'preparing' | 'ready' | 'cleaning' | 'cleaned';

export interface EngineSettings {
  readOnlyTimeoutMs: number;
  writeTimeoutMs: number;
  /** How long the members' explore questions wait for a person before Plan goes ahead without answers. */
  questionsTtlMs: number;
}

export type MemberFailedChoice = 'retry' | 'skip' | 'stop';

export type Action =
  | { type: 'freeze_snapshot' }
  | { type: 'prepare_worktrees' }
  | { type: 'cleanup_worktrees' }
  | {
      type: 'dispatch';
      phase: WorkshopPhase;
      purpose: DispatchPurpose;
      agentId: string;
      packageKey: string;
      cycle: number;
      round: number;
      readOnly: boolean;
      timeoutMs: number;
    }
  | { type: 'cancel_dispatch'; dispatchId: string; reason: 'timeout' }
  | { type: 'pause_dispatch'; dispatchId: string }
  | { type: 'resume_dispatch'; dispatchId: string }
  | {
      type: 'open_request';
      kind: HumanRequestKind;
      dedupeKey: string;
      payload: Record<string, unknown>;
      choices: string[];
      /** Omitted for requests that wait until a person answers. */
      ttlMs?: number;
    }
  | { type: 'expire_request'; requestId: string }
  | { type: 'skip_member'; agentId: string }
  | { type: 'record_plan'; version: number; round: number; source: PlanSource; dispatchId: string | null }
  | { type: 'pin_plan'; planId: string }
  | {
      type: 'package_op';
      kind: PackageOpKind;
      packageKey: string;
      opKey: string;
      /** Where a package branch starts; set for branch_package only. */
      startCommit?: string;
    }
  | { type: 'retry_op'; opKey: string }
  | { type: 'recover_worktree'; kind: RecoveryOpKind; workspaceId: string; runId: string; opKey: string }
  | { type: 'check_op'; kind: CheckOpKind; opKey: string; candidateId?: string }
  | { type: 'checkout_candidate'; agentId: string; candidateId: string; opKey: string }
  | { type: 'record_findings'; dispatchIds: string[] }
  | { type: 'apply_triage'; dispatchId: string }
  | { type: 'plan_fixes'; cycle: number }
  | { type: 'close_fixes'; cycle: number }
  | { type: 'reopen_findings'; findingIds: string[] }
  | { type: 'record_signoffs'; candidateId: string; dispatchIds: string[] }
  | { type: 'record_approval'; candidateId: string; requestId: string }
  | { type: 'record_person_finding'; requestId: string; candidateId: string | null }
  | { type: 'merge_candidate'; candidateId: string; opKey: string }
  | { type: 'reassign_package'; packageKey: string; agentId: string }
  | { type: 'skip_package'; packageKey: string }
  | { type: 'transition'; from: WorkshopPhase | null; to: WorkshopPhase; cycle: number; round: number; cause: Record<string, unknown> }
  | { type: 'stop'; reason: string };

const UNFINISHED: readonly DispatchStatus[] = ['pending', 'running'];
const SETTLED_OK: readonly DispatchStatus[] = ['reported', 'skipped'];

export function questionsKey(cycle: number): string {
  return `questions:explore:${cycle}`;
}

export function planDisputeKey(cycle: number): string {
  return `plan_dispute:${cycle}`;
}

export function memberFailedKey(phase: WorkshopPhase, cycle: number, round: number, agentId: string): string {
  return `member_failed:${phase}:${cycle}:${round}:${agentId}`;
}

/**
 * Why a package cannot go on, one request per occasion: a dispatch that
 * ended without its work (failed, cancelled, no report, or reported
 * blocked), an operation that kept failing, an owner no longer taking part,
 * or a dependency that was skipped.
 */
export const packageBlockedKey = {
  dispatch: (dispatchId: string) => `package_blocked:${dispatchId}`,
  /** Each failure of an operation retried before is a new occasion. */
  operation: (opKey: string, failedAtMs: number) => `package_blocked:op:${opKey}:${failedAtMs}`,
  owner: (cycle: number, p: Pick<PackageView, 'key' | 'attempt'>) => `package_blocked:owner:${cycle}:${p.key}:${p.attempt}`,
  dependency: (cycle: number, p: Pick<PackageView, 'key' | 'attempt'>) => `package_blocked:dependency:${cycle}:${p.key}:${p.attempt}`,
};

export const REASSIGN_PREFIX = 'reassign:';

/** One operation of each kind per package attempt, cycle and resolve: a package goes back to integration after each resolve. */
export function packageOpKey(kind: PackageOpKind, cycle: number, pkg: Pick<PackageView, 'key' | 'attempt' | 'resolves'>): string {
  return `${kind}:${cycle}:${pkg.attempt}:${pkg.key}${pkg.resolves > 0 ? `:r${pkg.resolves}` : ''}`;
}

/** Running time so far, excluding paused spans. */
export function elapsedMs(d: Pick<DispatchView, 'elapsedMs' | 'startedAtMs' | 'pausedAtMs'>, nowMs: number): number {
  const span = d.startedAtMs !== null && d.pausedAtMs === null ? Math.max(0, nowMs - d.startedAtMs) : 0;
  return d.elapsedMs + span;
}

export function decide(state: WorkshopState, settings: EngineSettings): Action[] {
  if (state.phase === null) return [];
  if (FINISHED_PHASES.includes(state.phase)) {
    return state.worktrees === 'ready' ? [{ type: 'cleanup_worktrees' }] : [];
  }
  if (state.phase === 'brief') return decideBrief(state);
  const recovery = decideQuarantines(state);
  if (recovery.stop) return [recovery.stop];
  if (state.phase === 'check') return [...recovery.actions, ...decideCheck(state)];
  if (state.phase === 'approval') return [...recovery.actions, ...decideApproval(state)];
  if (state.phase === 'merge') return [...recovery.actions, ...decideMerge(state)];
  const spec = agentPhase(state.phase);
  // Platform phases (approval, merge) arrive with their steps.
  if (!spec) return recovery.actions;
  if (state.phase === 'build' || state.phase === 'fix') {
    return [...recovery.actions, ...decideBuild(state, spec, settings, recovery.held)];
  }
  return [...recovery.actions, ...decideAgentPhase(state, spec, settings)];
}

/**
 * Quarantined worktrees, one incident one request: a read-only dispatch's
 * worktree is put back to its run's before-state (or re-read, without one)
 * on its own; for a writing one a person keeps or discards what is there, or
 * stops the workshop. An interrupted run's retry request already covers its
 * worktree. Returns the members whose worktree is held until then.
 */
function decideQuarantines(state: WorkshopState): { actions: Action[]; held: Set<string>; stop?: Action } {
  const actions: Action[] = [];
  const held = new Set<string>();
  const recover = (q: QuarantineView, kind: RecoveryOpKind) => {
    const opKey = recoveryOpKey(kind, q.runId!);
    if (!state.packageOps[opKey]) actions.push({ type: 'recover_worktree', kind, workspaceId: q.workspaceId, runId: q.runId!, opKey });
  };
  for (const q of state.quarantines) {
    if (q.agentId) held.add(q.agentId);
    if (q.awaitingRetry || !q.runId) continue;
    if (q.readOnly) {
      recover(q, q.canDiscard ? 'reset_to_before' : 'reconcile_worktree');
      continue;
    }
    const key = workspaceRecoveryKey(q);
    const request = requestFor(state, key);
    if (!request) {
      actions.push({
        type: 'open_request',
        kind: 'workspace_recovery',
        dedupeKey: key,
        payload: { workspaceId: q.workspaceId, agentId: q.agentId, runId: q.runId, dispatchId: q.dispatchId },
        choices: q.canDiscard ? ['keep', 'discard', 'stop'] : ['keep', 'stop'],
      });
      continue;
    }
    if (request.status !== 'answered') continue;
    const choice = choiceOf(request);
    if (choice === 'stop') return { actions, held, stop: { type: 'stop', reason: 'Stopped over a quarantined worktree' } };
    if (choice === 'keep') recover(q, 'reconcile_worktree');
    else if (choice === 'discard' && q.canDiscard) recover(q, 'reset_to_before');
  }
  return { actions, held };
}

/**
 * Check takes the integration head as this round's candidate and has the
 * platform run the checks against it. A candidate that passes goes on to
 * Verify (to Approval in a solo workshop); one that fails goes to Fix, a new
 * cycle, with its failed checks as findings. Without a repository there is
 * nothing to check.
 */
function decideCheck(state: WorkshopState): Action[] {
  const nextPhase = state.playbook === 'solo' ? 'approval' : 'verify';
  if (!state.hasRepository) return [transition(state, nextPhase, nextRound(state), { settled: 'check', checks: 'none' })];
  const c = state.candidate;
  const current = c && c.status !== 'void' && c.cycle === state.cycle && c.round >= state.round ? c : null;
  if (!current) {
    const opKey = recordCandidateKey(state.cycle, state.round);
    return state.packageOps[opKey] ? [] : [{ type: 'check_op', kind: 'record_candidate', opKey }];
  }
  if (current.status === 'checking') {
    const opKey = runChecksKey(current.id);
    return state.packageOps[opKey] ? [] : [{ type: 'check_op', kind: 'run_checks', opKey, candidateId: current.id }];
  }
  if (current.status === 'passed') {
    return [transition(state, nextPhase, nextRound(state), { settled: 'check', candidate: current.version })];
  }
  return toFix(state, { settled: 'check', candidate: current.version, checks: 'failed' });
}

/** Dispatches whose work a person discarded from a quarantined worktree: reported, but to be done again. */
function discardedDispatches(state: WorkshopState): Set<unknown> {
  return new Set(
    state.requests
      .filter((r) => r.kind === 'workspace_recovery' && r.status === 'answered' && choiceOf(r) === 'discard')
      .map((r) => r.payload.dispatchId)
  );
}

/** Solo has no plan phase: its one member builds the brief as a single package. */
function decideBrief(state: WorkshopState): Action[] {
  if (!state.snapshotFrozen) return [{ type: 'freeze_snapshot' }];
  if (state.hasRepository && state.worktrees === 'absent') return [{ type: 'prepare_worktrees' }];
  // Their operations report back when they settle; nothing to do until then.
  if (state.hasRepository && state.worktrees !== 'ready') return [];
  if (state.playbook === 'build') return [transition(state, 'explore', 0, { brief: 'ready' })];
  const plan = plansInCycle(state)[0];
  if (!plan) return [{ type: 'record_plan', version: 1, round: 0, source: 'solo', dispatchId: null }];
  return pinAndBuild(state, plan, { brief: 'ready', plan: plan.version, source: plan.source });
}

function participantsOf(state: WorkshopState, spec: AgentPhaseSpec): string[] {
  const active = state.members.filter((m) => !m.skipped).map((m) => m.agentId);
  if (state.phase === 'verify') return verifiers(state, active);
  switch (spec.participants) {
    case 'lead':
      return [state.leadAgentId];
    case 'others':
      return active.filter((id) => id !== state.leadAgentId);
    case 'all':
    case 'signers':
      return active;
  }
}

/**
 * Who verifies a candidate: every member taking part, the first time the
 * result is reviewed; after a fix, only the members whose findings it fixed.
 */
function verifiers(state: WorkshopState, active: string[]): string[] {
  const reviewedBefore = state.dispatches.some((d) => d.purpose === 'verify' && d.status === 'reported' && d.cycle < state.cycle);
  if (!reviewedBefore) return active;
  const authors = new Set(
    state.findings.filter((f) => f.cycle === state.cycle - 1 && f.status === 'fixed' && f.source !== 'check').map((f) => f.authorAgentId)
  );
  return active.filter((id) => authors.has(id));
}

/** A participant's latest dispatch in the current phase instance, for one package in Build. */
function slotOf(state: WorkshopState, spec: AgentPhaseSpec, agentId: string, packageKey = ''): DispatchView | undefined {
  let latest: DispatchView | undefined;
  for (const d of state.dispatches) {
    if (d.phase !== state.phase || d.purpose !== spec.purpose || d.agentId !== agentId || d.packageKey !== packageKey) continue;
    if (d.cycle !== state.cycle || d.round < state.round) continue;
    if (!latest || d.round > latest.round) latest = d;
  }
  return latest;
}

function noReportsInInstance(state: WorkshopState, spec: AgentPhaseSpec, agentId: string, packageKey = ''): number {
  return state.dispatches.filter(
    (d) =>
      d.phase === state.phase &&
      d.purpose === spec.purpose &&
      d.agentId === agentId &&
      d.packageKey === packageKey &&
      d.cycle === state.cycle &&
      d.round >= state.round &&
      d.status === 'no_report'
  ).length;
}

function requestFor(state: WorkshopState, dedupeKey: string): RequestView | undefined {
  return state.requests.find((r) => r.dedupeKey === dedupeKey);
}

function choiceOf(request: RequestView): string | undefined {
  const choice = request.answer?.choice;
  return typeof choice === 'string' ? choice : undefined;
}

function decideAgentPhase(state: WorkshopState, spec: AgentPhaseSpec, settings: EngineSettings): Action[] {
  const phase = state.phase!;
  const actions: Action[] = [];
  const timeoutMs = spec.readOnly ? settings.readOnlyTimeoutMs : settings.writeTimeoutMs;
  let unfinished = state.dispatches.filter((d) => UNFINISHED.includes(d.status)).length;
  let allSettled = true;
  let leadGaveUp = false;

  const candidate = CANDIDATE_PHASES.includes(phase) && state.hasRepository ? state.candidate : null;
  /** A member reading the candidate first has their worktree put on it. */
  const atCandidate = (agentId: string) => {
    if (!candidate) return true;
    const opKey = checkoutCandidateKey(candidate.id, agentId);
    const status = state.packageOps[opKey];
    if (!status) actions.push({ type: 'checkout_candidate', agentId, candidateId: candidate.id, opKey });
    return status === 'done';
  };
  const dispatchAt = (agentId: string, round: number) => {
    if (unfinished >= state.parallelism || !atCandidate(agentId)) return;
    unfinished += 1;
    actions.push({
      type: 'dispatch',
      phase,
      purpose: spec.purpose,
      agentId,
      packageKey: '',
      cycle: state.cycle,
      round,
      readOnly: spec.readOnly,
      timeoutMs,
    });
  };

  for (const agentId of participantsOf(state, spec)) {
    const slot = slotOf(state, spec, agentId);
    if (!slot) {
      allSettled = false;
      dispatchAt(agentId, state.round);
      continue;
    }
    if (SETTLED_OK.includes(slot.status)) continue;
    // A lead who gave no acceptable plan, asked twice, has not failed: the plan degrades or goes to a person.
    if (spec.purpose === 'plan' && slot.status === 'no_report' && noReportsInInstance(state, spec, agentId) > 1) {
      leadGaveUp = true;
      continue;
    }
    allSettled = false;

    if (UNFINISHED.includes(slot.status)) {
      actions.push(...clockActions(state, slot));
      continue;
    }

    // no_report, failed, or cancelled without a report
    const firstMiss = slot.status === 'no_report' && noReportsInInstance(state, spec, agentId) === 1;
    if (firstMiss) {
      dispatchAt(agentId, slot.round + 1);
      continue;
    }
    const key = memberFailedKey(phase, state.cycle, slot.round, agentId);
    const request = requestFor(state, key);
    if (!request) {
      const isLead = agentId === state.leadAgentId;
      actions.push({
        type: 'open_request',
        kind: 'member_failed',
        dedupeKey: key,
        payload: { phase, agentId, dispatchId: slot.id, outcome: slot.status },
        choices: isLead ? ['retry', 'stop'] : ['retry', 'skip', 'stop'],
      });
      continue;
    }
    if (request.status !== 'answered') continue;
    const choice = choiceOf(request);
    if (choice === 'retry') dispatchAt(agentId, slot.round + 1);
    else if (choice === 'skip' && agentId !== state.leadAgentId) actions.push({ type: 'skip_member', agentId });
    else if (choice === 'stop') return [{ type: 'stop', reason: `Stopped after ${agentId} failed in ${phase}` }];
  }

  if (allSettled) actions.push(...exitAgentPhase(state, spec, settings, leadGaveUp));
  return actions;
}

/** Timeout and pause bookkeeping for a dispatch that is queued or running. */
function clockActions(state: WorkshopState, d: DispatchView): Action[] {
  if (d.status !== 'running') return [];
  if (d.waitingOnPerson && d.pausedAtMs === null) return [{ type: 'pause_dispatch', dispatchId: d.id }];
  if (!d.waitingOnPerson && d.pausedAtMs !== null) return [{ type: 'resume_dispatch', dispatchId: d.id }];
  if (!d.cancelRequested && d.pausedAtMs === null && elapsedMs(d, state.nowMs) > d.timeoutMs) {
    return [{ type: 'cancel_dispatch', dispatchId: d.id, reason: 'timeout' }];
  }
  return [];
}

function transition(
  state: WorkshopState,
  to: WorkshopPhase,
  round: number,
  cause: Record<string, unknown>
): Action {
  return { type: 'transition', from: state.phase, to, cycle: state.cycle, round, cause };
}

/** Where an agent phase leads once every participant has settled. */
function exitAgentPhase(
  state: WorkshopState,
  spec: AgentPhaseSpec,
  settings: EngineSettings,
  leadGaveUp: boolean
): Action[] {
  switch (state.phase) {
    case 'explore':
      return exitExplore(state, spec, settings);
    case 'plan':
      return exitPlan(state, spec, leadGaveUp);
    case 'plan_review':
      return exitPlanReview(state, spec);
    case 'verify':
      return exitVerify(state, spec);
    case 'triage':
      return exitTriage(state, spec);
    case 'sign_off':
      return exitSignOff(state, spec);
    default:
      return [];
  }
}

/**
 * Every member signs the same candidate, or the refusals go back to triage
 * with the findings they stand on: raised ones written, cited ones opened
 * again. Signed, it waits on a person's approval.
 */
function exitSignOff(state: WorkshopState, spec: AgentPhaseSpec): Action[] {
  const slots = participantsOf(state, spec).flatMap((agentId) => {
    const slot = slotOf(state, spec, agentId);
    return slot?.status === 'reported' ? [slot] : [];
  });
  const refusals = slots.filter((d) => d.report?.decision === 'refuse');
  if (refusals.length > 0) {
    const actions: Action[] = [];
    const pending = unrecorded(state, spec);
    if (pending.length > 0) actions.push({ type: 'record_findings', dispatchIds: pending });
    const cited = refusals
      .map((d) => d.report?.finding)
      .filter((id): id is string => typeof id === 'string' && state.findings.some((f) => f.id === id && f.status !== 'open'));
    if (cited.length > 0) actions.push({ type: 'reopen_findings', findingIds: [...new Set(cited)] });
    actions.push(transition(state, 'triage', nextRound(state), { settled: 'sign_off', refusals: refusals.length }));
    return actions;
  }
  const candidate = state.candidate;
  const signatures: Action[] = candidate ? [{ type: 'record_signoffs', candidateId: candidate.id, dispatchIds: slots.map((d) => d.id) }] : [];
  return [...signatures, transition(state, 'approval', nextRound(state), { settled: 'sign_off', signed: slots.length })];
}

/**
 * A person approves the candidate, asks for changes (a finding the owners
 * fix), or stops. The approval is pinned to the candidate, and a candidate
 * found void goes back to Check. Without a repository there is no candidate:
 * the person approves the members' reports, and the workshop is done.
 */
function decideApproval(state: WorkshopState): Action[] {
  const c = state.hasRepository ? state.candidate : null;
  if (state.hasRepository && (!c || c.status === 'void')) {
    return [transition(state, 'check', nextRound(state), { settled: 'approval', candidate: 'void' })];
  }
  const key = approvalKey(c ? c.id : `cycle-${state.cycle}-${state.round}`);
  const request = requestFor(state, key);
  if (!request) {
    const knownIssues = state.findings.filter((f) => f.status === 'accepted').length;
    return [
      {
        type: 'open_request',
        kind: 'approval',
        dedupeKey: key,
        payload: c ? { candidateId: c.id, version: c.version, status: c.status, knownIssues } : { knownIssues },
        choices: ['approve', 'request_changes', 'stop'],
      },
    ];
  }
  if (request.status !== 'answered') return [];
  const choice = choiceOf(request);
  if (choice === 'approve' && !c) return [transition(state, 'done', state.round, { settled: 'approval', approval: request.id })];
  if (choice === 'approve' && c) {
    return [
      { type: 'record_approval', candidateId: c.id, requestId: request.id },
      transition(state, 'merge', nextRound(state), { settled: 'approval', candidate: c.version, approval: request.id }),
    ];
  }
  if (choice === 'request_changes') {
    if (!state.findings.some((f) => f.requestId === request.id)) {
      return [{ type: 'record_person_finding', requestId: request.id, candidateId: c?.id ?? null }];
    }
    return toFix(state, { settled: 'approval', changesRequested: request.id });
  }
  return choice === 'stop' ? [{ type: 'stop', reason: 'Stopped at approval' }] : [];
}

/**
 * The platform merges the approved candidate into the base branch. A
 * candidate the integration branch moved on from, or whose base moved and
 * was brought in, is void and goes back to Check.
 */
function decideMerge(state: WorkshopState): Action[] {
  const c = state.candidate;
  if (c?.status === 'merged') return [transition(state, 'done', state.round, { settled: 'merge', candidate: c.version })];
  if (!c || c.status === 'void') return [transition(state, 'check', nextRound(state), { settled: 'merge', candidate: 'void' })];
  const opKey = mergeKey(c.id);
  return state.packageOps[opKey] ? [] : [{ type: 'merge_candidate', candidateId: c.id, opKey }];
}

/** The reported dispatches of the phase instance whose findings are not all written yet. */
function unrecorded(state: WorkshopState, spec: AgentPhaseSpec): string[] {
  return participantsOf(state, spec).flatMap((agentId) => {
    const slot = slotOf(state, spec, agentId);
    if (slot?.status !== 'reported') return [];
    const raised = Array.isArray(slot.report?.findings) ? slot.report.findings.length : 0;
    const written = state.findings.filter((f) => f.dispatchId === slot.id).length;
    return raised > written ? [slot.id] : [];
  });
}

/** Verify writes what the members found, then has the lead triage it, or goes to Sign-off when nothing is open. */
function exitVerify(state: WorkshopState, spec: AgentPhaseSpec): Action[] {
  const pending = unrecorded(state, spec);
  if (pending.length > 0) return [{ type: 'record_findings', dispatchIds: pending }];
  const open = state.findings.filter((f) => f.status === 'open').length;
  if (open > 0) return [transition(state, 'triage', nextRound(state), { settled: 'verify', open })];
  return [transition(state, 'sign_off', nextRound(state), { settled: 'verify', open: 0 })];
}

/** Triage applies the lead's decisions, then sends what was accepted to Fix, or the candidate to Sign-off. */
function exitTriage(state: WorkshopState, spec: AgentPhaseSpec): Action[] {
  const slot = slotOf(state, spec, state.leadAgentId);
  if (slot?.status === 'reported' && state.findings.some((f) => f.status === 'open')) {
    return [{ type: 'apply_triage', dispatchId: slot.id }];
  }
  const accepted = state.findings.filter((f) => f.status === 'accepted').length;
  if (accepted > 0) return toFix(state, { settled: 'triage', accepted });
  return [transition(state, 'sign_off', nextRound(state), { settled: 'triage', accepted: 0 })];
}

/**
 * Accepted findings go to Fix in the next cycle. Past the last fix cycle a
 * person decides: another round, Sign-off with the known issues, or stop.
 */
function toFix(state: WorkshopState, cause: Record<string, unknown>): Action[] {
  const fix = (): Action => ({ type: 'transition', from: state.phase, to: 'fix', cycle: state.cycle + 1, round: 0, cause });
  if (state.cycle + 1 <= MAX_FIX_CYCLES) return [fix()];
  const key = fixLimitKey(state.cycle);
  const request = requestFor(state, key);
  if (!request) {
    const accepted = state.findings.filter((f) => f.status === 'accepted').length;
    return [
      {
        type: 'open_request',
        kind: 'fix_limit',
        dedupeKey: key,
        payload: { cycle: state.cycle, accepted },
        choices: ['another_round', 'sign_off', 'stop'],
      },
    ];
  }
  if (request.status !== 'answered') return [];
  const choice = choiceOf(request);
  if (choice === 'another_round') return [fix()];
  if (choice === 'sign_off') {
    return [transition(state, 'sign_off', nextRound(state), { ...cause, fixLimit: request.id, knownIssues: true })];
  }
  return choice === 'stop' ? [{ type: 'stop', reason: 'Stopped at the fix limit' }] : [];
}

/**
 * Explore ends in Plan. Questions the members put in their reports go to a
 * person first, all in one request; Plan waits for the answer, or goes ahead
 * without one once the request expires.
 */
function exitExplore(state: WorkshopState, spec: AgentPhaseSpec, settings: EngineSettings): Action[] {
  const questions = participantsOf(state, spec).flatMap((agentId) => {
    const slot = slotOf(state, spec, agentId);
    return slot?.status === 'reported' ? questionsOf(slot.report).map((question) => ({ agentId, question })) : [];
  });
  if (questions.length === 0) return [transition(state, 'plan', 0, { settled: 'explore' })];

  const key = questionsKey(state.cycle);
  const request = requestFor(state, key);
  if (!request) {
    return [
      {
        type: 'open_request',
        kind: 'input',
        dedupeKey: key,
        payload: { phase: 'explore', cycle: state.cycle, questions },
        choices: [],
        ttlMs: settings.questionsTtlMs,
      },
    ];
  }
  if (request.status === 'open') {
    const overdue = request.expiresAtMs !== null && request.expiresAtMs <= state.nowMs;
    return overdue ? [{ type: 'expire_request', requestId: request.id }] : [];
  }
  const answered = request.status === 'answered';
  return [transition(state, 'plan', 0, { settled: 'explore', questions: request.id, answered })];
}

function plansInCycle(state: WorkshopState): PlanView[] {
  return state.plans.filter((p) => p.cycle === state.cycle).sort((a, b) => a.version - b.version);
}

/** A round above every round used in the cycle, so a phase entered again never reuses a dispatch key. */
function nextRound(state: WorkshopState): number {
  return Math.max(state.round, ...state.dispatches.filter((d) => d.cycle === state.cycle).map((d) => d.round)) + 1;
}

const othersLeft = (state: WorkshopState) => state.members.some((m) => !m.skipped && m.agentId !== state.leadAgentId);

/**
 * Plan records the lead's plan as the next version, then sends it to the
 * other members for review, or straight to Build when none are left. A lead
 * who gave no acceptable plan after being asked again gets one package for
 * the whole task (degraded) the first time; during a revision, the plan as
 * it stands goes to a person.
 */
function exitPlan(state: WorkshopState, spec: AgentPhaseSpec, leadGaveUp: boolean): Action[] {
  const versions = plansInCycle(state);
  const recorded = versions.find((p) => p.round === state.round);
  if (!recorded) {
    const slot = slotOf(state, spec, state.leadAgentId);
    if (slot?.status === 'reported') {
      return [{ type: 'record_plan', version: versions.length + 1, round: state.round, source: 'lead', dispatchId: slot.id }];
    }
    if (!leadGaveUp) return [];
    if (versions.length === 0) {
      return [{ type: 'record_plan', version: 1, round: state.round, source: 'degraded', dispatchId: null }];
    }
    return decidePlanDispute(state, versions.at(-1)!);
  }
  const cause = { settled: 'plan', plan: recorded.version, source: recorded.source };
  if (!othersLeft(state)) return pinAndBuild(state, recorded, cause);
  return [transition(state, 'plan_review', versions.length > 1 ? nextRound(state) : 0, cause)];
}

/** Every reviewer approves: the plan goes ahead. Objections get one revision, then a person decides. */
function exitPlanReview(state: WorkshopState, spec: AgentPhaseSpec): Action[] {
  const versions = plansInCycle(state);
  const latest = versions.at(-1);
  if (!latest) return [];
  const objections = participantsOf(state, spec).filter((agentId) => {
    const slot = slotOf(state, spec, agentId);
    return slot?.status === 'reported' && slot.report?.verdict === 'object';
  }).length;
  if (objections === 0) return pinAndBuild(state, latest, { settled: 'plan_review', plan: latest.version });
  if (versions.length < 2) {
    return [transition(state, 'plan', nextRound(state), { settled: 'plan_review', plan: latest.version, objections })];
  }
  return decidePlanDispute(state, latest);
}

function decidePlanDispute(state: WorkshopState, plan: PlanView): Action[] {
  const key = planDisputeKey(state.cycle);
  const request = requestFor(state, key);
  if (!request) {
    return [
      {
        type: 'open_request',
        kind: 'plan_dispute',
        dedupeKey: key,
        payload: { cycle: state.cycle, planId: plan.id, version: plan.version },
        choices: ['proceed', 'stop'],
      },
    ];
  }
  if (request.status !== 'answered') return [];
  const choice = choiceOf(request);
  if (choice === 'proceed') {
    return pinAndBuild(state, plan, { settled: state.phase, plan: plan.version, dispute: request.id });
  }
  return choice === 'stop' ? [{ type: 'stop', reason: 'Stopped over a disputed plan' }] : [];
}

function pinAndBuild(state: WorkshopState, plan: PlanView, cause: Record<string, unknown>): Action[] {
  return [...(state.planPinned ? [] : [{ type: 'pin_plan' as const, planId: plan.id }]), transition(state, 'build', 0, cause)];
}

/**
 * Build schedules the pinned plan's packages. A package starts once every
 * package it depends on is in; an owner builds one package at a time, and
 * different owners build side by side up to the parallelism. On a repository
 * a package is branched in its owner's worktree (from the base, or from the
 * integration head once its dependencies are merged), built, checkpointed,
 * and merged into the integration branch; without one, it is in once its
 * owner reports. A package that conflicts with the integration branch goes
 * back to its owner, ahead of their next package: the platform merges the
 * integration head into the package branch, the owner resolves it there, and
 * the platform commits the merge and integrates the package again.
 *
 * A package that cannot go on goes to a person (package_blocked): its build
 * or resolve ended without the work, an operation on it kept failing, its
 * owner no longer takes part, or a package it depends on was skipped. The
 * person retries it (with a note for the owner), reassigns it to another
 * member, who continues from the branch, skips it, or stops the workshop.
 * Before a package moves on without its owner, the owner's work is set
 * aside on its branch. Build ends in Check once every package is in or
 * skipped.
 */
function decideBuild(state: WorkshopState, spec: AgentPhaseSpec, settings: EngineSettings, held: Set<string> = new Set()): Action[] {
  const fixing = state.phase === 'fix';
  const packages = state.packages.filter((p) => p.cycle === state.cycle);
  if (fixing && packages.length === 0) {
    // Fix packages come from the accepted findings; with none left there is nothing to fix.
    if (state.findings.some((f) => f.status === 'accepted')) return [{ type: 'plan_fixes', cycle: state.cycle }];
    return [{ type: 'close_fixes', cycle: state.cycle }, transition(state, 'check', nextRound(state), { settled: 'fix', packages: 0 })];
  }
  // A pinned plan always has packages; with none there is nothing to schedule.
  if (packages.length === 0) return [];
  const purposeOfBuild: 'build' | 'fix' = fixing ? 'fix' : 'build';
  const actions: Action[] = [];
  const onRepository = state.hasRepository;
  let unfinished = state.dispatches.filter((d) => UNFINISHED.includes(d.status)).length;
  const byKey = new Map(packages.map((p) => [p.key, p]));
  const opOf = (kind: PackageOpKind, p: PackageView) => state.packageOps[packageOpKey(kind, state.cycle, p)];
  const inFlight = (status: PlatformOpStatus | undefined) => status === 'wanted' || status === 'running';
  const isIn = (p: PackageView) => {
    if (onRepository) return p.status === 'integrated';
    const latest = buildWork(state, p, purposeOfBuild).latest;
    return latest?.status === 'reported' && !isBlockedReport(latest);
  };
  const settled = (p: PackageView) => p.status === 'skipped' || isIn(p);
  const discarded = discardedDispatches(state);
  const taking = (agentId: string | null) => agentId !== null && state.members.some((m) => m.agentId === agentId && !m.skipped);
  // The owner's worktree is taken from the package's branch until its checkpoint, again while a conflict is resolved on it, and while the package is set aside.
  const holdsOwner = (p: PackageView) =>
    inFlight(opOf('park_package', p)) ||
    (onRepository
      ? p.status === 'branched' ||
        p.status === 'resolving' ||
        (p.status === 'pending' && opOf('branch_package', p) !== undefined) ||
        (p.status === 'conflicted' && opOf('begin_resolve', p) !== undefined)
      : buildWork(state, p, purposeOfBuild).latest !== undefined && !settled(p));
  const busy = new Set<string | null>([...held, ...packages.filter(holdsOwner).map((p) => p.ownerAgentId)]);
  // A conflict waiting for its owner's worktree goes before that owner's next package.
  const owed = new Set(
    packages.filter((p) => p.status === 'conflicted' && opOf('begin_resolve', p) === undefined).map((p) => p.ownerAgentId)
  );
  /** A skipped dependency is passed over only once a person said to go ahead without it. */
  const waived = (p: PackageView) => {
    const request = requestFor(state, packageBlockedKey.dependency(state.cycle, p));
    return request?.status === 'answered' && choiceOf(request) === 'proceed';
  };
  // A package with a skipped dependency is asked about before it gets here.
  const canStart = (p: PackageView) =>
    !busy.has(p.ownerAgentId) &&
    !owed.has(p.ownerAgentId) &&
    p.dependsOn.every((key) => {
      const dep = byKey.get(key);
      return dep !== undefined && (isIn(dep) || dep.status === 'skipped');
    });

  const dispatchAt = (p: PackageView, purpose: 'build' | 'fix' | 'resolve', round: number) => {
    if (unfinished >= state.parallelism) return;
    unfinished += 1;
    actions.push({
      type: 'dispatch',
      phase: state.phase!,
      purpose,
      agentId: p.ownerAgentId!,
      packageKey: p.key,
      cycle: state.cycle,
      round,
      readOnly: false,
      timeoutMs: settings.writeTimeoutMs,
    });
  };
  const packageOp = (kind: PackageOpKind, p: PackageView, startCommit?: string) =>
    actions.push({
      type: 'package_op',
      kind,
      packageKey: p.key,
      opKey: packageOpKey(kind, state.cycle, p),
      ...(startCommit ? { startCommit } : {}),
    });

  /** Sets the owner's work aside on the package branch, then moves the package on. */
  const setAside = (p: PackageView, then: Action) => {
    const parked = opOf('park_package', p);
    const hasWork = onRepository && p.status !== 'pending' && p.ownerAgentId !== null;
    if (!hasWork || parked === 'done') actions.push(then);
    else if (!parked) packageOp('park_package', p);
  };
  const reassignable = (p: PackageView) =>
    state.members.filter((m) => !m.skipped && m.agentId !== p.ownerAgentId).map((m) => `${REASSIGN_PREFIX}${m.agentId}`);

  /**
   * Asks a person how a package goes on, once per occasion, and carries out
   * the answer. Returns the stop a person asked for.
   */
  const blocked = (
    p: PackageView,
    key: string,
    payload: Record<string, unknown>,
    choices: string[],
    onRetry: () => void
  ): Action | null => {
    const request = requestFor(state, key);
    if (!request) {
      actions.push({ type: 'open_request', kind: 'package_blocked', dedupeKey: key, payload: { packageKey: p.key, ...payload }, choices });
      return null;
    }
    if (request.status !== 'answered') return null;
    const choice = choiceOf(request) ?? '';
    if (choice === 'stop') return { type: 'stop', reason: `Stopped over package ${p.key}` };
    if (choice === 'retry' || choice === 'proceed') onRetry();
    else if (choice === 'skip') setAside(p, { type: 'skip_package', packageKey: p.key });
    else if (choice.startsWith(REASSIGN_PREFIX)) {
      setAside(p, { type: 'reassign_package', packageKey: p.key, agentId: choice.slice(REASSIGN_PREFIX.length) });
    }
    return null;
  };

  /**
   * Carries a package's dispatch through: dispatch, wait, ask once more after
   * no report, then ask a person. Returns the stop a person asked for.
   */
  const follow = (
    p: PackageView,
    owner: string,
    purpose: 'build' | 'fix' | 'resolve',
    work: PackageWork,
    onReported: () => void
  ): Action | null => {
    const s = work.latest;
    if (!s) {
      dispatchAt(p, purpose, work.firstRound);
      return null;
    }
    if (s.status === 'reported' && !isBlockedReport(s)) {
      // The work was thrown away with the worktree's quarantine: build it again.
      if (discarded.has(s.id)) dispatchAt(p, purpose, s.round + 1);
      else onReported();
      return null;
    }
    if (UNFINISHED.includes(s.status)) {
      actions.push(...clockActions(state, s));
      return null;
    }
    if (s.status === 'no_report' && work.misses === 1) {
      dispatchAt(p, purpose, s.round + 1);
      return null;
    }
    // Reported blocked, no report again, failed, or cancelled without a report.
    const why = s.status === 'reported' ? { cause: 'blocked', reason: s.report?.summary ?? '' } : { cause: s.status };
    return blocked(
      p,
      packageBlockedKey.dispatch(s.id),
      { ...why, purpose, agentId: owner, dispatchId: s.id },
      ['retry', ...reassignable(p), 'skip', 'stop'],
      () => dispatchAt(p, purpose, s.round + 1)
    );
  };

  for (const p of packages) {
    if (settled(p)) continue;
    const owner = p.ownerAgentId;

    // An operation on the package that kept failing.
    const failed = PACKAGE_OP_KINDS.find((kind) => opOf(kind, p) === 'failed');
    if (failed) {
      const opKey = packageOpKey(failed, state.cycle, p);
      // Setting the package aside is what reassigning and skipping wait on.
      const choices = failed === 'park_package' ? ['retry', 'stop'] : ['retry', ...reassignable(p), 'skip', 'stop'];
      const key = packageBlockedKey.operation(opKey, state.opFailedAtMs[opKey] ?? 0);
      const stop = blocked(p, key, { cause: 'operation_failed', operation: failed }, choices, () => actions.push({ type: 'retry_op', opKey }));
      if (stop) return [stop];
      continue;
    }

    if (onRepository && p.status === 'built') {
      if (!opOf('integrate', p)) packageOp('integrate', p);
      continue;
    }
    // The owner's worktree waits on a person's decision about its quarantine.
    if (owner && held.has(owner)) continue;

    // Everything else needs the owner.
    if (!taking(owner)) {
      const stop = blocked(
        p,
        packageBlockedKey.owner(state.cycle, p),
        { cause: owner ? 'owner_skipped' : 'owner_removed', agentId: owner },
        [...reassignable(p), 'skip', 'stop'],
        () => {}
      );
      if (stop) return [stop];
      continue;
    }

    const notStarted = onRepository ? p.status === 'pending' && !opOf('branch_package', p) : !buildWork(state, p, purposeOfBuild).latest;
    const skippedDeps = p.dependsOn.filter((key) => byKey.get(key)?.status === 'skipped');
    if (notStarted && skippedDeps.length > 0 && !waived(p)) {
      const stop = blocked(
        p,
        packageBlockedKey.dependency(state.cycle, p),
        { cause: 'dependency_skipped', dependencies: skippedDeps },
        ['proceed', 'skip', 'stop'],
        () => {}
      );
      if (stop) return [stop];
      continue;
    }

    if (onRepository && p.status === 'pending') {
      // A branch operation in flight is left to settle.
      if (opOf('branch_package', p) || !canStart(p)) continue;
      busy.add(owner);
      packageOp('branch_package', p, startOf(state, p));
      continue;
    }
    if (onRepository && p.status === 'conflicted') {
      // Wait for the owner's worktree to come free, or for the operation already asked for.
      if (opOf('begin_resolve', p) || busy.has(owner)) continue;
      busy.add(owner);
      packageOp('begin_resolve', p);
      continue;
    }
    if (onRepository && p.status === 'resolving') {
      const stop = follow(p, owner!, 'resolve', resolveWork(state, p), () => {
        if (!opOf('finish_resolve', p)) packageOp('finish_resolve', p);
      });
      if (stop) return [stop];
      continue;
    }

    const work = buildWork(state, p, purposeOfBuild);
    if (!work.latest && !onRepository) {
      if (!canStart(p)) continue;
      busy.add(owner);
    }
    const stop = follow(p, owner!, purposeOfBuild, work, () => {
      if (onRepository && !opOf('checkpoint', p)) packageOp('checkpoint', p);
    });
    if (stop) return [stop];
  }

  if (packages.every(settled)) {
    const skipped = packages.filter((p) => p.status === 'skipped').length;
    if (fixing) {
      // A skipped fix package's findings are rejected with it; the rest are fixed.
      actions.push({ type: 'close_fixes', cycle: state.cycle });
      actions.push(transition(state, 'check', nextRound(state), { settled: 'fix', packages: packages.length, skipped }));
    } else if (skipped === packages.length) {
      return [...actions, { type: 'stop', reason: 'Every package was skipped' }];
    } else {
      actions.push(transition(state, 'check', 0, { settled: 'build', packages: packages.length, skipped }));
    }
  }
  return actions;
}

function isBlockedReport(d: DispatchView): boolean {
  return d.report?.outcome === 'blocked';
}

/** A package's dispatches of one purpose for its current owner, and where the next one starts. */
interface PackageWork {
  latest: DispatchView | undefined;
  misses: number;
  firstRound: number;
}

/**
 * The package's builds. Rounds keep counting up across owners, so the
 * latest build is the current owner's only while they hold the package: a
 * package reassigned starts its new owner on the next round.
 */
function buildWork(state: WorkshopState, p: PackageView, purpose: 'build' | 'fix'): PackageWork {
  const all = state.dispatches
    .filter((d) => d.purpose === purpose && d.packageKey === p.key && d.cycle === state.cycle)
    .sort((a, b) => a.round - b.round);
  const last = all.at(-1);
  return {
    latest: last && last.agentId === p.ownerAgentId ? last : undefined,
    misses: all.filter((d) => d.agentId === p.ownerAgentId && d.status === 'no_report').length,
    firstRound: last ? last.round + 1 : state.round,
  };
}

/**
 * The dispatches of a package's resolve in progress. Each resolve ends with
 * one reported dispatch, so those after the package's earlier resolves are
 * the current one's; rounds keep counting up across resolves, so a new
 * resolve never reuses a dispatch key. A resolve its previous owner left
 * unfinished is not the new owner's.
 */
function resolveWork(state: WorkshopState, p: PackageView): PackageWork {
  const all = state.dispatches
    .filter((d) => d.purpose === 'resolve' && d.packageKey === p.key)
    .sort((a, b) => a.cycle - b.cycle || a.round - b.round);
  let from = 0;
  let ended = 0;
  for (let i = 0; i < all.length && ended < p.resolves; i += 1) {
    if (all[i]!.status === 'reported') {
      ended += 1;
      from = i + 1;
    }
  }
  const current = all.slice(from);
  const last = current.at(-1);
  const mine = last?.agentId === p.ownerAgentId;
  return {
    latest: mine ? last : undefined,
    misses: mine ? current.filter((d) => d.agentId === p.ownerAgentId && d.status === 'no_report').length : 0,
    firstRound: all.length > 0 ? all.at(-1)!.round + 1 : state.round,
  };
}

/**
 * A package without dependencies starts from the base; one with dependencies
 * from the integration head they were merged into; a fix package from the
 * integration head it fixes.
 */
function startOf(state: WorkshopState, p: PackageView): string {
  const start = p.dependsOn.length === 0 && p.cycle === 0 ? state.baseCommit : state.integrationHead;
  if (!start) throw new Error(`Package "${p.key}" has no commit to start from`);
  return start;
}
