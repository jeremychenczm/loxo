import { describe, expect, it } from 'vitest';
import {
  assignReviews,
  decide,
  elapsedMs,
  memberFailedKey,
  packageBlockedKey,
  planDisputeKey,
  workspaceRecoveryKey,
  questionsKey,
  type Action,
  type CandidateView,
  type DispatchView,
  type EngineSettings,
  type FindingView,
  type PackageView,
  type QuarantineView,
  type WorkshopState,
} from '../src/modules/workshop/engine';
import type { WorkPackageStatus } from '../src/db/schema';

/**
 * Table-style tests for the pure decision function. A small in-memory
 * applier plays the role of the advancing transaction, so each test can walk
 * a workshop forward and check that deciding again on the result adds
 * nothing new.
 */
const settings: EngineSettings = { readOnlyTimeoutMs: 600_000, writeTimeoutMs: 3_600_000, questionsTtlMs: 1_800_000 };
const LEAD = 'agent-lead';
const PEER = 'agent-peer';
const THIRD = 'agent-third';

function workshop(overrides: Partial<WorkshopState> = {}): WorkshopState {
  return {
    taskId: 'task-1',
    playbook: 'build',
    phase: 'explore',
    cycle: 0,
    round: 0,
    leadAgentId: LEAD,
    members: [LEAD, PEER, THIRD].map((agentId) => ({ agentId, skipped: false })),
    parallelism: 4,
    snapshotFrozen: true,
    worktrees: 'absent',
    hasRepository: false,
    dispatches: [],
    requests: [],
    plans: [],
    planPinned: false,
    packages: [],
    packageOps: {},
    opFailedAtMs: {},
    quarantines: [],
    candidate: null,
    findings: [],
    baseCommit: null,
    integrationHead: null,
    nowMs: 1_000_000,
    ...overrides,
  };
}

let nextId = 0;

/** Applies actions the way the advancing transaction does, without a database. */
function apply(state: WorkshopState, actions: Action[]): WorkshopState {
  const s: WorkshopState = structuredClone(state);
  for (const a of actions) {
    switch (a.type) {
      case 'freeze_snapshot':
        s.snapshotFrozen = true;
        break;
      case 'prepare_worktrees':
        s.worktrees = 'preparing';
        break;
      case 'dispatch':
        s.dispatches.push({
          id: `d${++nextId}`,
          phase: a.phase,
          purpose: a.purpose,
          packageKey: a.packageKey,
          cycle: a.cycle,
          round: a.round,
          agentId: a.agentId,
          status: 'pending',
          report: null,
          startedAtMs: null,
          pausedAtMs: null,
          elapsedMs: 0,
          timeoutMs: a.timeoutMs,
          cancelRequested: false,
          waitingOnPerson: false,
        });
        break;
      case 'cancel_dispatch':
        edit(s, a.dispatchId, { cancelRequested: true });
        break;
      case 'pause_dispatch': {
        const d = s.dispatches.find((x) => x.id === a.dispatchId)!;
        edit(s, a.dispatchId, { elapsedMs: elapsedMs(d, s.nowMs), startedAtMs: null, pausedAtMs: s.nowMs });
        break;
      }
      case 'resume_dispatch':
        edit(s, a.dispatchId, { pausedAtMs: null, startedAtMs: s.nowMs });
        break;
      case 'open_request':
        s.requests.push({
          id: `r${++nextId}`,
          kind: a.kind,
          dedupeKey: a.dedupeKey,
          status: 'open',
          payload: a.payload,
          answer: null,
          expiresAtMs: a.ttlMs === undefined ? null : s.nowMs + a.ttlMs,
        });
        break;
      case 'expire_request':
        s.requests = s.requests.map((r) => (r.id === a.requestId && r.status === 'open' ? { ...r, status: 'expired' } : r));
        break;
      case 'record_plan':
        s.plans.push({
          id: `p${++nextId}`,
          cycle: s.cycle,
          version: a.version,
          round: a.round,
          source: a.source,
          dispatchId: a.dispatchId,
        });
        break;
      case 'pin_plan':
        s.planPinned = true;
        break;
      case 'package_op':
      case 'retry_op':
      case 'recover_worktree':
      case 'check_op':
      case 'checkout_candidate':
        s.packageOps[a.opKey] = 'wanted';
        break;
      case 'record_findings':
        for (const id of a.dispatchIds) {
          const d = s.dispatches.find((x) => x.id === id)!;
          const reported = (d.report?.findings as unknown[]) ?? [];
          reported.forEach((_, i) =>
            s.findings.push({
              id: `${id}-f${i}`,
              cycle: d.cycle,
              source: d.purpose === 'sign_off' ? 'sign_off' : 'review',
              status: 'open',
              authorAgentId: d.agentId,
              dispatchId: id,
              requestId: null,
            })
          );
        }
        break;
      case 'apply_triage': {
        const d = s.dispatches.find((x) => x.id === a.dispatchId)!;
        for (const decision of (d.report?.decisions as { finding: string; decision: string }[]) ?? []) {
          s.findings = s.findings.map((f) =>
            f.id === decision.finding && f.status === 'open' ? { ...f, status: decision.decision === 'accept' ? 'accepted' : 'rejected' } : f
          );
        }
        break;
      }
      case 'plan_fixes':
        s.packages.push({ ...pkg(`fix${a.cycle}`, s.leadAgentId), cycle: a.cycle });
        break;
      case 'close_fixes':
        s.findings = s.findings.map((f) => (f.status === 'accepted' ? { ...f, status: 'fixed' } : f));
        break;
      case 'reopen_findings':
        s.findings = s.findings.map((f) => (a.findingIds.includes(f.id) ? { ...f, status: 'open' } : f));
        break;
      case 'record_person_finding':
        s.findings.push({ id: `p-${a.requestId}`, cycle: s.cycle, source: 'person', status: 'accepted', authorAgentId: null, dispatchId: null, requestId: a.requestId });
        break;
      case 'merge_candidate':
        s.packageOps[a.opKey] = 'wanted';
        break;
      case 'record_signoffs':
      case 'record_approval':
        break;
      case 'reassign_package':
        s.packages = s.packages.map((p) =>
          p.key === a.packageKey ? { ...p, ownerAgentId: a.agentId, attempt: p.attempt + 1, status: 'pending' } : p
        );
        break;
      case 'skip_package':
        s.packages = s.packages.map((p) => (p.key === a.packageKey ? { ...p, status: 'skipped' } : p));
        break;
      case 'skip_member':
        s.members = s.members.map((m) => (m.agentId === a.agentId ? { ...m, skipped: true } : m));
        break;
      case 'cleanup_worktrees':
        s.worktrees = 'cleaning';
        break;
      case 'transition':
        s.phase = a.to;
        s.cycle = a.cycle;
        s.round = a.round;
        break;
      case 'stop':
        s.phase = 'stopped';
        break;
    }
  }
  return s;
}

function edit(s: WorkshopState, id: string, patch: Partial<DispatchView>): void {
  s.dispatches = s.dispatches.map((d) => (d.id === id ? { ...d, ...patch } : d));
}

/** Decides, applies, and checks that deciding again on the result adds nothing new. */
function step(state: WorkshopState): { actions: Action[]; next: WorkshopState } {
  const actions = decide(state, settings);
  const next = apply(state, actions);
  const again = decide(next, settings).filter((a) => a.type !== 'transition' || next.phase === state.phase);
  const repeated = again.filter((a) => actions.some((b) => JSON.stringify(stripId(a)) === JSON.stringify(stripId(b))));
  expect(repeated).toEqual([]);
  return { actions, next };
}

function stripId(a: Action): unknown {
  return a.type === 'dispatch' ? { ...a } : a;
}

function dispatchOf(s: WorkshopState, agentId: string, phase = s.phase): DispatchView {
  const found = s.dispatches.filter((d) => d.agentId === agentId && d.phase === phase).at(-1);
  if (!found) throw new Error(`no dispatch for ${agentId} in ${phase}`);
  return found;
}

function settle(s: WorkshopState, agentId: string, patch: Partial<DispatchView>): WorkshopState {
  const d = dispatchOf(s, agentId);
  const next = structuredClone(s);
  edit(next, d.id, patch);
  return next;
}

const reported = (report: Record<string, unknown> = { ok: true }) => ({ status: 'reported' as const, report });
const running = (startedAtMs: number) => ({ status: 'running' as const, startedAtMs });
const approve = reported({ verdict: 'approve', comments: '' });
const object = (comments: string) => reported({ verdict: 'object', comments });

function answer(s: WorkshopState, dedupeKey: string, choice: string): WorkshopState {
  const next = structuredClone(s);
  next.requests = next.requests.map((r) =>
    r.dedupeKey === dedupeKey ? { ...r, status: 'answered' as const, answer: { choice } } : r
  );
  return next;
}

const BASE = 'b'.repeat(40);

function pkg(key: string, ownerAgentId: string | null, dependsOn: string[] = [], status: WorkPackageStatus = 'pending'): PackageView {
  return { key, cycle: 0, ownerAgentId, dependsOn, status, attempt: 0, resolves: 0 };
}

/** Build on a repository, with the plan pinned and the integration branch still at base. */
function building(packages: PackageView[], overrides: Partial<WorkshopState> = {}): WorkshopState {
  return workshop({
    phase: 'build',
    planPinned: true,
    packages,
    hasRepository: true,
    worktrees: 'ready',
    baseCommit: BASE,
    integrationHead: BASE,
    ...overrides,
  });
}

/** The platform finishes an operation: its package moves on, and a merge moves the integration head. */
function opDone(
  s: WorkshopState,
  opKey: string,
  status: WorkPackageStatus,
  integrationHead?: string,
  patch: Partial<PackageView> = {}
): WorkshopState {
  expect(s.packageOps[opKey]).toBe('wanted');
  const next = structuredClone(s);
  next.packageOps[opKey] = 'done';
  // kind:cycle:attempt:key, then :r<n> once the package has been resolved n times
  const key = opKey.split(':')[3];
  next.packages = next.packages.map((p) => (p.key === key ? { ...p, status, ...patch } : p));
  if (integrationHead) next.integrationHead = integrationHead;
  return next;
}

