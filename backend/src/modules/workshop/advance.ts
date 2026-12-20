import { createHash } from 'node:crypto';
import path from 'node:path';
import { and, desc, eq, inArray, isNull, ne, notInArray, sql } from 'drizzle-orm';
import { config } from '../../config';
import { db, type Tx } from '../../db/client';
import { canonicalJson } from '../../lib/canonical-json';
import {
  agents,
  approvals,
  candidates,
  dispatchReports,
  dispatches,
  findings,
  humanRequests,
  phaseTransitions,
  platformOps,
  signoffs,
  taskMembers,
  tasks,
  workPackages,
  workspaces,
  type RepositoryCheck,
  type Run,
  type Task,
  type TaskStatus,
  type WorkshopPhase,
} from '../../db/schema';
import { packageBranchName, workspaceBranchName, workspaceLeaf } from '../code-workspaces/branch-name';
import { findRepository } from '../code-workspaces/workspace.service';
import { crashPoint } from '../ownership/crash-points';
import { storage } from '../../storage/layout';
import { pinPlan, recordPlan } from './plans';
import type { TriageReport, VerificationReport } from './reports';
import { queuePlatformRun, requestPlatformOp } from './platform-ops';
import { createQueuedRun, worktreeGateKey } from '../runs/runs.service';
import { decide, type Action, type EngineSettings } from './engine';
import { FINISHED_PHASES } from './phases';
import { liveRoster, loadWorkshopState, snapshotOf, type WorkshopSnapshot } from './state';

/**
 * Advancing a workshop: lock the task row, load its state, apply what the
 * engine decides, and repeat until it decides nothing new, all in one
 * transaction. Anything that ends a run or answers a request only sets
 * tasks.advance_pending; this runs right after that commit and again from
 * the reconciler, so a crash between the two is caught up on the next pass.
 */

/** Rounds of decide-and-apply in one advance; each round moves at least one step. */
const MAX_ROUNDS = 12;
/** Consecutive failed advances before a person is asked. */
const MAX_FAILURES = 3;
export const ENGINE_ERROR_KEY = 'engine_error';

export function engineSettings(): EngineSettings {
  return {
    readOnlyTimeoutMs: config.workshopReadOnlyTimeoutMs,
    writeTimeoutMs: config.workshopWriteTimeoutMs,
    questionsTtlMs: config.workshopQuestionsTtlMs,
  };
}

export function statusForPhase(phase: WorkshopPhase): TaskStatus {
  switch (phase) {
    case 'sign_off':
    case 'approval':
    case 'merge':
      return 'in_review';
    case 'done':
      return 'done';
    case 'stopped':
      return 'cancelled';
    default:
      return 'in_progress';
  }
}

export interface AdvanceResult {
  applied: Action[];
  queued: Run[];
}

/** Test seam: the hook the start-runs step calls after an advance commits. */
let startRuns: (queued: Run[]) => Promise<void> = async (queued) => {
  const { startQueuedRuns } = await import('../runs/wake');
  await startQueuedRuns(queued);
};

export function setWorkshopRunStarterForTests(starter: ((queued: Run[]) => Promise<void>) | null): void {
  startRuns =
    starter ??
    (async (queued) => {
      const { startQueuedRuns } = await import('../runs/wake');
      await startQueuedRuns(queued);
    });
}

/**
 * Advances one workshop. Failures are counted; after three in a row the
 * engine stops retrying on its own and asks a person (engine_error).
 */
export async function advanceTask(taskId: string): Promise<AdvanceResult> {
  try {
    const result = await db.transaction((tx) => advanceWithin(tx, taskId));
    crashPoint('workshop.after_advance');
    if (result.queued.length > 0) await startRuns(result.queued);
    return result;
  } catch (error) {
    console.error(`Advancing workshop ${taskId} failed:`, error);
    await recordAdvanceFailure(taskId, error).catch((err) =>
      console.error(`Recording the advance failure of ${taskId} failed:`, err)
    );
    return { applied: [], queued: [] };
  }
}

const PHASE_ORDER: readonly WorkshopPhase[] = [
  'brief',
  'explore',
  'plan',
  'plan_review',
  'build',
  'check',
  'verify',
  'triage',
  'fix',
  'sign_off',
  'approval',
  'merge',
  'done',
];
let phaseLimit: WorkshopPhase | null = null;

