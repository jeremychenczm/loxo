import fs from 'node:fs';
import path from 'node:path';
import { and, asc, eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { db, pool } from '../src/db/client';
import { agents, candidates, dispatches, humanRequests, phaseTransitions, runs, signoffs, tasks, workPackages, type Agent } from '../src/db/schema';
import { createApp } from '../src/http/app';
import { submitResult } from '../src/modules/control-plane/tools';
import { setTaskHostFactoryForTests } from '../src/modules/runs/task-run';
import { drainRunsForTests } from '../src/modules/runs/wake';
import { setPlatformRetryBackoffForTests } from '../src/modules/workshop/platform-ops';
import { checkInvariants, type InvariantId } from '../scripts/chaos/invariants';
import { git, initFixtureRepo, makeSandbox, removeSandbox } from './fixtures/git-repo';
import { scriptedHost } from './support/scripted-host';

/**
 * A solo workshop on a real repository goes through the same engine: its one
 * member builds the brief as one package, the platform checks the result,
 * fixes a failing check with the member, and merges what a person approves.
 * There is no exploring, planning, review or sign-off.
 */
const app = createApp();
const T = 180_000;
let token = '';
let sandbox = '';
let counter = 0;
const builds: { phase: string; key: string; prompt: string }[] = [];

const auth = () => ({ Authorization: `Bearer ${token}` });
const node = (code: string) => `node -e "${code}"`;
const RUN_INVARIANTS: InvariantId[] = ['INV-1', 'INV-2', 'INV-3', 'INV-4', 'INV-5', 'INV-6', 'INV-7', 'INV-8', 'INV-9', 'INV-10'];

async function solo(checks: { name: string; command: string; timeoutSeconds: number }[] = []) {
  counter += 1;
  const repoDir = await initFixtureRepo(path.join(sandbox, `repo-${counter}`), { 'README.md': '# solo\n' });
  const repo = await request(app).post('/api/repositories').set(auth()).send({ rootPath: repoDir, checks });
  const agent = await request(app).post('/api/agents').set(auth()).send({ name: `Solo ${counter}`, runtime: 'claude-code' });
  const task = await request(app)
    .post('/api/tasks')
    .set(auth())
    .send({
      title: `Solo ${counter}`,
      brief: 'Write the greeting.',
      playbook: 'solo',
      repositoryId: repo.body.repository.id,
      leadAgentId: agent.body.agent.id,
      memberAgentIds: [agent.body.agent.id],
    });
  const started = await request(app).post(`/api/tasks/${task.body.task.id}/start`).set(auth());
  expect(started.status).toBe(202);
  await drainRunsForTests();
  return { taskId: task.body.task.id as string, repoDir };
}

const approvalOf = async (taskId: string) =>
  (await db.select().from(humanRequests).where(and(eq(humanRequests.taskId, taskId), eq(humanRequests.kind, 'approval'), eq(humanRequests.status, 'open'))))[0];

beforeAll(async () => {
  await pool.query('TRUNCATE TABLE users CASCADE');
  setPlatformRetryBackoffForTests(0);
  setTaskHostFactoryForTests((req) =>
    scriptedHost(async (turn) => {
      const [run] = await db.select().from(runs).where(and(eq(runs.status, 'running'), eq(runs.agentId, req.agent.id)));
      const [dispatch] = await db.select().from(dispatches).where(eq(dispatches.id, run!.dispatchId!));
      const [agent] = await db.select().from(agents).where(eq(agents.id, req.agent.id));
      const [task] = await db.select().from(tasks).where(eq(tasks.id, run!.taskId!));
      const ctx = { run: run!, epoch: run!.ownerEpoch, agent: agent as Agent, task: task!, phase: dispatch!.phase };
      builds.push({ phase: dispatch!.phase, key: dispatch!.packageKey, prompt: turn.prompt });
      fs.appendFileSync(path.join(turn.workspace, 'greeting.txt'), dispatch!.phase === 'fix' ? 'fixed\n' : 'hello\n');
      await submitResult(ctx, 'Wrote the greeting.');
      return { text: 'Done.' };
    })(req)
  );
  const reg = await request(app).post('/auth/register').send({
    email: 'workshop-solo@example.com',
    username: 'workshopsolo',
    password: 'a-strong-password',
  });
  token = reg.body.token;
  sandbox = makeSandbox('workshop-solo');
});

afterEach(async () => {
  await drainRunsForTests();
  builds.length = 0;
});

afterAll(() => {
  setTaskHostFactoryForTests(null);
  setPlatformRetryBackoffForTests(null);
  removeSandbox(sandbox);
});

describe('a solo workshop', () => {
  it('builds the brief as one package, has it checked, and merges it once a person approves', { timeout: T }, async () => {
    const { taskId, repoDir } = await solo([{ name: 'greets', command: node("require('fs').statSync('greeting.txt')"), timeoutSeconds: 60 }]);
    const asked = await approvalOf(taskId);
    const [c] = await db.select().from(candidates).where(eq(candidates.taskId, taskId));
    expect(asked!.payload).toMatchObject({ candidateId: c!.id, status: 'passed' });
    const [pkg] = await db.select().from(workPackages).where(eq(workPackages.taskId, taskId));
    expect(pkg).toMatchObject({ status: 'integrated', cycle: 0 });
    expect(builds.map((b) => b.phase)).toEqual(['build']);
    expect(builds[0]!.prompt).toContain('a solo workshop; one package for the whole task');

    await request(app).post(`/api/human-requests/${asked!.id}/answer`).set(auth()).send({ choice: 'approve' });
    await drainRunsForTests();
    const transitions = await db.select().from(phaseTransitions).where(eq(phaseTransitions.taskId, taskId)).orderBy(asc(phaseTransitions.createdAt));
    expect(transitions.map((t) => t.toPhase)).toEqual(['brief', 'build', 'check', 'approval', 'merge', 'done']);
    expect(await git(repoDir, 'rev-parse', 'main^2')).toBe(c!.commit);
    expect(await git(repoDir, 'show', 'main:greeting.txt')).toBe('hello');
    // A solo workshop has no one to sign.
    expect(await db.select().from(signoffs).where(eq(signoffs.taskId, taskId))).toEqual([]);
    const violations = (await checkInvariants({ db: pool, cycleMs: 1_000, maxAttempts: 3, skip: RUN_INVARIANTS })).filter((v) => v.subject === taskId);
    expect(violations).toEqual([]);
  });

  it('fixes a failing check with its one member before asking for approval', { timeout: T }, async () => {
    const { taskId } = await solo([
      { name: 'fixed', command: node("if (!require('fs').readFileSync('greeting.txt', 'utf8').includes('fixed')) process.exit(1)"), timeoutSeconds: 60 },
    ]);
    const transitions = await db.select().from(phaseTransitions).where(eq(phaseTransitions.taskId, taskId)).orderBy(asc(phaseTransitions.createdAt));
    expect(transitions.map((t) => `${t.toPhase}:${t.cycle}`)).toEqual(['brief:0', 'build:0', 'check:0', 'fix:1', 'check:1', 'approval:1']);
    expect(builds.map((b) => `${b.phase}:${b.key}`)).toEqual(['build:main', 'fix:fix1']);
    const versions = await db.select().from(candidates).where(eq(candidates.taskId, taskId)).orderBy(asc(candidates.version));
    expect(versions.map((v) => v.status)).toEqual(['failed', 'passed']);
    expect((await approvalOf(taskId))!.payload).toMatchObject({ candidateId: versions[1]!.id });
  });
});