function settlePackage(s: WorkshopState, key: string, patch: Partial<DispatchView>): WorkshopState {
  const d = s.dispatches.filter((x) => x.packageKey === key).at(-1);
  if (!d) throw new Error(`no dispatch for package ${key}`);
  const next = structuredClone(s);
  edit(next, d.id, patch);
  return next;
}

const branchOp = (key: string, startCommit: string) => ({
  type: 'package_op',
  kind: 'branch_package',
  packageKey: key,
  opKey: `branch_package:0:0:${key}`,
  startCommit,
});
const checkpointOp = (key: string) => ({ type: 'package_op', kind: 'checkpoint', packageKey: key, opKey: `checkpoint:0:0:${key}` });
const integrateOp = (key: string) => ({ type: 'package_op', kind: 'integrate', packageKey: key, opKey: `integrate:0:0:${key}` });
const parkOp = (key: string, attempt = 0) => ({ type: 'package_op', kind: 'park_package', packageKey: key, opKey: `park_package:0:${attempt}:${key}` });
const blockedAsk = (dedupeKey: string, payload: Record<string, unknown>, choices: string[]) => ({
  type: 'open_request',
  kind: 'package_blocked',
  dedupeKey,
  payload,
  choices,
});
/** What a person may do about a package: retry it, hand it to another member, skip it, or stop. */
const choicesFor = (owner: string) => [
  'retry',
  ...[LEAD, PEER, THIRD].filter((a) => a !== owner).map((a) => `reassign:${a}`),
  'skip',
  'stop',
];
const buildOf = (agentId: string, key: string, round = 0) =>
  expect.objectContaining({ type: 'dispatch', phase: 'build', purpose: 'build', agentId, packageKey: key, round, readOnly: false });

/** A branched package's build reported, then checkpointed and merged. */
function buildAndMerge(s: WorkshopState, key: string, integrationHead: string): WorkshopState {
  let next = settlePackage(s, key, reported({ summary: `Built ${key}` }));
  next = opDone(step(next).next, `checkpoint:0:0:${key}`, 'built');
  return opDone(step(next).next, `integrate:0:0:${key}`, 'integrated', integrationHead);
}

describe('workshop engine: build', () => {
  it('branches packages of different owners from base at once, builds them side by side, then checkpoints and merges each', () => {
    let r = step(building([pkg('api', LEAD), pkg('ui', PEER)]));
    expect(r.actions).toEqual([branchOp('api', BASE), branchOp('ui', BASE)]);
    // Nothing more until the branches exist.
    expect(decide(r.next, settings)).toEqual([]);
    let s = opDone(opDone(r.next, 'branch_package:0:0:api', 'branched'), 'branch_package:0:0:ui', 'branched');
    r = step(s);
    expect(r.actions).toEqual([buildOf(LEAD, 'api'), buildOf(PEER, 'ui')]);
    expect(r.actions[0]).toMatchObject({ timeoutMs: 3_600_000 });

    s = settlePackage(r.next, 'api', reported());
    r = step(s);
    expect(r.actions).toEqual([checkpointOp('api')]);
    s = opDone(r.next, 'checkpoint:0:0:api', 'built');
    r = step(s);
    expect(r.actions).toEqual([integrateOp('api')]);
    s = opDone(r.next, 'integrate:0:0:api', 'integrated', 'i1');
    // ui is still being built.
    expect(decide(s, settings)).toEqual([]);

    s = buildAndMerge(s, 'ui', 'i2');
    r = step(s);
    expect(r.actions).toEqual([
      { type: 'transition', from: 'build', to: 'check', cycle: 0, round: 0, cause: { settled: 'build', packages: 2, skipped: 0 } },
    ]);
  });

  it('gives an owner one package at a time: the next is branched once the last is checkpointed', () => {
    let r = step(building([pkg('api', LEAD), pkg('docs', LEAD), pkg('ui', PEER)]));
    expect(r.actions).toEqual([branchOp('api', BASE), branchOp('ui', BASE)]);
    let s = opDone(r.next, 'branch_package:0:0:api', 'branched');
    r = step(s);
    expect(r.actions).toEqual([buildOf(LEAD, 'api')]);
    s = settlePackage(r.next, 'api', reported());
    r = step(s);
    expect(r.actions).toEqual([checkpointOp('api')]);
    s = opDone(r.next, 'checkpoint:0:0:api', 'built');
    r = step(s);
    expect(r.actions).toEqual([integrateOp('api'), branchOp('docs', BASE)]);
  });

  it('starts a dependent package from the integration head once its dependencies are merged', () => {
    let r = step(building([pkg('api', LEAD), pkg('ui', PEER, ['api'])]));
    expect(r.actions).toEqual([branchOp('api', BASE)]);
    let s = opDone(r.next, 'branch_package:0:0:api', 'branched');
    s = step(s).next;
    s = settlePackage(s, 'api', reported());
    s = opDone(step(s).next, 'checkpoint:0:0:api', 'built');
    r = step(s);
    // Built but not merged yet: ui still waits.
    expect(r.actions).toEqual([integrateOp('api')]);
    s = opDone(r.next, 'integrate:0:0:api', 'integrated', 'i1');
    r = step(s);
    expect(r.actions).toEqual([branchOp('ui', 'i1')]);
  });

  it('asks about an operation that kept failing, retries it on request, and asks again if it fails once more', () => {
    const opKey = 'branch_package:0:0:api';
    let s = building([pkg('api', LEAD), pkg('docs', LEAD)], { packageOps: { [opKey]: 'failed' }, opFailedAtMs: { [opKey]: 111 } });
    let r = step(s);
    const key = packageBlockedKey.operation(opKey, 111);
    // docs waits for its owner's worktree meanwhile.
    expect(r.actions).toEqual([
      blockedAsk(key, { packageKey: 'api', cause: 'operation_failed', operation: 'branch_package' }, choicesFor(LEAD)),
    ]);
    expect(decide(r.next, settings)).toEqual([]);
    r = step(answer(r.next, key, 'retry'));
    expect(r.actions).toEqual([{ type: 'retry_op', opKey }]);

    // The retry fails as well: a new occasion, a new question.
    s = structuredClone(r.next);
    s.packageOps[opKey] = 'failed';
    s.opFailedAtMs[opKey] = 222;
    r = step(s);
    expect(r.actions).toMatchObject([{ type: 'open_request', dedupeKey: packageBlockedKey.operation(opKey, 222) }]);

    // A package that could not be merged is asked about the same way.
    const built = building([pkg('api', LEAD, [], 'built')], { packageOps: { 'integrate:0:0:api': 'failed' }, opFailedAtMs: { 'integrate:0:0:api': 5 } });
    expect(decide(built, settings)).toMatchObject([
      { kind: 'package_blocked', dedupeKey: packageBlockedKey.operation('integrate:0:0:api', 5), payload: { operation: 'integrate' } },
    ]);
  });

  it('without a repository, sends packages to their owners in order and counts one in once reported', () => {
    const s = workshop({ phase: 'build', planPinned: true, packages: [pkg('api', LEAD), pkg('docs', LEAD), pkg('ui', PEER, ['api'])] });
    let r = step(s);
    expect(r.actions).toEqual([buildOf(LEAD, 'api')]);
    r = step(settlePackage(r.next, 'api', reported()));
    expect(r.actions).toEqual([buildOf(LEAD, 'docs'), buildOf(PEER, 'ui')]);
    r = step(settlePackage(settlePackage(r.next, 'docs', reported()), 'ui', reported()));
    expect(r.actions).toEqual([
      { type: 'transition', from: 'build', to: 'check', cycle: 0, round: 0, cause: { settled: 'build', packages: 3, skipped: 0 } },
    ]);
  });

  it('keeps builds within the parallelism', () => {
    const s = workshop({ phase: 'build', planPinned: true, parallelism: 1, packages: [pkg('api', LEAD), pkg('ui', PEER)] });
    const r = step(s);
    expect(r.actions).toEqual([buildOf(LEAD, 'api')]);
    expect(step(settlePackage(r.next, 'api', reported())).actions).toEqual([buildOf(PEER, 'ui')]);
  });

  it('asks once more when a build gives no report, then asks a person how the package goes on', () => {
    let r = step(building([pkg('api', LEAD, [], 'branched')]));
    expect(r.actions).toEqual([buildOf(LEAD, 'api')]);
    r = step(settlePackage(r.next, 'api', { status: 'no_report' }));
    expect(r.actions).toEqual([buildOf(LEAD, 'api', 1)]);
    r = step(settlePackage(r.next, 'api', { status: 'no_report' }));
    const first = r.next.dispatches[1]!.id;
    const key = packageBlockedKey.dispatch(first);
    expect(r.actions).toEqual([
      blockedAsk(key, { packageKey: 'api', cause: 'no_report', purpose: 'build', agentId: LEAD, dispatchId: first }, choicesFor(LEAD)),
    ]);
    expect(decide(r.next, settings)).toEqual([]);
    r = step(answer(r.next, key, 'retry'));
    expect(r.actions).toEqual([buildOf(LEAD, 'api', 2)]);
    r = step(settlePackage(r.next, 'api', { status: 'failed' }));
    const again = packageBlockedKey.dispatch(r.next.dispatches[2]!.id);
    expect(r.actions).toMatchObject([{ type: 'open_request', dedupeKey: again, payload: { cause: 'failed' } }]);
    expect(decide(answer(r.next, again, 'stop'), settings)).toEqual([{ type: 'stop', reason: 'Stopped over package api' }]);
  });

  it('asks about each package of an owner on its own, not reusing an answer about another', () => {
    let r = step(workshop({ phase: 'build', planPinned: true, packages: [pkg('api', LEAD), pkg('docs', LEAD)] }));
    r = step(settlePackage(r.next, 'api', { status: 'failed' }));
    const apiKey = packageBlockedKey.dispatch(r.next.dispatches[0]!.id);
    expect(r.actions).toMatchObject([{ type: 'open_request', dedupeKey: apiKey }]);
    r = step(answer(r.next, apiKey, 'retry'));
    r = step(settlePackage(r.next, 'api', reported()));
    expect(r.actions).toEqual([buildOf(LEAD, 'docs')]);
    r = step(settlePackage(r.next, 'docs', { status: 'failed' }));
    expect(r.actions).toMatchObject([{ type: 'open_request', dedupeKey: packageBlockedKey.dispatch(r.next.dispatches[2]!.id) }]);
  });

  it('asks a person when the owner reports the package blocked, and builds it again on retry without checkpointing', () => {
    let r = step(building([pkg('api', LEAD, [], 'branched')]));
    r = step(settlePackage(r.next, 'api', reported({ summary: 'The API spec is missing.', outcome: 'blocked' })));
    const id = r.next.dispatches[0]!.id;
    expect(r.actions).toEqual([
      blockedAsk(
        packageBlockedKey.dispatch(id),
        { packageKey: 'api', cause: 'blocked', reason: 'The API spec is missing.', purpose: 'build', agentId: LEAD, dispatchId: id },
        choicesFor(LEAD)
      ),
    ]);
    r = step(answer(r.next, packageBlockedKey.dispatch(id), 'retry'));
    expect(r.actions).toEqual([buildOf(LEAD, 'api', 1)]);

    // Without a repository, a blocked report does not count the package in either.
    r = step(workshop({ phase: 'build', planPinned: true, packages: [pkg('api', LEAD)] }));
    r = step(settlePackage(r.next, 'api', reported({ summary: 'Stuck.', outcome: 'blocked' })));
    expect(r.actions).toMatchObject([{ kind: 'package_blocked', payload: { cause: 'blocked' } }]);
  });

  it("reassigns a package: the owner's work is set aside, then the new owner continues it on its next attempt", () => {
    let r = step(building([pkg('api', LEAD, [], 'branched'), pkg('docs', LEAD)]));
    expect(r.actions).toEqual([buildOf(LEAD, 'api')]);
    r = step(settlePackage(r.next, 'api', { status: 'failed' }));
    const key = packageBlockedKey.dispatch(r.next.dispatches[0]!.id);
    r = step(answer(r.next, key, `reassign:${PEER}`));
    expect(r.actions).toEqual([parkOp('api')]);
    // Nothing moves until the work is set aside; the owner's worktree stays taken.
    expect(decide(r.next, settings)).toEqual([]);
    r = step(opDone(r.next, 'park_package:0:0:api', 'branched'));
    expect(r.actions).toEqual([{ type: 'reassign_package', packageKey: 'api', agentId: PEER }]);
    r = step(r.next);
    // The new owner branches the next attempt; the old owner is free for their next package.
    expect(r.actions).toEqual([
      { type: 'package_op', kind: 'branch_package', packageKey: 'api', opKey: 'branch_package:0:1:api', startCommit: BASE },
      branchOp('docs', BASE),
    ]);
    r = step(opDone(r.next, 'branch_package:0:1:api', 'branched'));
    // Rounds go on counting, so the new owner's build never reuses the old one's key.
    expect(r.actions).toContainEqual(buildOf(PEER, 'api', 1));
  });

  it('reassigns at once a package that was never branched, and without a repository', () => {
    let r = step(workshop({ phase: 'build', planPinned: true, packages: [pkg('api', LEAD)] }));
    r = step(settlePackage(r.next, 'api', { status: 'failed' }));
    r = step(answer(r.next, packageBlockedKey.dispatch(r.next.dispatches[0]!.id), `reassign:${THIRD}`));
    expect(r.actions).toEqual([{ type: 'reassign_package', packageKey: 'api', agentId: THIRD }]);
    r = step(r.next);
    expect(r.actions).toEqual([buildOf(THIRD, 'api', 1)]);
    r = step(settlePackage(r.next, 'api', reported()));
    expect(r.actions).toMatchObject([{ type: 'transition', to: 'check' }]);
  });

  it('asks how a package goes on when its owner was removed or skipped, offering only members taking part', () => {
    let r = step(building([pkg('api', null)]));
    const key = packageBlockedKey.owner(0, { key: 'api', attempt: 0 });
    expect(r.actions).toEqual([
      blockedAsk(key, { packageKey: 'api', cause: 'owner_removed', agentId: null }, [
        `reassign:${LEAD}`,
        `reassign:${PEER}`,
        `reassign:${THIRD}`,
        'skip',
        'stop',
      ]),
    ]);
    r = step(answer(r.next, key, `reassign:${THIRD}`));
    expect(r.actions).toEqual([{ type: 'reassign_package', packageKey: 'api', agentId: THIRD }]);

    const skipped = building([pkg('ui', THIRD, [], 'branched')], {
      members: [LEAD, PEER, THIRD].map((agentId) => ({ agentId, skipped: agentId === THIRD })),
    });
    expect(decide(skipped, settings)).toEqual([
      blockedAsk(packageBlockedKey.owner(0, { key: 'ui', attempt: 0 }), { packageKey: 'ui', cause: 'owner_skipped', agentId: THIRD }, [
        `reassign:${LEAD}`,
        `reassign:${PEER}`,
        'skip',
        'stop',
      ]),
    ]);
  });

  it('skips a package after setting its work aside, and asks about each package that depends on it', () => {
    let r = step(building([pkg('api', LEAD, [], 'branched'), pkg('ui', PEER, ['api']), pkg('docs', THIRD, ['ui']), pkg('misc', PEER)]));
    r = step(settlePackage(r.next, 'api', { status: 'failed' }));
    r = step(answer(r.next, packageBlockedKey.dispatch(r.next.dispatches[0]!.id), 'skip'));
    expect(r.actions).toEqual([parkOp('api')]);
    r = step(opDone(r.next, 'park_package:0:0:api', 'branched'));
    expect(r.actions).toEqual([{ type: 'skip_package', packageKey: 'api' }]);

    // ui depends on the skipped package: a person decides; docs waits on ui; misc goes on.
    r = step(r.next);
    const uiKey = packageBlockedKey.dependency(0, { key: 'ui', attempt: 0 });
    expect(r.actions).toContainEqual(blockedAsk(uiKey, { packageKey: 'ui', cause: 'dependency_skipped', dependencies: ['api'] }, ['proceed', 'skip', 'stop']));
    expect(r.actions.filter((a) => a.type === 'open_request')).toHaveLength(1);

    // Skipping ui too needs no setting aside; then docs is asked about.
    r = step(answer(r.next, uiKey, 'skip'));
    expect(r.actions).toEqual([{ type: 'skip_package', packageKey: 'ui' }]);
    r = step(r.next);
    const docsKey = packageBlockedKey.dependency(0, { key: 'docs', attempt: 0 });
    expect(r.actions).toMatchObject([{ dedupeKey: docsKey, payload: { dependencies: ['ui'] } }]);

    // Going ahead without it starts docs from the integration head as it stands.
    r = step(answer(r.next, docsKey, 'proceed'));
    expect(r.actions).toEqual([branchOp('docs', BASE)]);
  });

  it('stops when every package is skipped, and counts skipped packages on the way to Check', () => {
    let r = step(building([pkg('api', LEAD, [], 'skipped'), pkg('ui', PEER, [], 'integrated')]));
    expect(r.actions).toEqual([{ type: 'transition', from: 'build', to: 'check', cycle: 0, round: 0, cause: { settled: 'build', packages: 2, skipped: 1 } }]);
    r = step(building([pkg('api', LEAD, [], 'skipped')]));
    expect(r.actions).toEqual([{ type: 'stop', reason: 'Every package was skipped' }]);
  });

  it('offers only retry or stop when setting a package aside keeps failing', () => {
    const opKey = 'park_package:0:0:api';
    const s = building([pkg('api', LEAD, [], 'branched')], { packageOps: { [opKey]: 'failed' }, opFailedAtMs: { [opKey]: 9 } });
    expect(decide(s, settings)).toEqual([
      blockedAsk(packageBlockedKey.operation(opKey, 9), { packageKey: 'api', cause: 'operation_failed', operation: 'park_package' }, ['retry', 'stop']),
    ]);
  });

  it('cancels a build that runs out of time', () => {
    const r = step(building([pkg('api', LEAD, [], 'branched')]));
    const s = { ...settlePackage(r.next, 'api', running(1_000)), nowMs: 1_000 + 3_600_001 };
    expect(decide(s, settings)).toEqual([{ type: 'cancel_dispatch', dispatchId: r.next.dispatches[0]!.id, reason: 'timeout' }]);
  });
});