/** Test seam: workshops go no further than `phase` (they can still stop); null lifts the limit. */
export function setWorkshopPhaseLimitForTests(phase: WorkshopPhase | null): void {
  phaseLimit = phase;
}

function withinLimit(actions: Action[]): Action[] {
  if (!phaseLimit) return actions;
  const last = PHASE_ORDER.indexOf(phaseLimit);
  return actions.filter((a) => a.type !== 'transition' || a.to === 'stopped' || PHASE_ORDER.indexOf(a.to) <= last);
}

async function advanceWithin(tx: Tx, taskId: string): Promise<AdvanceResult> {
  const applied: Action[] = [];
  const queued: Run[] = [];
  for (let round = 0; round < MAX_ROUNDS; round += 1) {
    const [task] = await tx.select().from(tasks).where(eq(tasks.id, taskId)).for('update');
    if (!task || task.playbook === 'legacy') return { applied, queued };
    const actions = withinLimit(decide(await loadWorkshopState(tx, task), engineSettings()));
    if (actions.length === 0) {
      await tx
        .update(tasks)
        .set({ advancePending: false, advanceFailures: 0 })
        .where(eq(tasks.id, taskId));
      return { applied, queued };
    }
    for (const action of actions) {
      await applyAction(tx, task, action, queued);
      applied.push(action);
    }
  }
  throw new Error(`Workshop ${taskId} did not settle within ${MAX_ROUNDS} rounds`);
}

async function recordAdvanceFailure(taskId: string, error: unknown): Promise<void> {
  await db.transaction(async (tx) => {
    const [task] = await tx
      .update(tasks)
      .set({ advanceFailures: sql`${tasks.advanceFailures} + 1` })
      .where(eq(tasks.id, taskId))
      .returning();
    if (!task || task.advanceFailures < MAX_FAILURES) return;
    await openEngineRequest(tx, task.id, {
      kind: 'engine_error',
      dedupeKey: ENGINE_ERROR_KEY,
      payload: { error: error instanceof Error ? error.message : String(error), failures: task.advanceFailures },
      choices: ['retry', 'stop'],
    });
    // A person decides from here; the reconciler stops retrying.
    await tx.update(tasks).set({ advancePending: false }).where(eq(tasks.id, taskId));
  });
}

async function openEngineRequest(
  tx: Tx,
  taskId: string,
  request: {
    kind: (typeof humanRequests.$inferInsert)['kind'];
    dedupeKey: string;
    payload: Record<string, unknown>;
    choices: string[];
    ttlMs?: number;
  }
): Promise<void> {
  const [open] = await tx
    .select({ id: humanRequests.id })
    .from(humanRequests)
    .where(
      and(
        eq(humanRequests.taskId, taskId),
        eq(humanRequests.dedupeKey, request.dedupeKey),
        eq(humanRequests.status, 'open')
      )
    )
    .limit(1);
  if (open) return;
  await tx.insert(humanRequests).values({
    taskId,
    kind: request.kind,
    payload: request.payload,
    choices: request.choices,
    dedupeKey: request.dedupeKey,
    // On the database clock, which the engine compares it with.
    ...(request.ttlMs !== undefined
      ? { expiresAt: sql`clock_timestamp() + ${request.ttlMs}::integer * interval '1 millisecond'` }
      : {}),
  });
}

export interface FrozenRepository {
  ref: string | null;
  commit: string | null;
  setupCommand?: string | null;
  checks?: RepositoryCheck[];
}

/** Freezes what the workshop works from; the base commit and checks are read by the caller, outside the transaction. */
export async function freezeSnapshot(tx: Tx, task: Task, base: FrozenRepository): Promise<void> {
  const roster = await liveRoster(tx, task.id);
  const leadAgentId = task.leadAgentId ?? roster[0]!;
  const snapshot: WorkshopSnapshot = {
    brief: task.brief,
    title: task.title,
    repositoryId: task.repositoryId,
    baseRef: base.ref,
    baseCommit: base.commit,
    roster,
    leadAgentId,
    signers: roster,
    parallelism: task.parallelism ?? Math.min(roster.length, config.workshopMaxParallelism),
    playbook: task.playbook === 'solo' ? 'solo' : 'build',
    setupCommand: base.setupCommand ?? null,
    checks: base.checks ?? [],
  };
  const hash = createHash('sha256').update(canonicalJson(snapshot)).digest('hex');
  await tx
    .update(tasks)
    .set({ snapshot: snapshot as unknown as Record<string, unknown>, snapshotHash: hash, parallelism: snapshot.parallelism })
    .where(eq(tasks.id, task.id));
}

