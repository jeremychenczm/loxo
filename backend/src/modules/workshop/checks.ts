import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { killProcessTree } from '@swarmdev/shared';
import { and, eq, sql } from 'drizzle-orm';
import { config } from '../../config';
import { db, type Tx } from '../../db/client';
import {
  candidates,
  checkRuns,
  findings,
  tasks,
  type CheckRunStatus,
  type PlatformOp,
  type RepositoryCheck,
  type Workspace,
} from '../../db/schema';
import { canonicalJson } from '../../lib/canonical-json';
import { childEnv } from '../../lib/child-env';
import { localGitDriver } from '../code-workspaces/local-git-driver';
import { findRepository, getWorkspace } from '../code-workspaces/workspace.service';
import { newLaunchTag, resolveLauncher, underLauncher } from '../hosts/launcher/launcher';
import { crashPoint } from '../ownership/crash-points';
import { recordSessionStart } from '../runs/runs.service';
import type { PlatformOpContext, PlatformOpHandler } from './platform-ops';
import { snapshotOf } from './state';

/**
 * Candidates and checks. The integration head, once every package is in, is
 * recorded as a candidate; the platform then runs the repository's setup and
 * checks against it in a worktree of their own, detached at the candidate,
 * and every failed check becomes a finding that has to be fixed.
 */

/** Longest stretch of a check's output kept: its end, where failures show. */
export const MAX_CHECK_LOG_BYTES = 64 * 1024;

export const SETUP_CHECK_NAME = 'setup';

/** The checks configuration a candidate is checked against, as one hash. */
export function checksDigest(setupCommand: string | null | undefined, checks: RepositoryCheck[] | undefined): string {
  return createHash('sha256')
    .update(canonicalJson({ setup: setupCommand ?? null, checks: checks ?? [] } as unknown as Record<string, unknown>))
    .digest('hex');
}

/** Same tree on the same base, same command after the same setup: the same result. */
export function checkReuseKey(input: { baseCommit: string; treeId: string; name: string; command: string; setupCommand: string | null }): string {
  return createHash('sha256').update(canonicalJson(input as unknown as Record<string, unknown>)).digest('hex');
}

export interface CommandResult {
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  log: string;
  logTruncated: boolean;
}

/**
 * A command as cmd.exe runs it typed at a prompt, written for a batch file.
 * A batch file drops a lone % and reads %0-%9 as its arguments, so every %
 * is doubled except around the name of a variable `env` defines, which the
 * batch file expands just as the prompt would.
 */
export function batchLine(command: string, env: Record<string, string>): string {
  const defined = new Set(Object.keys(env).map((name) => name.toUpperCase()));
  return command.replace(/%([^%\r\n]*)%|%/g, (match, name: string | undefined) =>
    name && defined.has(name.split(':')[0]!.toUpperCase()) ? match : match.replace(/%/g, '%%')
  );
}

/**
 * Runs one shell command in `cwd` with the system environment only, under
 * the launcher when there is one so the whole tree ends with this backend,
 * and kills the tree at the deadline or when `signal` aborts. The command is
 * written to a script file first, so no quoting reaches the shell.
 */
export async function runCheckCommand(input: {
  command: string;
  cwd: string;
  timeoutMs: number;
  signal?: AbortSignal;
  onLaunch?: (identity: { pid: number; tag: string } | null) => Promise<void>;
}): Promise<CommandResult> {
  const windows = process.platform === 'win32';
  const env = childEnv('tool');
  const script = path.join(os.tmpdir(), `loxo-check-${randomBytes(8).toString('hex')}.${windows ? 'cmd' : 'sh'}`);
  fs.writeFileSync(script, windows ? `@echo off\r\n${batchLine(input.command, env)}\r\n` : `${input.command}\n`);
  const shell = windows
    ? { command: process.env.ComSpec ?? 'cmd.exe', args: ['/d', '/c', script] }
    : { command: '/bin/sh', args: [script] };
  const launcher = await resolveLauncher();
  const tag = launcher ? newLaunchTag() : null;
  const launch = launcher ? underLauncher(launcher, shell, tag!) : shell;
  const started = Date.now();
  const chunks: Buffer[] = [];
  let kept = 0;
  let truncated = false;
  const keep = (chunk: Buffer) => {
    chunks.push(chunk);
    kept += chunk.length;
    while (kept > MAX_CHECK_LOG_BYTES && chunks.length > 1) {
      kept -= chunks.shift()!.length;
      truncated = true;
    }
  };
  try {
    const child = spawn(launch.command, launch.args, {
      cwd: input.cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: !windows,
      windowsHide: true,
    });
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);
    await input.onLaunch?.(launcher && child.pid ? { pid: child.pid, tag: tag! } : null);
    let timedOut = false;
    const stop = () => void killProcessTree(child);
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, input.timeoutMs);
    input.signal?.addEventListener('abort', stop, { once: true });
    const exitCode = await new Promise<number | null>((resolve) => {
      child.once('error', () => resolve(null));
      child.once('close', (code) => resolve(code));
    });
    clearTimeout(timer);
    input.signal?.removeEventListener('abort', stop);
    if (input.signal?.aborted) throw new Error('The check was stopped');
    let output = Buffer.concat(chunks);
    if (output.length > MAX_CHECK_LOG_BYTES) {
      output = output.subarray(output.length - MAX_CHECK_LOG_BYTES);
      truncated = true;
    }
    // Postgres text cannot hold NUL.
    const log = output.toString('utf8').replace(/\u0000/g, '');
    return { exitCode: timedOut ? null : exitCode, timedOut, durationMs: Date.now() - started, log, logTruncated: truncated };
  } finally {
    fs.rmSync(script, { force: true });
  }
}