const resolveOp = (kind: 'begin_resolve' | 'finish_resolve' | 'integrate', key: string, resolves = 0) => ({
  type: 'package_op',
  kind,
  packageKey: key,
  opKey: `${kind}:0:0:${key}${resolves > 0 ? `:r${resolves}` : ''}`,
});
const resolveOf = (agentId: string, key: string, round = 0) =>
  expect.objectContaining({ type: 'dispatch', phase: 'build', purpose: 'resolve', agentId, packageKey: key, round, readOnly: false });

/** A conflicted package taken through begin_resolve to a resolving owner. */
function resolving(s: WorkshopState, key: string, resolves = 0): WorkshopState {
  const r = step(s);
  expect(r.actions).toContainEqual(resolveOp('begin_resolve', key, resolves));
  return opDone(r.next, resolveOp('begin_resolve', key, resolves).opKey, 'resolving');
}

describe('workshop engine: conflicts', () => {
  it('has the owner merge the integration head into a conflicted package, resolve it, then integrates it again', () => {
    const s0 = building([pkg('api', LEAD, [], 'integrated'), pkg('ui', PEER, [], 'conflicted')], { integrationHead: 'i1' });
    let r = step(s0);
    expect(r.actions).toEqual([resolveOp('begin_resolve', 'ui')]);
    // Nothing more until the merge is under way in the owner's worktree.
    expect(decide(r.next, settings)).toEqual([]);

    let s = opDone(r.next, 'begin_resolve:0:0:ui', 'resolving');
    r = step(s);
    expect(r.actions).toEqual([resolveOf(PEER, 'ui')]);
    expect(r.actions[0]).toMatchObject({ timeoutMs: 3_600_000 });
    r = step(settlePackage(r.next, 'ui', reported({ summary: 'Kept both changes.' })));
    expect(r.actions).toEqual([resolveOp('finish_resolve', 'ui')]);

    s = opDone(r.next, 'finish_resolve:0:0:ui', 'built', undefined, { resolves: 1 });
    r = step(s);
    expect(r.actions).toEqual([resolveOp('integrate', 'ui', 1)]);
    s = opDone(r.next, 'integrate:0:0:ui:r1', 'integrated', 'i2');
    expect(step(s).actions).toEqual([
      { type: 'transition', from: 'build', to: 'check', cycle: 0, round: 0, cause: { settled: 'build', packages: 2, skipped: 0 } },
    ]);
  });

  it("resolves before the owner's next package, and waits for a build already in the owner's worktree", () => {
    // The owner's next package waits for the resolve; once it is committed, both move.
    let s = resolving(building([pkg('api', LEAD, [], 'conflicted'), pkg('docs', LEAD)], { integrationHead: 'i1' }), 'api');
    expect(step(s).actions).toEqual([resolveOf(LEAD, 'api')]);
    s = step(s).next;
    let r = step(settlePackage(s, 'api', reported()));
    expect(r.actions).toEqual([resolveOp('finish_resolve', 'api')]);
    r = step(opDone(r.next, 'finish_resolve:0:0:api', 'built', undefined, { resolves: 1 }));
    expect(r.actions).toEqual([resolveOp('integrate', 'api', 1), branchOp('docs', BASE)]);

    // Also when the plan lists the owner's next package first.
    r = step(building([pkg('docs', LEAD), pkg('api', LEAD, [], 'conflicted')], { integrationHead: 'i1' }));
    expect(r.actions).toEqual([resolveOp('begin_resolve', 'api')]);

    // A package already branched in the owner's worktree is built first; the merge starts after its checkpoint.
    r = step(building([pkg('api', LEAD, [], 'conflicted'), pkg('docs', LEAD, [], 'branched')], { integrationHead: 'i1' }));
    expect(r.actions).toEqual([buildOf(LEAD, 'docs')]);
    r = step(settlePackage(r.next, 'docs', reported()));
    expect(r.actions).toEqual([checkpointOp('docs')]);
    r = step(opDone(r.next, 'checkpoint:0:0:docs', 'built'));
    expect(r.actions).toEqual([resolveOp('begin_resolve', 'api'), integrateOp('docs')]);
  });

  it('resolves again, in a fresh round, when the package conflicts once more with a moved integration branch', () => {
    let s = resolving(building([pkg('api', LEAD, [], 'integrated'), pkg('ui', PEER, [], 'conflicted')]), 'ui');
    s = step(s).next;
    s = step(settlePackage(s, 'ui', reported())).next;
    s = opDone(s, 'finish_resolve:0:0:ui', 'built', undefined, { resolves: 1 });
    s = step(s).next;
    // Another package went in first; ui conflicts again.
    s = opDone(s, 'integrate:0:0:ui:r1', 'conflicted', 'i3');

    s = resolving(s, 'ui', 1);
    let r = step(s);
    expect(r.actions).toEqual([resolveOf(PEER, 'ui', 1)]);
    r = step(settlePackage(r.next, 'ui', reported()));
    expect(r.actions).toEqual([resolveOp('finish_resolve', 'ui', 1)]);
    r = step(opDone(r.next, 'finish_resolve:0:0:ui:r1', 'built', undefined, { resolves: 2 }));
    expect(r.actions).toEqual([resolveOp('integrate', 'ui', 2)]);
  });

  it('asks once more when a resolve gives no report, then asks a person how the package goes on', () => {
    let s = building([pkg('api', LEAD, [], 'integrated'), pkg('ui', PEER, [], 'conflicted')]);
    s = resolving(s, 'ui');
    let r = step(s);
    expect(r.actions).toEqual([resolveOf(PEER, 'ui')]);
    r = step(settlePackage(r.next, 'ui', { status: 'no_report' }));
    expect(r.actions).toEqual([resolveOf(PEER, 'ui', 1)]);
    r = step(settlePackage(r.next, 'ui', { status: 'no_report' }));
    const last = r.next.dispatches.at(-1)!.id;
    const key = packageBlockedKey.dispatch(last);
    expect(r.actions).toEqual([
      blockedAsk(key, { packageKey: 'ui', cause: 'no_report', purpose: 'resolve', agentId: PEER, dispatchId: last }, choicesFor(PEER)),
    ]);
    r = step(answer(r.next, key, 'retry'));
    expect(r.actions).toEqual([resolveOf(PEER, 'ui', 2)]);
    r = step(settlePackage(r.next, 'ui', { status: 'failed' }));
    const again = packageBlockedKey.dispatch(r.next.dispatches.at(-1)!.id);
    expect(decide(answer(step(r.next).next, again, 'stop'), settings)).toEqual([{ type: 'stop', reason: 'Stopped over package ui' }]);
  });

  it('reassigns a package mid-resolve: the merge is set aside and the new owner builds it again from its branch', () => {
    let s = resolving(building([pkg('api', LEAD, [], 'integrated'), pkg('ui', PEER, [], 'conflicted')], { integrationHead: 'i1' }), 'ui');
    s = step(s).next;
    let r = step(settlePackage(s, 'ui', { status: 'failed' }));
    r = step(answer(r.next, packageBlockedKey.dispatch(r.next.dispatches.at(-1)!.id), `reassign:${THIRD}`));
    expect(r.actions).toEqual([parkOp('ui')]);
    r = step(opDone(r.next, 'park_package:0:0:ui', 'resolving'));
    expect(r.actions).toEqual([{ type: 'reassign_package', packageKey: 'ui', agentId: THIRD }]);
    r = step(r.next);
    expect(r.actions).toEqual([{ type: 'package_op', kind: 'branch_package', packageKey: 'ui', opKey: 'branch_package:0:1:ui', startCommit: BASE }]);
    r = step(opDone(r.next, 'branch_package:0:1:ui', 'branched'));
    expect(r.actions).toEqual([buildOf(THIRD, 'ui')]);
  });

  it('asks about a package whose merge could not be started or committed', () => {
    const begin = building([pkg('ui', PEER, [], 'conflicted')], {
      packageOps: { 'begin_resolve:0:0:ui': 'failed' },
      opFailedAtMs: { 'begin_resolve:0:0:ui': 1 },
    });
    expect(decide(begin, settings)).toMatchObject([{ kind: 'package_blocked', payload: { operation: 'begin_resolve' } }]);
    let s = resolving(building([pkg('ui', PEER, [], 'conflicted')]), 'ui');
    s = step(s).next;
    s = step(settlePackage(s, 'ui', reported())).next;
    s.packageOps['finish_resolve:0:0:ui'] = 'failed';
    s.opFailedAtMs['finish_resolve:0:0:ui'] = 2;
    expect(decide(s, settings)).toMatchObject([{ kind: 'package_blocked', payload: { operation: 'finish_resolve' } }]);
  });
});