function phaseLabel(phase: WorkshopPhase): string {
  return phase.replace('_', ' ');
}

async function applyAction(tx: Tx, task: Task, action: Action, queued: Run[]): Promise<void> {
  switch (action.type) {
    case 'freeze_snapshot':
      await freezeSnapshot(tx, task, { ref: task.baseRef, commit: null });
      return;
    case 'prepare_worktrees':
      queued.push(...(await prepareWorktrees(tx, task)));
      return;
    case 'cleanup_worktrees':
      queued.push(...(await cleanupWorktrees(tx, task)));
      return;
    case 'dispatch': {
      const [agent] = await tx.select().from(agents).where(eq(agents.id, action.agentId)).limit(1);
      // A member works in their own worktree; a workshop without a repository has none.
      const [worktree] = await tx
        .select({ id: workspaces.id })
        .from(workspaces)
        .where(
          and(
            eq(workspaces.taskId, task.id),
            eq(workspaces.kind, 'member'),
            eq(workspaces.agentId, action.agentId),
            notInArray(workspaces.status, ['merged', 'retained', 'abandoned'])
          )
        );
      const [row] = await tx
        .insert(dispatches)
        .values({
          taskId: task.id,
          phase: action.phase,
          purpose: action.purpose,
          packageKey: action.packageKey,
          cycle: action.cycle,
          round: action.round,
          agentId: action.agentId,
          workspaceId: worktree?.id ?? null,
          timeoutMs: action.timeoutMs,
          // A deleted agent cannot run; its dispatch fails and the engine asks a person.
          ...(agent ? {} : { status: 'failed' as const, endedAt: new Date() }),
        })
        .onConflictDoNothing()
        .returning();
      if (!row || !agent) return;
      const snapshot = snapshotOf(task);
      const run = await createQueuedRun(
        task.userId,
        {
          agentId: agent.id,
          agentName: agent.name,
          taskId: task.id,
          trigger: 'dispatch',
          reason: `Workshop on task #${task.number} (${snapshot?.title ?? task.title}): ${phaseLabel(action.phase)}`,
          dispatchId: row.id,
          // Members on different worktrees, or without one, run at the same time.
          workspaceId: row.workspaceId,
          gateKey: worktreeGateKey(row.workspaceId),
        },
        tx
      );
      queued.push(run);
      return;
    }
    case 'cancel_dispatch':
      await tx
        .update(dispatches)
        .set({ cancelRequestedAt: sql`clock_timestamp()`, updatedAt: new Date() })
        .where(and(eq(dispatches.id, action.dispatchId), isNull(dispatches.cancelRequestedAt)));
      return;
    case 'pause_dispatch':
      await tx
        .update(dispatches)
        .set({
          elapsedMs: sql`${dispatches.elapsedMs} + COALESCE((extract(epoch from clock_timestamp() - ${dispatches.startedAt}) * 1000)::integer, 0)`,
          startedAt: null,
          pausedAt: sql`clock_timestamp()`,
          updatedAt: new Date(),
        })
        .where(and(eq(dispatches.id, action.dispatchId), isNull(dispatches.pausedAt)));
      return;
    case 'resume_dispatch':
      await tx
        .update(dispatches)
        .set({ pausedAt: null, startedAt: sql`clock_timestamp()`, updatedAt: new Date() })
        .where(eq(dispatches.id, action.dispatchId));
      return;
    case 'open_request':
      await openEngineRequest(tx, task.id, action);
      return;
    case 'expire_request':
      await tx
        .update(humanRequests)
        .set({ status: 'expired' })
        .where(and(eq(humanRequests.id, action.requestId), eq(humanRequests.status, 'open')));
      return;
    case 'record_plan':
      await recordPlan(tx, task, action);
      return;
    case 'pin_plan':
      await pinPlan(tx, task, action.planId);
      return;
    case 'package_op':
      queued.push(...(await requestPackageOp(tx, task, action)));
      return;
    case 'retry_op': {
      // A person asked for the failed operation again: from its first attempt.
      const [op] = await tx
        .update(platformOps)
        .set({ status: 'wanted', error: null, updatedAt: new Date() })
        .where(and(eq(platformOps.taskId, task.id), eq(platformOps.opKey, action.opKey), eq(platformOps.status, 'failed')))
        .returning();
      if (op) queued.push(await queuePlatformRun(tx, task.userId, op, { attempt: 1, reason: `Retrying platform operation ${op.kind} at a person's request` }));
      return;
    }
    case 'check_op':
      queued.push(...(await requestCheckOp(tx, task, action)));
      return;
    case 'checkout_candidate': {
      const [worktree] = await tx
        .select({ id: workspaces.id })
        .from(workspaces)
        .where(and(eq(workspaces.taskId, task.id), eq(workspaces.kind, 'member'), eq(workspaces.agentId, action.agentId), LIVE_WORKTREE));
      if (!worktree) throw new Error(`Member ${action.agentId} has no worktree to read the candidate in`);
      const { run } = await requestPlatformOp(tx, {
        userId: task.userId,
        taskId: task.id,
        opKey: action.opKey,
        kind: 'checkout_candidate',
        args: { candidateId: action.candidateId },
        workspaceId: worktree.id,
        // Not tied to a phase: asked for in Verify, it may only run once Triage has begun.
      });
      if (run) queued.push(run);
      return;
    }
    case 'record_findings':
      await recordFindings(tx, task, action.dispatchIds);
      return;
    case 'apply_triage':
      await applyTriage(tx, task, action.dispatchId);
      return;
    case 'plan_fixes':
      await planFixes(tx, task, action.cycle);
      return;
    case 'close_fixes':
      await closeFixes(tx, task, action.cycle);
      return;
    case 'reopen_findings':
      // A refusal stands on these; triage decides them again.
      await tx
        .update(findings)
        .set({ status: 'open', triageReason: null, updatedAt: new Date() })
        .where(and(eq(findings.taskId, task.id), inArray(findings.id, action.findingIds)));
      return;
    case 'record_signoffs':
      for (const dispatchId of action.dispatchIds) {
        const [dispatch] = await tx.select().from(dispatches).where(eq(dispatches.id, dispatchId));
        if (!dispatch) continue;
        await tx
          .insert(signoffs)
          .values({ taskId: task.id, candidateId: action.candidateId, agentId: dispatch.agentId, dispatchId })
          .onConflictDoNothing();
      }
      return;
    case 'record_approval': {
      const [existing] = await tx.select({ id: approvals.id }).from(approvals).where(eq(approvals.candidateId, action.candidateId));
      if (existing) return;
      const [request] = await tx.select().from(humanRequests).where(eq(humanRequests.id, action.requestId));
      const note = typeof request?.answer?.note === 'string' ? request.answer.note : '';
      await tx.insert(approvals).values({
        taskId: task.id,
        userId: task.userId,
        decision: 'approved',
        body: note || 'Approved for merge.',
        candidateId: action.candidateId,
      });
      return;
    }
    case 'record_person_finding': {
      const [request] = await tx.select().from(humanRequests).where(eq(humanRequests.id, action.requestId));
      const note = typeof request?.answer?.note === 'string' ? request.answer.note : '';
      await tx
        .insert(findings)
        .values({
          taskId: task.id,
          cycle: task.cycle,
          candidateId: action.candidateId,
          source: 'person',
          requestId: action.requestId,
          severity: 'major',
          title: 'Changes requested before approval',
          body: note || 'A person asked for changes before approving.',
          // A person's request is not up for triage.
          status: 'accepted',
        })
        .onConflictDoNothing();
      return;
    }
    case 'merge_candidate': {
      const [integration] = await tx
        .select({ id: workspaces.id })
        .from(workspaces)
        .where(and(eq(workspaces.taskId, task.id), eq(workspaces.kind, 'integration'), LIVE_WORKTREE));
      if (!integration) throw new Error('The workshop has no integration worktree to deliver');
      const { run } = await requestPlatformOp(tx, {
        userId: task.userId,
        taskId: task.id,
        opKey: action.opKey,
        kind: 'merge_candidate',
        args: { candidateId: action.candidateId },
        workspaceId: integration.id,
        phase: 'merge',
        cycle: task.cycle,
      });
      if (run) queued.push(run);
      return;
    }
    case 'recover_worktree': {
      // Exempt from the quarantine at admission; settling it releases the worktree.
      const { run } = await requestPlatformOp(tx, {
        userId: task.userId,
        taskId: task.id,
        opKey: action.opKey,
        kind: action.kind,
        args: { runId: action.runId },
        workspaceId: action.workspaceId,
      });
      if (run) queued.push(run);
      return;
    }
    case 'reassign_package':
      // The next attempt branches again, in the new owner's worktree, from where the previous owner left the package.
      await tx
        .update(workPackages)
        .set({
          ownerAgentId: action.agentId,
          attempt: sql`${workPackages.attempt} + 1`,
          status: 'pending',
          branch: null,
          updatedAt: new Date(),
        })
        .where(and(eq(workPackages.taskId, task.id), eq(workPackages.key, action.packageKey)));
      return;
    case 'skip_package':
      await tx
        .update(workPackages)
        .set({ status: 'skipped', updatedAt: new Date() })
        .where(and(eq(workPackages.taskId, task.id), eq(workPackages.key, action.packageKey)));
      return;
    case 'skip_member':
      await tx
        .update(taskMembers)
        .set({ state: 'skipped', updatedAt: new Date() })
        .where(and(eq(taskMembers.taskId, task.id), eq(taskMembers.agentId, action.agentId)));
      return;
    case 'transition':
      await moveToPhase(tx, task, action.from, action.to, action.cycle, action.round, action.cause);
      return;
    case 'stop':
      await stopWorkshopWithin(tx, task, { reason: action.reason });
      return;
  }
}