/** What run_checks found for one check, written as a check_runs row when its run settles. */
export interface CheckObservation {
  name: string;
  command: string;
  reuseKey: string;
  status: CheckRunStatus;
  exitCode: number | null;
  durationMs: number;
  log: string;
  logTruncated: boolean;
  reusedFrom: string | null;
}

/** The candidate record_candidate found: the integration head and its tree. */
export interface CandidateObservation {
  commit: string;
  treeId: string;
}

/**
 * Takes the integration head as the candidate. The integration worktree only
 * ever holds the platform's own merges, so it must be clean and at the head
 * last recorded; anything else is a change made outside the workshop.
 */
export const recordCandidate: PlatformOpHandler = async (op) => {
  const workspace = op.workspaceId ? await getWorkspace(op.workspaceId) : null;
  if (!workspace) throw new Error('record_candidate has no integration worktree');
  const state = await localGitDriver.headState(workspace.worktreePath);
  if (!state.clean) throw new Error('The integration worktree has uncommitted changes');
  if (workspace.headCommit && state.head !== workspace.headCommit) {
    throw new Error(`The integration worktree is at ${state.head}, not ${workspace.headCommit} as last merged`);
  }
  const candidate: CandidateObservation = { commit: state.head, treeId: state.tree };
  return { candidate };
};

/**
 * Runs the frozen setup and checks against a candidate in the task's check
 * worktree, detached at it. A check whose result is already known for the
 * same tree, base, command and setup is not run again; when every one is
 * known, neither is the setup. A failed setup fails every check after it
 * unrun. Redone after a crash, everything runs again.
 */
export const runChecks: PlatformOpHandler = async (op, ctx) => {
  const workspace = op.workspaceId ? await getWorkspace(op.workspaceId) : null;
  if (!workspace) throw new Error('run_checks has no check worktree');
  const [candidate] = await db.select().from(candidates).where(eq(candidates.id, String(op.args.candidateId)));
  if (!candidate) throw new Error('The candidate to check does not exist');
  const [task] = await db.select().from(tasks).where(eq(tasks.id, op.taskId));
  const snapshot = task ? snapshotOf(task) : null;
  const setupCommand = snapshot?.setupCommand ?? null;
  const baseCommit = snapshot?.baseCommit ?? '';
  const configured = snapshot?.checks ?? [];
  const keyOf = (name: string, command: string) =>
    checkReuseKey({ baseCommit, treeId: candidate.treeId, name, command, setupCommand });

  const known = new Map<string, CheckObservation>();
  for (const check of configured) {
    const reuseKey = keyOf(check.name, check.command);
    const [earlier] = await db
      .select()
      .from(checkRuns)
      .where(and(eq(checkRuns.taskId, op.taskId), eq(checkRuns.reuseKey, reuseKey)))
      .limit(1);
    if (earlier) {
      known.set(check.name, { ...pick(earlier), reuseKey, reusedFrom: earlier.reusedFrom ?? earlier.id });
    }
  }
  const results: CheckObservation[] = [];
  const toRun = configured.filter((c) => !known.has(c.name));
  if (toRun.length > 0) await prepareCheckWorktree(workspace, candidate.commit);
  let setupFailed = false;
  if (toRun.length > 0 && setupCommand) {
    const setup = await run(ctx, setupCommand, workspace.worktreePath, config.workshopSetupTimeoutMs);
    const status = outcome(setup);
    results.push({ name: SETUP_CHECK_NAME, command: setupCommand, reuseKey: keyOf(SETUP_CHECK_NAME, setupCommand), status, ...setup, reusedFrom: null });
    setupFailed = status !== 'passed';
  }
  crashPoint('checks.after_setup');
  for (const check of configured) {
    const reused = known.get(check.name);
    if (reused) {
      results.push(reused);
      continue;
    }
    const reuseKey = keyOf(check.name, check.command);
    if (setupFailed) {
      results.push({ name: check.name, command: check.command, reuseKey, status: 'failed', exitCode: null, durationMs: 0, log: 'Not run: the setup command failed.', logTruncated: false, reusedFrom: null });
      continue;
    }
    const ran = await run(ctx, check.command, workspace.worktreePath, check.timeoutSeconds * 1000);
    results.push({ name: check.name, command: check.command, reuseKey, status: outcome(ran), ...ran, reusedFrom: null });
  }
  const head = toRun.length > 0 ? candidate.commit : workspace.headCommit;
  return { checks: results, worktree: { id: workspace.id, status: 'ready', headCommit: head, lastError: null } };
};