describe('workshop engine: lifecycle', () => {
  it('does nothing before the workshop starts or after it ends', () => {
    expect(decide(workshop({ phase: null }), settings)).toEqual([]);
    expect(decide(workshop({ phase: 'done' }), settings)).toEqual([]);
    expect(decide(workshop({ phase: 'stopped' }), settings)).toEqual([]);
  });

  it('freezes the snapshot, prepares worktrees, then moves a build workshop to explore', () => {
    let s = workshop({ phase: 'brief', snapshotFrozen: false, hasRepository: true });
    let r = step(s);
    expect(r.actions).toEqual([{ type: 'freeze_snapshot' }]);
    r = step(r.next);
    expect(r.actions).toEqual([{ type: 'prepare_worktrees' }]);
    // The operations are running: nothing to do until they settle.
    expect(decide(r.next, settings)).toEqual([]);
    r = step({ ...r.next, worktrees: 'ready' });
    expect(r.actions).toEqual([
      { type: 'transition', from: 'brief', to: 'explore', cycle: 0, round: 0, cause: { brief: 'ready' } },
    ]);
    s = r.next;
    expect(s.phase).toBe('explore');
  });

  it('asks to remove the worktrees once a workshop on a repository ends, and only once', () => {
    const ended = workshop({ phase: 'stopped', hasRepository: true, worktrees: 'ready' });
    expect(decide(ended, settings)).toEqual([{ type: 'cleanup_worktrees' }]);
    expect(decide({ ...ended, worktrees: 'cleaning' }, settings)).toEqual([]);
    expect(decide({ ...ended, phase: 'done', worktrees: 'cleaned' }, settings)).toEqual([]);
  });

  it('sends a solo workshop from brief to build with one package for its member, without a plan phase', () => {
    const s = workshop({ phase: 'brief', playbook: 'solo', members: [{ agentId: LEAD, skipped: false }] });
    let r = step(s);
    expect(r.actions).toEqual([{ type: 'record_plan', version: 1, round: 0, source: 'solo', dispatchId: null }]);
    r = step(r.next);
    expect(r.actions).toMatchObject([
      { type: 'pin_plan', planId: r.next.plans[0]!.id },
      { type: 'transition', from: 'brief', to: 'build', cause: { brief: 'ready', plan: 1, source: 'solo' } },
    ]);
    // Pinning writes the plan's one package.
    const build = step({ ...r.next, packages: [pkg('main', LEAD)] });
    expect(build.actions).toEqual([
      expect.objectContaining({ type: 'dispatch', purpose: 'build', agentId: LEAD, packageKey: 'main', readOnly: false, timeoutMs: 3_600_000 }),
    ]);
  });
});