/**
 * Ends a workshop: running dispatches are told to stop, queued runs of a stopped workshop are refused at admission,
 * and its open requests are closed, since nothing acts on their answers any more. `answering` is the request whose
 * answer stops the workshop; it is left for that answer. Retry requests stay with the recovery service.
 */
export async function stopWorkshopWithin(
  tx: Tx,
  task: Task,
  cause: Record<string, unknown>,
  answering?: string
): Promise<void> {
  await moveToPhase(tx, task, task.phase, 'stopped', task.cycle, task.round, cause);
  await tx
    .update(dispatches)
    .set({ cancelRequestedAt: sql`clock_timestamp()`, updatedAt: new Date() })
    .where(
      and(
        eq(dispatches.taskId, task.id),
        inArray(dispatches.status, ['pending', 'running']),
        isNull(dispatches.cancelRequestedAt)
      )
    );
  await tx
    .update(humanRequests)
    .set({ status: 'cancelled', answeredAt: sql`now()` })
    .where(
      and(
        eq(humanRequests.taskId, task.id),
        eq(humanRequests.status, 'open'),
        ne(humanRequests.kind, 'retry'),
        answering ? ne(humanRequests.id, answering) : undefined
      )
    );
}

/**
 * Brief's worktrees: the integration worktree on the task branch and one
 * worktree per member, detached at the frozen base commit. Rows first, then
 * one prepare_worktree operation each; both are keyed, so a repeated advance
 * adds nothing. Returns the platform runs to start after commit.
 */