function pick(row: typeof checkRuns.$inferSelect): Omit<CheckObservation, 'reuseKey' | 'reusedFrom'> {
  return {
    name: row.name,
    command: row.command,
    status: row.status,
    exitCode: row.exitCode,
    durationMs: row.durationMs,
    log: row.log,
    logTruncated: row.logTruncated,
  };
}

function outcome(result: CommandResult): CheckRunStatus {
  if (result.timedOut) return 'timed_out';
  return result.exitCode === 0 ? 'passed' : 'failed';
}

async function run(ctx: PlatformOpContext, command: string, cwd: string, timeoutMs: number): Promise<CommandResult> {
  ctx.lease.assertHeld();
  const signal = AbortSignal.any([ctx.signal, ctx.lease.signal]);
  return runCheckCommand({
    command,
    cwd,
    timeoutMs,
    signal,
    // Recovery ends what is left of the check if this backend dies mid-way.
    onLaunch: async (identity) => {
      if (!identity) return;
      await recordSessionStart(
        { runId: ctx.run.id, epoch: ctx.lease.epoch, instance: ctx.run.ownerInstance ?? '' },
        { sessionRef: null, launcher: { ...identity, host: os.hostname() } }
      );
    },
  });
}

/** The check worktree, created detached at the candidate the first time, moved onto each later candidate. */
async function prepareCheckWorktree(workspace: Workspace, commit: string): Promise<void> {
  if (!fs.existsSync(path.join(workspace.worktreePath, '.git'))) {
    const repository = await findRepository(workspace.userId, workspace.repositoryId);
    if (!repository) throw new Error('The task repository was removed');
    const prepared = await localGitDriver.prepareWorkspace({
      repositoryRoot: repository.rootPath,
      worktreesRoot: path.dirname(workspace.worktreePath),
      leaf: path.basename(workspace.worktreePath),
      branchName: null,
      baseRef: workspace.baseRef,
      baseCommit: commit,
    });
    if (prepared.state === 'error' || prepared.state === 'missing') {
      throw new Error(prepared.error ?? 'Could not prepare the check worktree');
    }
  }
  await localGitDriver.checkoutDetached(workspace.worktreePath, commit);
}

/** Writes the candidate record_candidate found, once per operation. */
export async function writeCandidate(tx: Tx, op: PlatformOp, observed: CandidateObservation): Promise<void> {
  const [task] = await tx.select().from(tasks).where(eq(tasks.id, op.taskId));
  if (!task) return;
  const snapshot = snapshotOf(task);
  const noChecks = (snapshot?.checks ?? []).length === 0;
  await tx
    .insert(candidates)
    .values({
      taskId: op.taskId,
      opId: op.id,
      version: sql`(SELECT COALESCE(MAX(${candidates.version}), 0) + 1 FROM ${candidates} WHERE ${candidates.taskId} = ${op.taskId})`,
      cycle: Number(op.args.cycle ?? task.cycle),
      round: Number(op.args.round ?? task.round),
      commit: observed.commit,
      treeId: observed.treeId,
      checksDigest: checksDigest(snapshot?.setupCommand, snapshot?.checks),
      planHash: task.planHash,
      // Nothing to run: the candidate stands as it is.
      status: noChecks ? 'passed' : 'checking',
    })
    .onConflictDoNothing();
}

/**
 * Writes what run_checks found: one row per check (and the setup, when it
 * ran), a finding for each that failed, and the candidate's outcome. Check
 * findings are accepted from the start: only a passing run closes them, and
 * a candidate whose checks all pass closes every earlier one.
 */
export async function writeChecks(tx: Tx, op: PlatformOp, observed: CheckObservation[]): Promise<void> {
  const candidateId = String(op.args.candidateId);
  const [candidate] = await tx.select().from(candidates).where(eq(candidates.id, candidateId)).for('update');
  if (!candidate || candidate.status !== 'checking') return;
  let failed = 0;
  for (const check of observed) {
    const [row] = await tx
      .insert(checkRuns)
      .values({ taskId: op.taskId, candidateId, opId: op.id, ...check })
      .onConflictDoNothing()
      .returning();
    if (!row || check.status === 'passed') continue;
    failed += 1;
    await tx.insert(findings).values({
      taskId: op.taskId,
      cycle: candidate.cycle,
      candidateId,
      source: 'check',
      checkRunId: row.id,
      severity: 'blocker',
      title: `Check ${check.name} ${check.status === 'timed_out' ? 'timed out' : 'failed'}`,
      body: check.log.slice(-4_000),
      status: 'accepted',
    });
  }
  await tx
    .update(candidates)
    .set({ status: failed > 0 ? 'failed' : 'passed', updatedAt: new Date() })
    .where(eq(candidates.id, candidateId));
  if (failed === 0) {
    await tx
      .update(findings)
      .set({ status: 'fixed', updatedAt: new Date() })
      .where(and(eq(findings.taskId, op.taskId), eq(findings.source, 'check'), eq(findings.status, 'accepted')));
  }
}