describe('workshop engine: an agent phase', () => {
  it('asks every member to explore at once, read-only', () => {
    const r = step(workshop());
    expect(r.actions).toEqual(
      [LEAD, PEER, THIRD].map((agentId) =>
        expect.objectContaining({ type: 'dispatch', phase: 'explore', purpose: 'explore', agentId, round: 0, readOnly: true })
      )
    );
  });

  it('keeps unfinished dispatches within the parallelism bound', () => {
    let r = step(workshop({ parallelism: 2 }));
    expect(r.actions.map((a) => a.type === 'dispatch' && a.agentId)).toEqual([LEAD, PEER]);
    let s = settle(r.next, LEAD, reported());
    r = step(s);
    expect(r.actions).toEqual([expect.objectContaining({ type: 'dispatch', agentId: THIRD })]);
    s = r.next;
  });

  it('moves on only when every member has reported or been skipped', () => {
    let s = step(workshop()).next;
    s = settle(s, LEAD, reported());
    s = settle(s, PEER, reported());
    expect(decide(s, settings)).toEqual([]);
    s = settle(s, THIRD, { status: 'skipped' });
    const r = step(s);
    expect(r.actions).toEqual([
      { type: 'transition', from: 'explore', to: 'plan', cycle: 0, round: 0, cause: { settled: 'explore' } },
    ]);
  });

  it('runs plan with the lead, plan review with the others, then build', () => {
    let s = workshop({ phase: 'plan' });
    let r = step(s);
    expect(r.actions).toEqual([expect.objectContaining({ type: 'dispatch', purpose: 'plan', agentId: LEAD })]);
    s = settle(r.next, LEAD, reported({ plan: 'x' }));
    r = step(s);
    expect(r.actions).toMatchObject([{ type: 'record_plan', version: 1, source: 'lead' }]);
    r = step(r.next);
    expect(r.actions).toMatchObject([{ type: 'transition', to: 'plan_review' }]);
    r = step(r.next);
    expect(r.actions.map((a) => a.type === 'dispatch' && a.agentId)).toEqual([PEER, THIRD]);
    s = settle(settle(r.next, PEER, approve), THIRD, approve);
    expect(step(s).actions).toMatchObject([{ type: 'pin_plan' }, { type: 'transition', to: 'build' }]);
  });

  it('skips plan review when every other member has been skipped', () => {
    const members = [
      { agentId: LEAD, skipped: false },
      { agentId: PEER, skipped: true },
    ];
    let s = step(workshop({ phase: 'plan', members })).next;
    s = settle(s, LEAD, reported());
    s = step(s).next; // records the plan
    expect(step(s).actions).toMatchObject([{ type: 'pin_plan' }, { type: 'transition', to: 'build' }]);
  });

  it('leaves skipped members out of later phases', () => {
    const members = [
      { agentId: LEAD, skipped: false },
      { agentId: PEER, skipped: true },
      { agentId: THIRD, skipped: false },
    ];
    const r = step(workshop({ phase: 'plan_review', members }));
    expect(r.actions.map((a) => a.type === 'dispatch' && a.agentId)).toEqual([THIRD]);
  });
});

describe('workshop engine: plan and plan review', () => {
  /** Plan with the lead's first plan recorded and sent to review, reviewers dispatched. */
  function inReview(): WorkshopState {
    let s = step(workshop({ phase: 'plan' })).next;
    s = step(settle(s, LEAD, reported({ summary: 'v1' }))).next; // record v1
    s = step(s).next; // to plan review
    return step(s).next; // reviewers dispatched
  }
  const usedRounds = (s: WorkshopState) => s.dispatches.map((d) => d.round);

  it('gives objections one revision in a fresh round, and reviews the revised plan again', () => {
    let s = settle(settle(inReview(), PEER, object('Split the API out.')), THIRD, approve);
    let r = step(s);
    const revision = r.actions[0] as Extract<Action, { type: 'transition' }>;
    expect(revision).toMatchObject({ type: 'transition', from: 'plan_review', to: 'plan', cause: { objections: 1, plan: 1 } });
    expect(revision.round).toBeGreaterThan(Math.max(...usedRounds(s)));

    r = step(r.next);
    expect(r.actions).toEqual([expect.objectContaining({ type: 'dispatch', purpose: 'plan', agentId: LEAD, round: revision.round })]);
    r = step(settle(r.next, LEAD, reported({ summary: 'v2' })));
    expect(r.actions).toEqual([{ type: 'record_plan', version: 2, round: revision.round, source: 'lead', dispatchId: expect.any(String) }]);
    r = step(r.next);
    const secondReview = r.actions[0] as Extract<Action, { type: 'transition' }>;
    expect(secondReview).toMatchObject({ to: 'plan_review', cause: { plan: 2 } });
    expect(secondReview.round).toBeGreaterThan(revision.round);

    r = step(r.next);
    expect(r.actions.map((a) => a.type === 'dispatch' && [a.agentId, a.round])).toEqual([
      [PEER, secondReview.round],
      [THIRD, secondReview.round],
    ]);
    s = settle(settle(r.next, PEER, approve), THIRD, approve);
    const v2 = s.plans.find((p) => p.version === 2)!;
    expect(step(s).actions).toEqual([
      { type: 'pin_plan', planId: v2.id },
      { type: 'transition', from: 'plan_review', to: 'build', cycle: 0, round: 0, cause: { settled: 'plan_review', plan: 2 } },
    ]);
  });

  it('starts the revision above every round used, even after the lead was asked again in the first round', () => {
    let s = step(workshop({ phase: 'plan' })).next;
    s = step(settle(s, LEAD, { status: 'no_report' })).next; // asked again at round 1
    s = step(settle(s, LEAD, reported({ summary: 'v1' }))).next; // record v1
    s = step(s).next; // to plan review
    s = step(s).next; // reviewers dispatched
    expect(Math.max(...s.dispatches.map((d) => d.round))).toBe(1);
    let r = step(settle(settle(s, PEER, object('No.')), THIRD, approve));
    const revision = r.actions[0] as Extract<Action, { type: 'transition' }>;
    expect(revision.round).toBe(2);
    r = step(r.next);
    // A plan dispatch at round 1 already exists; the revision's must not reuse its key.
    expect(r.actions).toEqual([expect.objectContaining({ type: 'dispatch', purpose: 'plan', round: 2 })]);
  });

  /** The revised plan, objected to again. */
  function disputed(): WorkshopState {
    let s = step(settle(settle(inReview(), PEER, object('Split the API out.')), THIRD, approve)).next; // to plan
    s = step(s).next; // lead dispatched
    s = step(settle(s, LEAD, reported({ summary: 'v2' }))).next; // record v2
    s = step(s).next; // to plan review
    s = step(s).next; // reviewers dispatched
    return settle(settle(s, PEER, approve), THIRD, object('Still too big.'));
  }

  it('puts a plan still objected to after its revision to a person', () => {
    const r = step(disputed());
    const v2 = r.next.plans.find((p) => p.version === 2)!;
    expect(r.actions).toEqual([
      {
        type: 'open_request',
        kind: 'plan_dispute',
        dedupeKey: planDisputeKey(0),
        payload: { cycle: 0, planId: v2.id, version: 2 },
        choices: ['proceed', 'stop'],
      },
    ]);
    expect(decide(r.next, settings)).toEqual([]);

    const proceed = step(answer(r.next, planDisputeKey(0), 'proceed'));
    expect(proceed.actions).toMatchObject([
      { type: 'pin_plan', planId: v2.id },
      { type: 'transition', to: 'build', cause: { dispute: r.next.requests[0]!.id, plan: 2 } },
    ]);
    expect(step(answer(r.next, planDisputeKey(0), 'stop')).actions).toEqual([
      { type: 'stop', reason: 'Stopped over a disputed plan' },
    ]);
  });

  it('asks a lead with no acceptable plan once more, then degrades the plan to one package', () => {
    let s = step(workshop({ phase: 'plan' })).next;
    let r = step(settle(s, LEAD, { status: 'no_report' }));
    expect(r.actions).toEqual([expect.objectContaining({ type: 'dispatch', purpose: 'plan', agentId: LEAD, round: 1 })]);
    s = settle(r.next, LEAD, { status: 'no_report' });
    r = step(s);
    expect(r.actions).toEqual([{ type: 'record_plan', version: 1, round: 0, source: 'degraded', dispatchId: null }]);
    expect(r.actions.some((a) => a.type === 'open_request')).toBe(false);
    // The degraded plan is reviewed like any other.
    expect(step(r.next).actions).toMatchObject([{ type: 'transition', to: 'plan_review', cause: { source: 'degraded' } }]);
  });

  it('puts the plan to a person when the lead gives no revision', () => {
    let s = step(settle(settle(inReview(), PEER, object('Split the API out.')), THIRD, approve)).next; // to plan
    s = step(s).next; // lead dispatched
    s = step(settle(s, LEAD, { status: 'no_report' })).next; // asked again
    const r = step(settle(s, LEAD, { status: 'no_report' }));
    const v1 = r.next.plans.find((p) => p.version === 1)!;
    expect(r.actions).toEqual([
      expect.objectContaining({ type: 'open_request', kind: 'plan_dispute', payload: { cycle: 0, planId: v1.id, version: 1 } }),
    ]);
    expect(step(answer(r.next, planDisputeKey(0), 'proceed')).actions).toMatchObject([
      { type: 'pin_plan', planId: v1.id },
      { type: 'transition', from: 'plan', to: 'build' },
    ]);
  });

  it('treats a lead whose plan run failed as a failed member', () => {
    const s = step(workshop({ phase: 'plan' })).next;
    expect(step(settle(s, LEAD, { status: 'failed' })).actions).toEqual([
      expect.objectContaining({ type: 'open_request', kind: 'member_failed', choices: ['retry', 'stop'] }),
    ]);
  });

  it('does not pin twice', () => {
    const s = { ...settle(settle(inReview(), PEER, approve), THIRD, approve), planPinned: true };
    expect(decide(s, settings)).toEqual([expect.objectContaining({ type: 'transition', to: 'build' })]);
  });
});