async function prepareWorktrees(tx: Tx, task: Task): Promise<Run[]> {
  const snapshot = snapshotOf(task);
  const repository = await findRepository(task.userId, task.repositoryId);
  if (!snapshot?.baseCommit || !repository) throw new Error('A workshop on a repository needs its base commit and repository');
  const root = storage.worktreesRoot(task.userId);
  const live = notInArray(workspaces.status, ['merged', 'retained', 'abandoned']);
  const wanted: { kind: 'integration' | 'member'; agentId: string | null; branch: string | null }[] = [
    { kind: 'integration', agentId: null, branch: workspaceBranchName(task.number, null) },
    ...snapshot.roster.map((agentId) => ({ kind: 'member' as const, agentId, branch: null })),
  ];
  const queued: Run[] = [];
  for (const want of wanted) {
    const [existing] = await tx
      .select()
      .from(workspaces)
      .where(
        and(
          eq(workspaces.taskId, task.id),
          eq(workspaces.kind, want.kind),
          want.agentId ? eq(workspaces.agentId, want.agentId) : isNull(workspaces.agentId),
          live
        )
      );
    const row =
      existing ??
      (
        await tx
          .insert(workspaces)
          .values({
            userId: task.userId,
            taskId: task.id,
            repositoryId: repository.id,
            kind: want.kind,
            agentId: want.agentId,
            worktreePath: path.join(root, workspaceLeaf(task.id, want.kind, want.agentId)),
            branchName: want.branch,
            currentBranch: want.branch,
            baseRef: snapshot.baseRef ?? repository.defaultBranch,
            baseCommit: snapshot.baseCommit,
            status: 'preparing',
          })
          .returning()
      )[0]!;
    const { run } = await requestPlatformOp(tx, {
      userId: task.userId,
      taskId: task.id,
      opKey: `prepare:${row.id}`,
      kind: 'prepare_worktree',
      workspaceId: row.id,
      phase: 'brief',
      cycle: 0,
    });
    if (run) queued.push(run);
  }
  return queued;
}

