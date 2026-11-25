import fs from 'node:fs';
import path from 'node:path';
import { and, asc, eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { db, pool } from '../src/db/client';
import { candidates, checkRuns, findings, platformOps, runs, tasks, workspaces, type RepositoryCheck, type Workspace } from '../src/db/schema';
import { createApp } from '../src/http/app';
import { workspaceBranchName } from '../src/modules/code-workspaces/branch-name';
import { armCrashPointForTests } from '../src/modules/ownership/crash-points';
import { drainRunsForTests, startQueuedRuns } from '../src/modules/runs/wake';
import { batchLine, checksDigest, MAX_CHECK_LOG_BYTES, runCheckCommand } from '../src/modules/workshop/checks';
import { requestPlatformOp, setPlatformRetryBackoffForTests } from '../src/modules/workshop/platform-ops';
import { git, initFixtureRepo, makeSandbox, removeSandbox } from './fixtures/git-repo';

/**
 * Candidates and checks against a real repository: the integration head
 * recorded as a candidate, then the frozen setup and checks run in a
 * worktree detached at it, with failures as findings, a deadline per check,
 * the end of long output kept, and results reused for the same tree.
 */
const app = createApp();
const T = 120_000;
let token = '';
let userId = '';
let repositoryId = '';
let repoDir = '';
let sandbox = '';
let base = '';
let counter = 0;

const auth = () => ({ Authorization: `Bearer ${token}` });
const node = (code: string) => `node -e "${code}"`;

/** A task whose snapshot carries `checks`, with its integration worktree prepared on the task branch. */
async function setUp(checks: RepositoryCheck[], setupCommand: string | null = null) {
  const created = await request(app).post('/api/tasks').set(auth()).send({ title: `Checks ${++counter}`, playbook: 'build', repositoryId });
  const taskId = created.body.task.id as string;
  await db
    .update(tasks)
    .set({ snapshot: { baseCommit: base, roster: [], leadAgentId: '', signers: [], setupCommand, checks }, planHash: 'plan-hash' })
    .where(eq(tasks.id, taskId));
  const [task] = await db.select().from(tasks).where(eq(tasks.id, taskId));
  const branch = workspaceBranchName(task!.number, null);
  const [row] = await db
    .insert(workspaces)
    .values({
      userId,
      taskId,
      repositoryId,
      kind: 'integration',
      worktreePath: path.join(sandbox, 'worktrees', `${task!.number}`, 'integration'),
      branchName: branch,
      currentBranch: branch,
      baseRef: 'main',
      baseCommit: base,
      status: 'preparing',
    })
    .returning();
  await settled(taskId, row!.id, 'prepare_worktree', `prepare:${row!.id}`);
  const [integration] = await db.select().from(workspaces).where(eq(workspaces.id, row!.id));
  return { taskId, integration: integration! };
}

async function settled(taskId: string, workspaceId: string, kind: string, opKey: string, args: Record<string, unknown> = {}) {
  const { op, run } = await db.transaction((tx) => requestPlatformOp(tx, { userId, taskId, opKey, kind, args, workspaceId }));
  await startQueuedRuns([run!]);
  await drainRunsForTests();
  return (await db.select().from(platformOps).where(eq(platformOps.id, op.id)))[0]!;
}

/** A check worktree row for the task, prepared by run_checks itself. */
async function checkWorktree(taskId: string, integration: Workspace): Promise<Workspace> {
  const [row] = await db
    .insert(workspaces)
    .values({
      userId,
      taskId,
      repositoryId,
      kind: 'check',
      worktreePath: path.join(path.dirname(integration.worktreePath), 'check'),
      branchName: null,
      currentBranch: null,
      baseRef: 'main',
      baseCommit: base,
      status: 'preparing',
    })
    .returning();
  return row!;
}

async function candidateOf(taskId: string, integration: Workspace) {
  const op = await settled(taskId, integration.id, 'record_candidate', `record:${++counter}`, { cycle: 0, round: 0 });
  expect(op.status).toBe('done');
  return (await db.select().from(candidates).where(eq(candidates.opId, op.id)))[0]!;
}

/** One transaction writes them all, so by name. */
const runsOf = async (candidateId: string) =>
  db.select().from(checkRuns).where(eq(checkRuns.candidateId, candidateId)).orderBy(asc(checkRuns.name));

beforeAll(async () => {
  await pool.query('TRUNCATE TABLE users CASCADE');
  setPlatformRetryBackoffForTests(0);
  const reg = await request(app).post('/auth/register').send({
    email: 'workshop-checks@example.com',
    username: 'workshopchecks',
    password: 'a-strong-password',
  });
  token = reg.body.token;
  userId = reg.body.user.id;
  sandbox = makeSandbox('workshop-checks');
  repoDir = await initFixtureRepo(path.join(sandbox, 'repo'), { 'README.md': '# checks\n', '.gitignore': 'deps/\n' });
  base = await git(repoDir, 'rev-parse', 'HEAD');
  const repo = await request(app).post('/api/repositories').set(auth()).send({ rootPath: repoDir });
  repositoryId = repo.body.repository.id;
});

afterEach(async () => {
  await drainRunsForTests();
});

afterAll(() => {
  setPlatformRetryBackoffForTests(null);
  removeSandbox(sandbox);
});

describe('candidates', () => {
  it('records the clean integration head as the next candidate, passing at once when there are no checks', { timeout: T }, async () => {
    const { taskId, integration } = await setUp([]);
    const c = await candidateOf(taskId, integration);
    expect(c).toMatchObject({
      version: 1,
      cycle: 0,
      round: 0,
      commit: base,
      treeId: await git(integration.worktreePath, 'rev-parse', 'HEAD^{tree}'),
      checksDigest: checksDigest(null, []),
      planHash: 'plan-hash',
      status: 'passed',
    });
    expect((await candidateOf(taskId, integration)).version).toBe(2);
  });

  it('refuses an integration worktree changed outside the workshop', { timeout: T }, async () => {
    const { taskId, integration } = await setUp([]);
    fs.writeFileSync(path.join(integration.worktreePath, 'README.md'), 'edited by hand\n');
    const op = await settled(taskId, integration.id, 'record_candidate', `record:${++counter}`, { cycle: 0, round: 0 });
    expect(op).toMatchObject({ status: 'failed' });
    expect(op.error).toContain('uncommitted changes');
    expect(await db.select().from(candidates).where(eq(candidates.taskId, taskId))).toEqual([]);
  });
});

describe('check commands', () => {
  it('keeps percent signs as a prompt would when written to a batch file', () => {
    expect(batchLine('git log -1 --format=%H', {})).toBe('git log -1 --format=%%H');
    expect(batchLine('echo 100% done %%', {})).toBe('echo 100%% done %%%%');
    expect(batchLine('echo %Home% %HOMEX% %home:~0,3% %1', { HOME: 'x' })).toBe('echo %Home% %%HOMEX%% %home:~0,3% %%1');
  });

  it('runs a command with percent signs as typed', { timeout: T }, async () => {
    const ran = await runCheckCommand({ command: node("console.log('%H|100%|%LOXO_UNSET_VARIABLE%')"), cwd: sandbox, timeoutMs: 30_000 });
    expect(ran.exitCode).toBe(0);
    expect(ran.log.trim()).toBe('%H|100%|%LOXO_UNSET_VARIABLE%');
  });
});

describe('checks', () => {
  it('runs the setup and each check in a worktree at the candidate, and makes each failure a finding', { timeout: T }, async () => {
    const checks: RepositoryCheck[] = [
      { name: 'passes', command: node("require('fs').statSync('deps/ready.txt')"), timeoutSeconds: 60 },
      { name: 'fails', command: node("console.log('boom from the test'); process.exit(3)"), timeoutSeconds: 60 },
      { name: 'hangs', command: node('setTimeout(() => {}, 60000)'), timeoutSeconds: 2 },
    ];
    const setup = node("require('fs').mkdirSync('deps', {recursive: true}); require('fs').writeFileSync('deps/ready.txt', 'x')");
    const { taskId, integration } = await setUp(checks, setup);
    const c = await candidateOf(taskId, integration);
    expect(c.status).toBe('checking');
    const worktree = await checkWorktree(taskId, integration);
    const op = await settled(taskId, worktree.id, 'run_checks', `checks:${c.id}`, { candidateId: c.id });
    expect(op.status).toBe('done');

    const rows = await runsOf(c.id);
    expect(rows.map((r) => [r.name, r.status, r.exitCode])).toEqual([
      ['fails', 'failed', 3],
      ['hangs', 'timed_out', null],
      ['passes', 'passed', 0],
      ['setup', 'passed', 0],
    ]);
    expect(rows[0]!.log).toContain('boom from the test');
    expect(rows[1]!.durationMs).toBeLessThan(30_000);
    expect((await db.select().from(candidates).where(eq(candidates.id, c.id)))[0]!.status).toBe('failed');
    const raised = await db.select().from(findings).where(eq(findings.candidateId, c.id)).orderBy(asc(findings.title));
    expect(raised.map((f) => [f.title, f.source, f.severity, f.status, f.packageKey])).toEqual([
      ['Check fails failed', 'check', 'blocker', 'accepted', null],
      ['Check hangs timed out', 'check', 'blocker', 'accepted', null],
    ]);
    // The check worktree sits detached at the candidate; the setup's ignored output is still there.
    expect(await git(worktree.worktreePath, 'rev-parse', 'HEAD')).toBe(c.commit);
    expect(await git(worktree.worktreePath, 'symbolic-ref', '-q', 'HEAD').catch(() => 'detached')).toBe('detached');
    expect(fs.existsSync(path.join(worktree.worktreePath, 'deps', 'ready.txt'))).toBe(true);
  });

  it('runs the setup again and each check once when the platform dies between them', { timeout: T }, async () => {
    const quoted = (file: string) => JSON.stringify(file).replace(/"/g, "'");
    const setupMarker = path.join(sandbox, `setup-${++counter}.txt`);
    const checkMarker = path.join(sandbox, `check-${counter}.txt`);
    const checks: RepositoryCheck[] = [
      { name: 'counts', command: node(`require('fs').appendFileSync(${quoted(checkMarker)}, 'x')`), timeoutSeconds: 60 },
    ];
    const { taskId, integration } = await setUp(checks, node(`require('fs').appendFileSync(${quoted(setupMarker)}, 'x')`));
    const c = await candidateOf(taskId, integration);
    const worktree = await checkWorktree(taskId, integration);
    let crashed = 0;
    const disarm = armCrashPointForTests('checks.after_setup', () => {
      crashed += 1;
      disarm();
      throw new Error('crash point checks.after_setup');
    });
    let op: Awaited<ReturnType<typeof settled>>;
    try {
      op = await settled(taskId, worktree.id, 'run_checks', `checks:${c.id}`, { candidateId: c.id });
    } finally {
      disarm();
    }
    expect(crashed).toBe(1);
    expect(op.status).toBe('done');
    const attempts = await db.select().from(runs).where(eq(runs.opId, op.id)).orderBy(asc(runs.attempt));
    expect(attempts.map((r) => r.status)).toEqual(['failed', 'succeeded']);
    // Nothing the dead attempt ran was kept: the setup ran twice, the check once, and each is on record once.
    expect(fs.readFileSync(setupMarker, 'utf8')).toBe('xx');
    expect(fs.readFileSync(checkMarker, 'utf8')).toBe('x');
    expect((await runsOf(c.id)).map((r) => [r.name, r.status])).toEqual([
      ['counts', 'passed'],
      ['setup', 'passed'],
    ]);
    expect((await db.select().from(candidates).where(eq(candidates.id, c.id)))[0]!.status).toBe('passed');
  });

  it('reuses results for the same tree without running anything, and a passing candidate closes earlier check findings', { timeout: T }, async () => {
    const marker = path.join(sandbox, `ran-${counter}.txt`);
    const checks: RepositoryCheck[] = [
      { name: 'counts', command: node(`require('fs').appendFileSync(${JSON.stringify(marker).replace(/"/g, "'")}, 'x')`), timeoutSeconds: 60 },
    ];
    const { taskId, integration } = await setUp(checks, null);
    const first = await candidateOf(taskId, integration);
    const worktree = await checkWorktree(taskId, integration);
    await settled(taskId, worktree.id, 'run_checks', `checks:${first.id}`, { candidateId: first.id });
    expect(fs.readFileSync(marker, 'utf8')).toBe('x');

    const second = await candidateOf(taskId, integration);
    await settled(taskId, worktree.id, 'run_checks', `checks:${second.id}`, { candidateId: second.id });
    expect(fs.readFileSync(marker, 'utf8')).toBe('x');
    const [reused] = await runsOf(second.id);
    const [original] = await runsOf(first.id);
    expect(reused).toMatchObject({ name: 'counts', status: 'passed', reusedFrom: original!.id, reuseKey: original!.reuseKey });

    // A failure on record, then a candidate whose checks all pass: the failure is fixed.
    await db.insert(findings).values({ taskId, cycle: 0, source: 'check', severity: 'blocker', title: 'earlier', status: 'accepted' });
    await db.update(candidates).set({ status: 'checking' }).where(eq(candidates.id, second.id));
    await db.delete(checkRuns).where(eq(checkRuns.candidateId, second.id));
    await settled(taskId, worktree.id, 'run_checks', `checks:${second.id}:again`, { candidateId: second.id });
    const [earlier] = await db.select().from(findings).where(and(eq(findings.taskId, taskId), eq(findings.title, 'earlier')));
    expect(earlier!.status).toBe('fixed');
  });

  it('keeps the end of long output, and fails every check unrun when the setup fails', { timeout: T }, async () => {
    const loud = node("process.stdout.write('a'.repeat(200000) + 'THE END'); process.exit(1)");
    const { taskId, integration } = await setUp([{ name: 'loud', command: loud, timeoutSeconds: 60 }]);
    const c = await candidateOf(taskId, integration);
    const worktree = await checkWorktree(taskId, integration);
    await settled(taskId, worktree.id, 'run_checks', `checks:${c.id}`, { candidateId: c.id });
    const [row] = await runsOf(c.id);
    expect(row).toMatchObject({ status: 'failed', exitCode: 1, logTruncated: true });
    expect(Buffer.byteLength(row!.log)).toBeLessThanOrEqual(MAX_CHECK_LOG_BYTES);
    expect(row!.log.endsWith('THE END')).toBe(true);

    const broken = await setUp([{ name: 'never', command: node('process.exit(0)'), timeoutSeconds: 60 }], node('process.exit(9)'));
    const bc = await candidateOf(broken.taskId, broken.integration);
    const bw = await checkWorktree(broken.taskId, broken.integration);
    await settled(broken.taskId, bw.id, 'run_checks', `checks:${bc.id}`, { candidateId: bc.id });
    expect((await runsOf(bc.id)).map((r) => [r.name, r.status, r.exitCode, r.log])).toEqual([
      ['never', 'failed', null, 'Not run: the setup command failed.'],
      ['setup', 'failed', 9, ''],
    ]);
  });
});