describe('workshop engine: explore questions', () => {
  /** Explore with every member settled: the lead and peer asked, the third did not, or was skipped. */
  function explored(): WorkshopState {
    let s = step(workshop()).next;
    s = settle(s, LEAD, reported({ summary: 'a', questions: ['Which store?'] }));
    s = settle(s, PEER, reported({ summary: 'b', questions: ['Keep the old API?', 'Add a dependency?'] }));
    return settle(s, THIRD, { status: 'skipped' });
  }

  it('puts every question to a person in one request, and waits for it', () => {
    const r = step(explored());
    expect(r.actions).toEqual([
      {
        type: 'open_request',
        kind: 'input',
        dedupeKey: questionsKey(0),
        payload: {
          phase: 'explore',
          cycle: 0,
          questions: [
            { agentId: LEAD, question: 'Which store?' },
            { agentId: PEER, question: 'Keep the old API?' },
            { agentId: PEER, question: 'Add a dependency?' },
          ],
        },
        choices: [],
        ttlMs: settings.questionsTtlMs,
      },
    ]);
    // Still explore, nothing new to do until a person answers or the request runs out.
    expect(r.next.phase).toBe('explore');
    expect(decide(r.next, settings)).toEqual([]);
  });

  it('goes on to plan once the questions are answered', () => {
    const s = answer(step(explored()).next, questionsKey(0), 'Use Redis; keep the old API.');
    const request = s.requests[0]!;
    expect(step(s).actions).toEqual([
      {
        type: 'transition',
        from: 'explore',
        to: 'plan',
        cycle: 0,
        round: 0,
        cause: { settled: 'explore', questions: request.id, answered: true },
      },
    ]);
  });

  it('expires the request once its time is up, then plans without answers', () => {
    let s = step(explored()).next;
    s = { ...s, nowMs: s.nowMs + settings.questionsTtlMs - 1 };
    expect(decide(s, settings)).toEqual([]);
    s = { ...s, nowMs: s.nowMs + 1 };
    const request = s.requests[0]!;
    let r = step(s);
    expect(r.actions).toEqual([{ type: 'expire_request', requestId: request.id }]);
    r = step(r.next);
    expect(r.actions).toEqual([
      {
        type: 'transition',
        from: 'explore',
        to: 'plan',
        cycle: 0,
        round: 0,
        cause: { settled: 'explore', questions: request.id, answered: false },
      },
    ]);
  });

  it("asks nothing when no report has questions, and ignores a skipped member's questions", () => {
    let s = step(workshop()).next;
    s = settle(s, LEAD, reported({ summary: 'a', questions: [] }));
    s = settle(s, PEER, reported({ summary: 'b' }));
    // THIRD's dispatch failed with a report (as after a read-only violation); once skipped, its questions are not asked.
    s = settle(s, THIRD, { status: 'failed', report: { summary: 'c', questions: ['Ignored?'] } });
    s = step(s).next; // member_failed for THIRD
    s = step(answer(s, memberFailedKey('explore', 0, 0, THIRD), 'skip')).next;
    expect(s.members.find((m) => m.agentId === THIRD)!.skipped).toBe(true);
    expect(step(s).actions).toEqual([
      { type: 'transition', from: 'explore', to: 'plan', cycle: 0, round: 0, cause: { settled: 'explore' } },
    ]);
  });
});

describe('workshop engine: clocks', () => {
  const now = 10_000_000;

  it('asks once to cancel a running dispatch past its time budget', () => {
    let s = step(workshop({ nowMs: now })).next;
    s = settle(s, PEER, running(now - 600_001));
    const r = step(s);
    const cancel = r.actions.filter((a) => a.type === 'cancel_dispatch');
    expect(cancel).toEqual([{ type: 'cancel_dispatch', dispatchId: dispatchOf(s, PEER).id, reason: 'timeout' }]);
  });

  it('counts banked time from earlier spans toward the budget', () => {
    let s = step(workshop({ nowMs: now })).next;
    s = settle(s, PEER, { ...running(now - 100_000), elapsedMs: 550_000 });
    expect(decide(s, settings).filter((a) => a.type === 'cancel_dispatch')).toHaveLength(1);
    s = settle(s, PEER, { ...running(now - 10_000), elapsedMs: 550_000 });
    expect(decide(s, settings).filter((a) => a.type === 'cancel_dispatch')).toHaveLength(0);
  });

  it('stops the clock while a dispatch waits on a person and restarts it afterwards', () => {
    let s = step(workshop({ nowMs: now })).next;
    s = settle(s, PEER, { ...running(now - 60_000), waitingOnPerson: true });
    let r = step(s);
    expect(r.actions).toEqual([{ type: 'pause_dispatch', dispatchId: dispatchOf(s, PEER).id }]);
    s = r.next;
    expect(dispatchOf(s, PEER)).toMatchObject({ elapsedMs: 60_000, startedAtMs: null, pausedAtMs: now });

    // A day later the person answers; the paused span never counted.
    s = { ...s, nowMs: now + 86_400_000 };
    expect(decide(s, settings).filter((a) => a.type === 'cancel_dispatch')).toEqual([]);
    s = settle(s, PEER, { waitingOnPerson: false });
    r = step(s);
    expect(r.actions).toEqual([{ type: 'resume_dispatch', dispatchId: dispatchOf(s, PEER).id }]);
    expect(elapsedMs(dispatchOf(r.next, PEER), r.next.nowMs)).toBe(60_000);
  });
});

describe('workshop engine: missing reports and failures', () => {
  it('re-asks once after a run ends without a report, then asks a person', () => {
    let s = step(workshop()).next;
    s = settle(s, PEER, { status: 'no_report' });
    let r = step(s);
    expect(r.actions).toEqual([expect.objectContaining({ type: 'dispatch', agentId: PEER, round: 1 })]);
    s = settle(r.next, PEER, { status: 'no_report' });
    r = step(s);
    const key = memberFailedKey('explore', 0, 1, PEER);
    expect(r.actions).toEqual([
      {
        type: 'open_request',
        kind: 'member_failed',
        dedupeKey: key,
        payload: { phase: 'explore', agentId: PEER, dispatchId: dispatchOf(s, PEER).id, outcome: 'no_report' },
        choices: ['retry', 'skip', 'stop'],
      },
    ]);
    // Open request: nothing more until a person answers.
    expect(decide(r.next, settings)).toEqual([]);
  });

  it('asks a person at once when a run fails', () => {
    let s = step(workshop()).next;
    s = settle(s, PEER, { status: 'failed' });
    expect(step(s).actions).toMatchObject([{ type: 'open_request', kind: 'member_failed', choices: ['retry', 'skip', 'stop'] }]);
  });

  it('does not offer to skip the lead', () => {
    let s = step(workshop()).next;
    s = settle(s, LEAD, { status: 'failed' });
    expect(step(s).actions).toMatchObject([{ type: 'open_request', choices: ['retry', 'stop'] }]);
  });

  it('follows the answer: retry dispatches again, skip drops the member, stop ends the workshop', () => {
    let s = step(workshop()).next;
    s = settle(s, PEER, { status: 'failed' });
    s = step(s).next;
    const key = memberFailedKey('explore', 0, 0, PEER);

    const retried = step(answer(s, key, 'retry'));
    expect(retried.actions).toEqual([expect.objectContaining({ type: 'dispatch', agentId: PEER, round: 1 })]);

    const skipped = step(answer(s, key, 'skip'));
    expect(skipped.actions).toEqual([{ type: 'skip_member', agentId: PEER }]);
    let after = settle(settle(skipped.next, LEAD, reported()), THIRD, reported());
    expect(step(after).actions).toMatchObject([{ type: 'transition', to: 'plan' }]);
    after = step(after).next;
    expect(step(after).actions.map((a) => a.type === 'dispatch' && a.agentId)).toEqual([LEAD]);

    const stopped = step(answer(s, key, 'stop'));
    expect(stopped.actions).toEqual([{ type: 'stop', reason: `Stopped after ${PEER} failed in explore` }]);
    expect(decide(stopped.next, settings)).toEqual([]);
  });

  it('ignores a skip answer for the lead', () => {
    let s = step(workshop()).next;
    s = settle(s, LEAD, { status: 'failed' });
    s = step(s).next;
    expect(decide(answer(s, memberFailedKey('explore', 0, 0, LEAD), 'skip'), settings)).toEqual([]);
  });

  it('keeps a member settled once a later round reports, whatever earlier rounds did', () => {
    let s = step(workshop()).next;
    s = settle(s, PEER, { status: 'no_report' });
    s = step(s).next;
    s = settle(s, PEER, reported());
    s = settle(settle(s, LEAD, reported()), THIRD, reported());
    expect(step(s).actions).toMatchObject([{ type: 'transition', to: 'plan' }]);
  });
});

describe('workshop engine: quarantined worktrees', () => {
  const quarantine = (overrides: Partial<QuarantineView> = {}): QuarantineView => ({
    workspaceId: 'w-peer',
    agentId: PEER,
    runId: 'run-1',
    dispatchId: null,
    readOnly: false,
    canDiscard: true,
    awaitingRetry: false,
    ...overrides,
  });

  it("puts a read-only member's worktree back on its own, or re-reads it without a before-state", () => {
    const s = workshop({ quarantines: [quarantine({ readOnly: true })] });
    const r = step(s);
    expect(r.actions).toContainEqual({ type: 'recover_worktree', kind: 'reset_to_before', workspaceId: 'w-peer', runId: 'run-1', opKey: 'reset:run-1' });
    expect(r.actions.filter((a) => a.type === 'open_request')).toEqual([]);
    expect(decide(workshop({ quarantines: [quarantine({ readOnly: true, canDiscard: false })] }), settings)).toContainEqual({
      type: 'recover_worktree',
      kind: 'reconcile_worktree',
      workspaceId: 'w-peer',
      runId: 'run-1',
      opKey: 'reconcile:run-1',
    });
  });

  it("leaves a worktree whose interrupted run waits on its retry request to that request", () => {
    const s = building([pkg('api', PEER, [], 'branched')], { quarantines: [quarantine({ awaitingRetry: true })] });
    expect(decide(s, settings)).toEqual([]);
  });

  it("asks a person about a writing member's worktree and holds the package until it is decided", () => {
    let r = step(building([pkg('api', PEER, [], 'branched'), pkg('docs', PEER)]));
    const built = settlePackage(r.next, 'api', reported());
    const q = quarantine({ dispatchId: built.dispatches[0]!.id });
    r = step({ ...built, quarantines: [q] });
    const key = workspaceRecoveryKey(q);
    // No checkpoint and no next package while the worktree is held.
    expect(r.actions).toEqual([
      {
        type: 'open_request',
        kind: 'workspace_recovery',
        dedupeKey: key,
        payload: { workspaceId: 'w-peer', agentId: PEER, runId: 'run-1', dispatchId: q.dispatchId },
        choices: ['keep', 'discard', 'stop'],
      },
    ]);
    expect(decide(r.next, settings)).toEqual([]);

    // Keep: the worktree is re-read as it is, then the package goes on from the report.
    let kept = step(answer(r.next, key, 'keep'));
    expect(kept.actions).toEqual([{ type: 'recover_worktree', kind: 'reconcile_worktree', workspaceId: 'w-peer', runId: 'run-1', opKey: 'reconcile:run-1' }]);
    expect(decide(kept.next, settings)).toEqual([]);
    kept = step({ ...kept.next, quarantines: [] });
    expect(kept.actions).toEqual([checkpointOp('api')]);

    // Discard: the worktree goes back to the run's before-state, and the package is built again.
    let thrown = step(answer(r.next, key, 'discard'));
    expect(thrown.actions).toEqual([{ type: 'recover_worktree', kind: 'reset_to_before', workspaceId: 'w-peer', runId: 'run-1', opKey: 'reset:run-1' }]);
    thrown = step({ ...thrown.next, quarantines: [] });
    expect(thrown.actions).toEqual([buildOf(PEER, 'api', 1)]);

    expect(decide(answer(r.next, key, 'stop'), settings)).toEqual([{ type: 'stop', reason: 'Stopped over a quarantined worktree' }]);
  });

  it('offers no discard without a before-state, and asks only once per incident', () => {
    const s = building([pkg('api', PEER, [], 'branched')], { quarantines: [quarantine({ canDiscard: false })] });
    const r = step(s);
    expect(r.actions).toMatchObject([{ kind: 'workspace_recovery', choices: ['keep', 'stop'] }]);
    // A discard answer for a worktree with nothing to go back to does nothing.
    expect(decide(answer(r.next, workspaceRecoveryKey(quarantine()), 'discard'), settings)).toEqual([]);
  });
});