const LIVE_WORKTREE = notInArray(workspaces.status, ['merged', 'retained', 'abandoned']);

/**
 * A package operation in the worktree it belongs to: the integration
 * worktree to merge, the owner's for everything else. Keyed by the engine,
 * so asking again queues nothing. A reassigned package branches from where
 * its previous owner left it and keeps the start it grew from.
 */
async function requestPackageOp(tx: Tx, task: Task, action: Extract<Action, { type: 'package_op' }>): Promise<Run[]> {
  const [pkg] = await tx
    .select()
    .from(workPackages)
    .where(and(eq(workPackages.taskId, task.id), eq(workPackages.key, action.packageKey)));
  if (!pkg) throw new Error(`Package "${action.packageKey}" does not exist`);
  if (action.kind !== 'integrate' && !pkg.ownerAgentId) throw new Error(`Package "${pkg.key}" has no owner to work for`);
  const [worktree] = await tx
    .select({ id: workspaces.id })
    .from(workspaces)
    .where(
      action.kind === 'integrate'
        ? and(eq(workspaces.taskId, task.id), eq(workspaces.kind, 'integration'), LIVE_WORKTREE)
        : and(eq(workspaces.taskId, task.id), eq(workspaces.kind, 'member'), eq(workspaces.agentId, pkg.ownerAgentId!), LIVE_WORKTREE)
    );
  if (!worktree) throw new Error(`Package "${pkg.key}" has no worktree for ${action.kind}`);
  const args: Record<string, unknown> = { packageKey: pkg.key };
  if (action.kind === 'branch_package') {
    args.branch = packageBranchName(task.number, pkg.key, pkg.attempt);
    const resumed = pkg.attempt > 0 && pkg.startCommit !== null;
    args.startCommit = resumed ? pkg.startCommit : action.startCommit;
    if (resumed) args.fromCommit = pkg.headCommit ?? pkg.startCommit;
  } else if (action.kind === 'checkpoint' || action.kind === 'finish_resolve' || action.kind === 'park_package') {
    const [owner] = await tx.select({ name: agents.name }).from(agents).where(eq(agents.id, pkg.ownerAgentId!));
    args.author = owner?.name ?? '';
  }
  const { run } = await requestPlatformOp(tx, {
    userId: task.userId,
    taskId: task.id,
    opKey: action.opKey,
    kind: action.kind,
    args,
    workspaceId: worktree.id,
    // Build or Fix: package operations never outlive their phase.
    phase: task.phase,
    cycle: task.cycle,
  });
  return run ? [run] : [];
}

/** Writes the findings reported by these dispatches, once each: a report is keyed by its dispatch and place. */
async function recordFindings(tx: Tx, task: Task, dispatchIds: string[]): Promise<void> {
  const [candidate] = await tx
    .select({ id: candidates.id })
    .from(candidates)
    .where(eq(candidates.taskId, task.id))
    .orderBy(desc(candidates.version))
    .limit(1);
  for (const dispatchId of dispatchIds) {
    const [row] = await tx
      .select({ dispatch: dispatches, report: dispatchReports.report })
      .from(dispatches)
      .innerJoin(dispatchReports, eq(dispatchReports.dispatchId, dispatches.id))
      .where(eq(dispatches.id, dispatchId));
    if (!row) continue;
    const reported = (row.report as unknown as VerificationReport).findings ?? [];
    for (const [ordinal, f] of reported.entries()) {
      await tx
        .insert(findings)
        .values({
          taskId: task.id,
          cycle: row.dispatch.cycle,
          candidateId: candidate?.id ?? null,
          source: row.dispatch.purpose === 'sign_off' ? 'sign_off' : 'review',
          dispatchId,
          authorAgentId: row.dispatch.agentId,
          packageKey: f.package,
          severity: f.severity,
          ordinal,
          title: f.title,
          body: f.body,
        })
        .onConflictDoNothing();
    }
  }
}