describe('workshop engine: check', () => {
  const checking = (overrides: Partial<WorkshopState> = {}) =>
    building([pkg('api', LEAD, [], 'integrated')], { phase: 'check', integrationHead: 'i1', ...overrides });
  const candidate = (status: CandidateView['status'], overrides: Partial<CandidateView> = {}): CandidateView => ({
    id: 'c1',
    version: 1,
    cycle: 0,
    round: 0,
    status,
    ...overrides,
  });

  it('takes the integration head as a candidate, has its checks run, then goes to Verify once they pass', () => {
    let r = step(checking());
    expect(r.actions).toEqual([{ type: 'check_op', kind: 'record_candidate', opKey: 'record_candidate:0:0' }]);
    expect(decide(r.next, settings)).toEqual([]);
    r = step({ ...r.next, candidate: candidate('checking') });
    expect(r.actions).toEqual([{ type: 'check_op', kind: 'run_checks', opKey: 'run_checks:c1', candidateId: 'c1' }]);
    expect(decide(r.next, settings)).toEqual([]);
    expect(decide({ ...r.next, candidate: candidate('passed') }, settings)).toEqual([
      { type: 'transition', from: 'check', to: 'verify', cycle: 0, round: 1, cause: { settled: 'check', candidate: 1 } },
    ]);
  });

  it('sends a candidate whose checks failed to Fix in a new cycle', () => {
    expect(decide(checking({ candidate: candidate('failed') }), settings)).toEqual([
      { type: 'transition', from: 'check', to: 'fix', cycle: 1, round: 0, cause: { settled: 'check', candidate: 1, checks: 'failed' } },
    ]);
  });

  it('records a new candidate when the latest is void or from an earlier cycle or round', () => {
    expect(decide(checking({ candidate: candidate('void') }), settings)).toEqual([
      { type: 'check_op', kind: 'record_candidate', opKey: 'record_candidate:0:0' },
    ]);
    expect(decide(checking({ cycle: 1, candidate: candidate('failed') }), settings)).toEqual([
      { type: 'check_op', kind: 'record_candidate', opKey: 'record_candidate:1:0' },
    ]);
    expect(decide(checking({ round: 2, candidate: candidate('passed', { round: 1 }) }), settings)).toEqual([
      { type: 'check_op', kind: 'record_candidate', opKey: 'record_candidate:0:2' },
    ]);
  });

  it('goes straight on without a repository, and to Approval in a solo workshop', () => {
    expect(decide(workshop({ phase: 'check' }), settings)).toEqual([
      { type: 'transition', from: 'check', to: 'verify', cycle: 0, round: 1, cause: { settled: 'check', checks: 'none' } },
    ]);
    expect(decide(checking({ playbook: 'solo', candidate: candidate('passed') }), settings)).toMatchObject([{ to: 'approval' }]);
  });
});

describe('workshop engine: verify, triage and fix', () => {
  const candidate: CandidateView = { id: 'c1', version: 1, cycle: 0, round: 0, status: 'passed' };
  const reviewing = (overrides: Partial<WorkshopState> = {}) =>
    building([pkg('api', LEAD, [], 'integrated'), pkg('ui', PEER, [], 'integrated')], {
      phase: 'verify',
      round: 1,
      candidate,
      integrationHead: 'i1',
      ...overrides,
    });
  const verifyOf = (agentId: string, round = 1) =>
    expect.objectContaining({ type: 'dispatch', phase: 'verify', purpose: 'verify', agentId, round, readOnly: true, packageKey: '' });
  const checkoutOf = (agentId: string) => ({ type: 'checkout_candidate', agentId, candidateId: 'c1', opKey: `checkout_candidate:c1:${agentId}` });
  const ready = (s: WorkshopState, ...agents: string[]) => {
    const next = structuredClone(s);
    for (const a of agents) next.packageOps[`checkout_candidate:c1:${a}`] = 'done';
    return next;
  };
  const finding = (id: string, overrides: Partial<FindingView> = {}): FindingView => ({
    id,
    cycle: 0,
    source: 'review',
    status: 'open',
    authorAgentId: PEER,
    dispatchId: null,
    requestId: null,
    ...overrides,
  });

  it("assigns each plan package to the next member after its owner, never the owner, passing over members who left", () => {
    const members = [LEAD, PEER, THIRD].map((agentId) => ({ agentId, skipped: false }));
    const packages = [pkg('api', LEAD), pkg('ui', PEER), pkg('docs', THIRD), pkg('gone', null), { ...pkg('api-fix1', LEAD), cycle: 1 }];
    expect(Object.fromEntries(assignReviews(members, packages))).toEqual({ [LEAD]: ['docs', 'gone'], [PEER]: ['api'], [THIRD]: ['ui'] });
    const peerLeft = members.map((m) => ({ ...m, skipped: m.agentId === PEER }));
    expect(Object.fromEntries(assignReviews(peerLeft, packages))).toEqual({ [LEAD]: ['docs', 'gone'], [THIRD]: ['api', 'ui'] });
  });

  it('puts each member on the candidate, then has every member verify it at once, read-only', () => {
    let r = step(reviewing());
    expect(r.actions).toEqual([checkoutOf(LEAD), checkoutOf(PEER), checkoutOf(THIRD)]);
    expect(decide(r.next, settings)).toEqual([]);
    r = step(ready(r.next, LEAD, PEER, THIRD));
    expect(r.actions).toEqual([verifyOf(LEAD), verifyOf(PEER), verifyOf(THIRD)]);
    // Without a repository there is nothing to put them on.
    expect(decide(workshop({ phase: 'verify', round: 1 }), settings)).toEqual([verifyOf(LEAD), verifyOf(PEER), verifyOf(THIRD)]);
  });

  it('writes what the members found, then has the lead triage it; with nothing found it goes to sign-off', () => {
    let s = step(ready(reviewing(), LEAD, PEER, THIRD)).next;
    s = settle(s, LEAD, reported({ summary: 'Fine.', findings: [] }));
    s = settle(s, PEER, reported({ summary: 'One issue.', findings: [{ package: 'api', severity: 'major', title: 'No retry', body: 'x' }] }));
    let r = step(settle(s, THIRD, reported({ summary: 'Fine.', findings: [] })));
    const peerDispatch = dispatchOf(r.next, PEER).id;
    expect(r.actions).toEqual([{ type: 'record_findings', dispatchIds: [peerDispatch] }]);
    r = step(r.next);
    expect(r.actions).toEqual([{ type: 'transition', from: 'verify', to: 'triage', cycle: 0, round: 2, cause: { settled: 'verify', open: 1 } }]);

    let quiet = step(ready(reviewing(), LEAD, PEER, THIRD)).next;
    for (const a of [LEAD, PEER, THIRD]) quiet = settle(quiet, a, reported({ summary: 'Fine.', findings: [] }));
    expect(decide(quiet, settings)).toEqual([{ type: 'transition', from: 'verify', to: 'sign_off', cycle: 0, round: 2, cause: { settled: 'verify', open: 0 } }]);
  });

  it('after a fix, has only the members whose findings it fixed verify again', () => {
    const s = reviewing({
      cycle: 1,
      round: 3,
      candidate: { ...candidate, cycle: 1, round: 2 },
      findings: [finding('f1', { status: 'fixed' }), finding('f2', { status: 'rejected', authorAgentId: THIRD }), finding('f3', { status: 'fixed', source: 'check', authorAgentId: null })],
      dispatches: [{ ...dispatchView(LEAD, 'verify', 0, 1), status: 'reported' }],
    });
    expect(decide(ready(s, LEAD, PEER, THIRD), settings)).toEqual([verifyOf(PEER, 3)]);
    // Fixes that only answered failed checks need no one to verify again.
    const checksOnly = { ...s, findings: [finding('f3', { status: 'fixed', source: 'check', authorAgentId: null })] };
    expect(decide(checksOnly, settings)).toEqual([{ type: 'transition', from: 'verify', to: 'sign_off', cycle: 1, round: 4, cause: { settled: 'verify', open: 0 } }]);
  });

  it('applies the triage, then sends accepted findings to Fix in the next cycle, or the candidate to sign-off', () => {
    const triaging = (findings: FindingView[]) =>
      ready(reviewing({ phase: 'triage', round: 2, findings }), LEAD, PEER, THIRD);
    let r = step(triaging([finding('f1'), finding('f2')]));
    expect(r.actions).toEqual([expect.objectContaining({ type: 'dispatch', phase: 'triage', purpose: 'triage', agentId: LEAD, round: 2 })]);
    const decisions = [
      { finding: 'f1', decision: 'accept', reason: '' },
      { finding: 'f2', decision: 'reject', reason: 'Out of scope' },
    ];
    r = step(settle(r.next, LEAD, reported({ summary: '', decisions })));
    expect(r.actions).toEqual([{ type: 'apply_triage', dispatchId: dispatchOf(r.next, LEAD).id }]);
    r = step(r.next);
    expect(r.actions).toEqual([{ type: 'transition', from: 'triage', to: 'fix', cycle: 1, round: 0, cause: { settled: 'triage', accepted: 1 } }]);

    let none = step(triaging([finding('f1')])).next;
    none = step(settle(none, LEAD, reported({ summary: '', decisions: [{ finding: 'f1', decision: 'reject', reason: 'No' }] }))).next;
    expect(decide(none, settings)).toEqual([{ type: 'transition', from: 'triage', to: 'sign_off', cycle: 0, round: 3, cause: { settled: 'triage', accepted: 0 } }]);
  });

  it('asks a person past the last fix cycle: another round, sign-off with known issues, or stop', () => {
    const s = reviewing({ phase: 'check', cycle: 3, round: 0, candidate: { ...candidate, cycle: 3, status: 'failed' }, findings: [finding('f1', { status: 'accepted', source: 'check' })] });
    let r = step(s);
    expect(r.actions).toEqual([
      { type: 'open_request', kind: 'fix_limit', dedupeKey: 'fix_limit:3', payload: { cycle: 3, accepted: 1 }, choices: ['another_round', 'sign_off', 'stop'] },
    ]);
    expect(decide(r.next, settings)).toEqual([]);
    expect(decide(answer(r.next, 'fix_limit:3', 'another_round'), settings)).toMatchObject([{ type: 'transition', to: 'fix', cycle: 4 }]);
    expect(decide(answer(r.next, 'fix_limit:3', 'sign_off'), settings)).toMatchObject([
      { type: 'transition', to: 'sign_off', cycle: 3, cause: { settled: 'check', checks: 'failed', knownIssues: true } },
    ]);
    expect(decide(answer(r.next, 'fix_limit:3', 'stop'), settings)).toEqual([{ type: 'stop', reason: 'Stopped at the fix limit' }]);
  });

  it('turns accepted findings into fix packages built from the integration head, then checks the result again', () => {
    let r = step(reviewing({ phase: 'fix', cycle: 1, round: 0, findings: [finding('f1', { status: 'accepted' })] }));
    expect(r.actions).toEqual([{ type: 'plan_fixes', cycle: 1 }]);
    r = step(r.next);
    expect(r.actions).toEqual([{ type: 'package_op', kind: 'branch_package', packageKey: 'fix1', opKey: 'branch_package:1:0:fix1', startCommit: 'i1' }]);
    r = step(opDone(r.next, 'branch_package:1:0:fix1', 'branched'));
    expect(r.actions).toEqual([expect.objectContaining({ type: 'dispatch', phase: 'fix', purpose: 'fix', agentId: LEAD, packageKey: 'fix1', round: 0, readOnly: false })]);
    r = step(settlePackage(r.next, 'fix1', reported({ summary: 'Fixed.' })));
    expect(r.actions).toEqual([{ type: 'package_op', kind: 'checkpoint', packageKey: 'fix1', opKey: 'checkpoint:1:0:fix1' }]);
    r = step(opDone(r.next, 'checkpoint:1:0:fix1', 'built'));
    expect(r.actions).toEqual([{ type: 'package_op', kind: 'integrate', packageKey: 'fix1', opKey: 'integrate:1:0:fix1' }]);
    r = step(opDone(r.next, 'integrate:1:0:fix1', 'integrated', 'i2'));
    expect(r.actions).toEqual([
      { type: 'close_fixes', cycle: 1 },
      { type: 'transition', from: 'fix', to: 'check', cycle: 1, round: 1, cause: { settled: 'fix', packages: 1, skipped: 0 } },
    ]);
    // The plan's packages of cycle 0 are not scheduled again.
    expect(r.actions.filter((a) => a.type === 'package_op')).toEqual([]);
  });

  it('goes straight back to Check when there is nothing left to fix', () => {
    expect(decide(reviewing({ phase: 'fix', cycle: 1, round: 0 }), settings)).toEqual([
      { type: 'close_fixes', cycle: 1 },
      { type: 'transition', from: 'fix', to: 'check', cycle: 1, round: 1, cause: { settled: 'fix', packages: 0 } },
    ]);
  });
});