/** Applies the lead's decisions to the findings still open; a decision about one already decided changes nothing. */
async function applyTriage(tx: Tx, task: Task, dispatchId: string): Promise<void> {
  const [report] = await tx.select().from(dispatchReports).where(eq(dispatchReports.dispatchId, dispatchId));
  if (!report) return;
  for (const d of (report.report as unknown as TriageReport).decisions) {
    await tx
      .update(findings)
      .set({
        status: d.decision === 'accept' ? 'accepted' : 'rejected',
        triageReason: d.reason || null,
        ...(d.decision === 'accept' && d.package ? { packageKey: d.package } : {}),
        updatedAt: new Date(),
      })
      .where(and(eq(findings.id, d.finding), eq(findings.taskId, task.id), eq(findings.status, 'open')));
  }
}

/**
 * One fix package per plan package with accepted findings, owned by that
 * package's owner while they take part (the lead otherwise), and one for the
 * lead with the findings about the result as a whole. Each starts from the
 * integration head; keyed by cycle, so planning again adds nothing.
 */
async function planFixes(tx: Tx, task: Task, cycle: number): Promise<void> {
  const accepted = await tx
    .select()
    .from(findings)
    .where(and(eq(findings.taskId, task.id), eq(findings.status, 'accepted')));
  const planned = await tx.select().from(workPackages).where(and(eq(workPackages.taskId, task.id), eq(workPackages.cycle, 0)));
  if (accepted.length === 0 || planned.length === 0) return;
  const taking = new Set(
    (
      await tx
        .select({ agentId: taskMembers.agentId })
        .from(taskMembers)
        .where(and(eq(taskMembers.taskId, task.id), eq(taskMembers.state, 'active')))
    ).map((m) => m.agentId)
  );
  const lead = snapshotOf(task)?.leadAgentId ?? task.leadAgentId;
  const groups = new Map<string, typeof accepted>();
  for (const f of accepted) {
    const home = planned.find((p) => p.key === f.packageKey);
    const key = home ? `${home.key}-fix${cycle}` : `fix${cycle}`;
    groups.set(key, [...(groups.get(key) ?? []), f]);
  }
  for (const [key, group] of groups) {
    const home = planned.find((p) => p.key === group[0]!.packageKey);
    const owner = home?.ownerAgentId && taking.has(home.ownerAgentId) ? home.ownerAgentId : lead;
    await tx
      .insert(workPackages)
      .values({
        taskId: task.id,
        planId: planned[0]!.planId,
        key,
        title: home ? `Fix ${home.key}: ${home.title}` : 'Fix the result as a whole',
        ownerAgentId: owner,
        area: home?.area ?? 'Wherever the findings point',
        dependsOn: [],
        acceptance: group.map((f) => f.title),
        cycle,
        findingIds: group.map((f) => f.id),
      })
      .onConflictDoNothing();
  }
}

/** Once a cycle's fix packages are in or skipped: the findings of those merged are fixed, those of skipped ones rejected. */
async function closeFixes(tx: Tx, task: Task, cycle: number): Promise<void> {
  const fixes = await tx.select().from(workPackages).where(and(eq(workPackages.taskId, task.id), eq(workPackages.cycle, cycle)));
  for (const fix of fixes) {
    if (fix.findingIds.length === 0) continue;
    const skipped = fix.status === 'skipped';
    await tx
      .update(findings)
      .set({
        status: skipped ? 'rejected' : 'fixed',
        ...(skipped ? { triageReason: 'A person skipped the package that was to fix it' } : {}),
        updatedAt: new Date(),
      })
      .where(and(inArray(findings.id, fix.findingIds), eq(findings.status, 'accepted')));
  }
}

/**
 * record_candidate runs in the integration worktree; run_checks in the
 * task's check worktree, whose row is made the first time, detached at the
 * candidate. Keyed by the engine, so asking again queues nothing.
 */
async function requestCheckOp(tx: Tx, task: Task, action: Extract<Action, { type: 'check_op' }>): Promise<Run[]> {
  const [integration] = await tx
    .select()
    .from(workspaces)
    .where(and(eq(workspaces.taskId, task.id), eq(workspaces.kind, 'integration'), LIVE_WORKTREE));
  if (!integration) throw new Error('The workshop has no integration worktree to take a candidate from');
  let workspaceId = integration.id;
  const args: Record<string, unknown> = { cycle: task.cycle, round: task.round };
  if (action.kind === 'run_checks') {
    const [candidate] = await tx.select().from(candidates).where(eq(candidates.id, action.candidateId!));
    if (!candidate) throw new Error('The candidate to check does not exist');
    args.candidateId = candidate.id;
    const [existing] = await tx
      .select({ id: workspaces.id })
      .from(workspaces)
      .where(and(eq(workspaces.taskId, task.id), eq(workspaces.kind, 'check'), LIVE_WORKTREE));
    workspaceId =
      existing?.id ??
      (
        await tx
          .insert(workspaces)
          .values({
            userId: task.userId,
            taskId: task.id,
            repositoryId: integration.repositoryId,
            kind: 'check',
            agentId: null,
            worktreePath: path.join(path.dirname(integration.worktreePath), 'check'),
            branchName: null,
            currentBranch: null,
            baseRef: integration.baseRef,
            baseCommit: candidate.commit,
            status: 'preparing',
          })
          .returning({ id: workspaces.id })
      )[0]!.id;
  }
  const { run } = await requestPlatformOp(tx, {
    userId: task.userId,
    taskId: task.id,
    opKey: action.opKey,
    kind: action.kind,
    args,
    workspaceId,
    phase: 'check',
    cycle: task.cycle,
  });
  return run ? [run] : [];
}

/** Once a workshop ends, its members' and check worktrees go; the integration worktree stays for its merge or a person. */
async function cleanupWorktrees(tx: Tx, task: Task): Promise<Run[]> {
  const rows = await tx
    .select()
    .from(workspaces)
    .where(
      and(
        eq(workspaces.taskId, task.id),
        inArray(workspaces.kind, ['member', 'check']),
        notInArray(workspaces.status, ['merged', 'retained', 'abandoned'])
      )
    );
  const queued: Run[] = [];
  for (const row of rows) {
    const { run } = await requestPlatformOp(tx, {
      userId: task.userId,
      taskId: task.id,
      opKey: `cleanup:${row.id}`,
      kind: 'cleanup',
      workspaceId: row.id,
    });
    if (run) queued.push(run);
  }
  return queued;
}

export async function moveToPhase(
  tx: Tx,
  task: Pick<Task, 'id'>,
  from: WorkshopPhase | null,
  to: WorkshopPhase,
  cycle: number,
  round: number,
  cause: Record<string, unknown>
): Promise<void> {
  const finished = FINISHED_PHASES.includes(to);
  await tx
    .update(tasks)
    .set({
      phase: to,
      cycle,
      round,
      status: statusForPhase(to),
      updatedAt: new Date(),
      ...(finished ? { closedAt: new Date() } : {}),
    })
    .where(eq(tasks.id, task.id));
  // Read after the update above, under the task row lock that every timeline append also takes.
  await tx.insert(phaseTransitions).values({
    taskId: task.id,
    fromPhase: from,
    toPhase: to,
    cycle,
    round,
    cause,
    turnSeq: sql`(SELECT ${tasks.turnCounter} FROM ${tasks} WHERE ${tasks.id} = ${task.id})`,
  });
}

/**
 * Workshops the reconciler should advance: flagged ones, running ones whose
 * clocks may have run out, and ones waiting on an engine request that has
 * expired.
 */
export async function workshopsToAdvance(): Promise<string[]> {
  const rows = await db
    .select({ id: tasks.id })
    .from(tasks)
    .where(
      sql`${tasks.advancePending} OR (${tasks.playbook} <> 'legacy' AND ${tasks.phase} IS NOT NULL AND ${tasks.phase} NOT IN ('done', 'stopped') AND EXISTS (SELECT 1 FROM ${dispatches} d WHERE d.task_id = ${tasks.id} AND d.status = 'running')) OR EXISTS (SELECT 1 FROM ${humanRequests} h WHERE h.task_id = ${tasks.id} AND h.status = 'open' AND h.dedupe_key IS NOT NULL AND h.expires_at <= clock_timestamp())`
    );
  return rows.map((r) => r.id);
}