function dispatchView(agentId: string, purpose: DispatchView['purpose'], cycle: number, round: number): DispatchView {
  return {
    id: `${agentId}-${purpose}-${cycle}-${round}`,
    phase: purpose === 'resolve' ? 'build' : (purpose as DispatchView['phase']),
    purpose,
    packageKey: '',
    cycle,
    round,
    agentId,
    status: 'pending',
    report: null,
    startedAtMs: null,
    pausedAtMs: null,
    elapsedMs: 0,
    timeoutMs: 600_000,
    cancelRequested: false,
    waitingOnPerson: false,
  };
}

describe('workshop engine: sign-off, approval and merge', () => {
  const candidate: CandidateView = { id: 'c1', version: 1, cycle: 0, round: 0, status: 'passed' };
  const at = (phase: WorkshopState['phase'], overrides: Partial<WorkshopState> = {}) => {
    const s = building([pkg('api', LEAD, [], 'integrated')], { phase, round: 2, candidate, integrationHead: 'i1', ...overrides });
    for (const a of [LEAD, PEER, THIRD]) s.packageOps[`checkout_candidate:c1:${a}`] = 'done';
    return s;
  };
  const signAll = (s: WorkshopState, refuse: Record<string, Record<string, unknown>> = {}) => {
    let next = step(s).next;
    for (const a of [LEAD, PEER, THIRD]) next = settle(next, a, reported(refuse[a] ?? { decision: 'sign', finding: null, findings: [], comments: '' }));
    return next;
  };

  it('has every member sign the candidate at once, then records the signatures and asks for approval', () => {
    const r = step(at('sign_off'));
    expect(r.actions).toEqual(
      [LEAD, PEER, THIRD].map((agentId) => expect.objectContaining({ type: 'dispatch', phase: 'sign_off', purpose: 'sign_off', agentId, readOnly: true }))
    );
    const signed = signAll(at('sign_off'));
    expect(decide(signed, settings)).toEqual([
      { type: 'record_signoffs', candidateId: 'c1', dispatchIds: [LEAD, PEER, THIRD].map((a) => dispatchOf(signed, a).id) },
      { type: 'transition', from: 'sign_off', to: 'approval', cycle: 0, round: 3, cause: { settled: 'sign_off', signed: 3 } },
    ]);
  });

  it('sends refusals back to triage: a raised finding is written, a cited one opened again', () => {
    const raised = { decision: 'refuse', finding: null, findings: [{ package: 'api', severity: 'blocker', title: 'Breaks login', body: 'x' }], comments: '' };
    const cited = { decision: 'refuse', finding: 'f-old', findings: [], comments: '' };
    const s = signAll(at('sign_off', { findings: [{ id: 'f-old', cycle: 0, source: 'review', status: 'rejected', authorAgentId: THIRD, dispatchId: null, requestId: null }] }), {
      [PEER]: raised,
      [THIRD]: cited,
    });
    expect(decide(s, settings)).toEqual([
      { type: 'record_findings', dispatchIds: [dispatchOf(s, PEER).id] },
      { type: 'reopen_findings', findingIds: ['f-old'] },
      { type: 'transition', from: 'sign_off', to: 'triage', cycle: 0, round: 3, cause: { settled: 'sign_off', refusals: 2 } },
    ]);
  });

  it('asks a person to approve the candidate, and merges it on approval', () => {
    let r = step(at('approval'));
    expect(r.actions).toEqual([
      {
        type: 'open_request',
        kind: 'approval',
        dedupeKey: 'approval:c1',
        payload: { candidateId: 'c1', version: 1, status: 'passed', knownIssues: 0 },
        choices: ['approve', 'request_changes', 'stop'],
      },
    ]);
    expect(decide(r.next, settings)).toEqual([]);
    const approved = answer(r.next, 'approval:c1', 'approve');
    const requestId = approved.requests[0]!.id;
    expect(decide(approved, settings)).toEqual([
      { type: 'record_approval', candidateId: 'c1', requestId },
      { type: 'transition', from: 'approval', to: 'merge', cycle: 0, round: 3, cause: { settled: 'approval', candidate: 1, approval: requestId } },
    ]);

    r = step(at('merge'));
    expect(r.actions).toEqual([{ type: 'merge_candidate', candidateId: 'c1', opKey: 'merge_candidate:c1' }]);
    expect(decide(r.next, settings)).toEqual([]);
    expect(decide({ ...r.next, candidate: { ...candidate, status: 'merged' } }, settings)).toEqual([
      { type: 'transition', from: 'merge', to: 'done', cycle: 0, round: 2, cause: { settled: 'merge', candidate: 1 } },
    ]);
  });

  it('turns a request for changes into an accepted finding and a fix cycle, and stops on request', () => {
    const r = step(at('approval'));
    const changes = answer(r.next, 'approval:c1', 'request_changes');
    const requestId = changes.requests[0]!.id;
    let next = step(changes);
    expect(next.actions).toEqual([{ type: 'record_person_finding', requestId, candidateId: 'c1' }]);
    next = step(next.next);
    expect(next.actions).toEqual([{ type: 'transition', from: 'approval', to: 'fix', cycle: 1, round: 0, cause: { settled: 'approval', changesRequested: requestId } }]);
    expect(decide(answer(r.next, 'approval:c1', 'stop'), settings)).toEqual([{ type: 'stop', reason: 'Stopped at approval' }]);
  });

  it('checks again when the candidate went void before approval or at the merge', () => {
    const voided = { ...candidate, status: 'void' as const };
    expect(decide(at('approval', { candidate: voided }), settings)).toEqual([
      { type: 'transition', from: 'approval', to: 'check', cycle: 0, round: 3, cause: { settled: 'approval', candidate: 'void' } },
    ]);
    expect(decide(at('merge', { candidate: voided }), settings)).toEqual([
      { type: 'transition', from: 'merge', to: 'check', cycle: 0, round: 3, cause: { settled: 'merge', candidate: 'void' } },
    ]);
  });

  it('without a repository, approves the reports and is done', () => {
    const s = workshop({ phase: 'approval', round: 2 });
    const r = step(s);
    expect(r.actions).toMatchObject([{ kind: 'approval', dedupeKey: 'approval:cycle-0-2', payload: { knownIssues: 0 } }]);
    expect(decide(answer(r.next, 'approval:cycle-0-2', 'approve'), settings)).toMatchObject([{ type: 'transition', to: 'done' }]);
  });
});
