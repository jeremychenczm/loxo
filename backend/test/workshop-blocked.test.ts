import fs from 'node:fs';
import path from 'node:path';
import { and, asc, eq } from 'drizzle-orm';
import { RunnerError } from '@swarmdev/shared';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { db, pool } from '../src/db/client';
import {
  agents,
  dispatches,
  humanRequests,
  phaseTransitions,
  platformOps,
  runs,
  tasks,
  workPackages,
  workspaces,
  type Agent,
  type HumanRequest,
} from '../src/db/schema';
import { config } from '../src/config';
import { createApp } from '../src/http/app';
import { submitDispatchReport, submitResult } from '../src/modules/control-plane/tools';
import { setTaskHostFactoryForTests } from '../src/modules/runs/task-run';
import { drainRunsForTests } from '../src/modules/runs/wake';
import { agentPhase } from '../src/modules/workshop/phases';
import { BUILT_IN_PLATFORM_OPS } from '../src/modules/workshop/platform-op-kinds';
import { setPlatformOpHandlerForTests, setPlatformRetryBackoffForTests } from '../src/modules/workshop/platform-ops';
import { checkInvariants, type InvariantId } from '../scripts/chaos/invariants';
import { git, initFixtureRepo, makeSandbox, removeSandbox } from './fixtures/git-repo';
import { scriptedHost } from './support/scripted-host';
import { setWorkshopPhaseLimitForTests } from '../src/modules/workshop/advance';

/**
 * Packages that cannot go on, on a real repository: a package its owner
 * reports blocked is reassigned and its new owner continues from the work
 * set aside on the old branch; a package whose build fails is skipped, and
 * the package depending on it goes ahead without it once a person says so;
 * a retry carries the person's note to the owner.
 */
const app = createApp();
const T = 120_000;
let token = '';
let repositoryId = '';
let sandbox = '';
let base = '';

type Behavior = 'block' | 'fail' | 'done';
/** How each member builds each package, round by round; the last entry repeats. */
let behaviors: Record<string, Behavior[]> = {};
let planPackages: { key: string; owner: string; dependsOn?: string[] }[] = [];
/** What each build saw, by package key and member name, in order. */
const seen: { key: string; member: string; prompt: string; content: string | null }[] = [];

const auth = () => ({ Authorization: `Bearer ${token}` });

async function newWorkshop(names: string[]): Promise<{ taskId: string; ids: string[]; number: number }> {
  const ids: string[] = [];
  for (const name of names) {
    const res = await request(app).post('/api/agents').set(auth()).send({ name, runtime: 'claude-code' });
    ids.push(res.body.agent.id);
  }
  const res = await request(app)
    .post('/api/tasks')
    .set(auth())
    .send({ title: `Blocked ${names[0]}`, playbook: 'build', repositoryId, leadAgentId: ids[0], memberAgentIds: ids });
  return { taskId: res.body.task.id, ids, number: res.body.task.number };
}

async function openRequests(taskId: string): Promise<HumanRequest[]> {
  return db
    .select()
    .from(humanRequests)
    .where(and(eq(humanRequests.taskId, taskId), eq(humanRequests.status, 'open')))
    .orderBy(asc(humanRequests.createdAt));
}

async function answer(requestId: string, choice: string, note?: string) {
  const res = await request(app)
    .post(`/api/human-requests/${requestId}/answer`)
    .set(auth())
    .send({ choice, ...(note ? { note } : {}) });
  expect(res.status).toBe(200);
  await drainRunsForTests();
}

// Held at Check by the phase limit, so only the integration history is checked here.
const OTHER_INVARIANTS: InvariantId[] = ['INV-1', 'INV-2', 'INV-3', 'INV-4', 'INV-5', 'INV-6', 'INV-7', 'INV-8', 'INV-9', 'INV-10', 'INV-11', 'INV-12', 'INV-13', 'INV-15'];
const integrationViolations = () => checkInvariants({ db: pool, cycleMs: 1_000, maxAttempts: 3, skip: OTHER_INVARIANTS });

beforeAll(async () => {
  setWorkshopPhaseLimitForTests('check');
  await pool.query('TRUNCATE TABLE users CASCADE');
  setPlatformRetryBackoffForTests(0);
  setTaskHostFactoryForTests((req) =>
    scriptedHost(async (turn) => {
      const [run] = await db.select().from(runs).where(and(eq(runs.status, 'running'), eq(runs.agentId, req.agent.id)));
      const [dispatch] = await db.select().from(dispatches).where(eq(dispatches.id, run!.dispatchId!));
      const [agent] = await db.select().from(agents).where(eq(agents.id, req.agent.id));
      const [task] = await db.select().from(tasks).where(eq(tasks.id, run!.taskId!));
      const ctx = { run: run!, epoch: run!.ownerEpoch, agent: agent as Agent, task: task!, phase: dispatch!.phase };
      const tool = agentPhase(dispatch!.phase)!.reportTool;
      if (tool === 'submit_result') {
        const key = dispatch!.packageKey;
        const file = path.join(turn.workspace, `${key}.txt`);
        seen.push({ key, member: agent!.name, prompt: turn.prompt, content: fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null });
        const rounds = behaviors[`${key}:${agent!.name}`] ?? ['done'];
        const mine = seen.filter((s) => s.key === key && s.member === agent!.name).length;
        const behavior = rounds[Math.min(mine, rounds.length) - 1]!;
        if (behavior === 'fail') {
          fs.appendFileSync(file, `half written by ${agent!.name}\n`);
          throw new RunnerError('The agent process crashed', 'api_failed');
        }
        if (behavior === 'block') {
          fs.appendFileSync(file, `started by ${agent!.name}\n`);
          await submitResult(ctx, 'The endpoint this needs does not exist yet.', 'blocked');
        } else {
          fs.appendFileSync(file, `finished by ${agent!.name}\n`);
          await submitResult(ctx, `Built ${key}.`);
        }
      } else if (tool === 'submit_plan') {
        await submitDispatchReport(ctx, tool, {
          summary: 'Packages for the blocked trial.',
          packages: planPackages.map((p) => ({
            key: p.key,
            title: `The ${p.key} package`,
            owner: p.owner,
            area: `${p.key}.txt`,
            dependsOn: p.dependsOn ?? [],
            acceptance: [`${p.key}.txt is finished`],
          })),
          integration: 'Each package owns its file.',
          verification: 'Read the files.',
        });
      } else if (tool === 'submit_plan_review') {
        await submitDispatchReport(ctx, tool, { verdict: 'approve' });
      } else {
        await submitDispatchReport(ctx, tool, { summary: 'Looked.' });
      }
      return { text: 'Done.' };
    })(req)
  );
  const reg = await request(app).post('/auth/register').send({
    email: 'workshop-blocked@example.com',
    username: 'workshopblocked',
    password: 'a-strong-password',
  });
  token = reg.body.token;
  sandbox = makeSandbox('workshop-blocked');
  const repoDir = await initFixtureRepo(path.join(sandbox, 'repo'), { 'README.md': '# blocked\n' });
  base = await git(repoDir, 'rev-parse', 'HEAD');
  const repo = await request(app).post('/api/repositories').set(auth()).send({ rootPath: repoDir });
  repositoryId = repo.body.repository.id;
});

afterEach(async () => {
  await drainRunsForTests();
  seen.length = 0;
});

afterAll(() => {
  setWorkshopPhaseLimitForTests(null);
  setTaskHostFactoryForTests(null);
  setPlatformRetryBackoffForTests(null);
  removeSandbox(sandbox);
});

describe('packages that cannot go on', () => {
  it('reassigns a package reported blocked; the new owner continues from the work set aside on the old branch', { timeout: T }, async () => {
    const names = ['Block Lead', 'Block Peer', 'Block Third'];
    planPackages = [{ key: 'api', owner: names[1]! }];
    behaviors = { [`api:${names[1]}`]: ['block'] };
    const { taskId, ids, number } = await newWorkshop(names);
    await request(app).post(`/api/tasks/${taskId}/start`).set(auth());
    await drainRunsForTests();

    const [blocked, ...others] = await openRequests(taskId);
    expect(others).toEqual([]);
    expect(blocked).toMatchObject({
      kind: 'package_blocked',
      payload: { packageKey: 'api', cause: 'blocked', reason: 'The endpoint this needs does not exist yet.', purpose: 'build', agentId: ids[1] },
      choices: ['retry', `reassign:${ids[0]}`, `reassign:${ids[2]}`, 'skip', 'stop'],
    });
    // Nothing was committed for a blocked build.
    expect((await db.select().from(workPackages).where(eq(workPackages.taskId, taskId)))[0]).toMatchObject({ status: 'branched', headCommit: null });

    await answer(blocked!.id, `reassign:${ids[2]}`, 'Add the endpoint yourself; it is small.');

    const [task] = await db.select().from(tasks).where(eq(tasks.id, taskId));
    expect(task!.phase).toBe('check');
    const [api] = await db.select().from(workPackages).where(eq(workPackages.taskId, taskId));
    const newBranch = `loxo/t${number}/p/api-r1`;
    expect(api).toMatchObject({ ownerAgentId: ids[2], attempt: 1, branch: newBranch, startCommit: base, status: 'integrated' });

    // The old owner's work was committed to their branch as work in progress, leaving their worktree clean.
    const [peerTree] = await db
      .select()
      .from(workspaces)
      .where(and(eq(workspaces.taskId, taskId), eq(workspaces.kind, 'member'), eq(workspaces.agentId, ids[1]!)));
    const oldBranch = `loxo/t${number}/p/api`;
    const wip = await git(peerTree!.worktreePath, 'rev-parse', oldBranch);
    expect(await git(peerTree!.worktreePath, 'log', '-1', '--format=%an | %s', oldBranch)).toBe(
      'Block Peer via Loxo | Work in progress on package api: The api package'
    );
    expect(await git(peerTree!.worktreePath, 'status', '--porcelain')).toBe('');

    // The new owner started on a new branch from that commit, saw the work, and was told why.
    const third = seen.find((s) => s.member === names[2])!;
    expect(third.content).toBe('started by Block Peer\n');
    expect(third.prompt).toContain('This package was reassigned to you from Block Peer. Your branch already holds their work; continue from it.');
    expect(third.prompt).toContain('It was reported blocked: The endpoint this needs does not exist yet.');
    expect(third.prompt).toContain("A person's note on it: Add the endpoint yourself; it is small.");
    expect(third.prompt).toContain(`Your worktree is on branch ${newBranch}.`);
    const [thirdTree] = await db
      .select()
      .from(workspaces)
      .where(and(eq(workspaces.taskId, taskId), eq(workspaces.kind, 'member'), eq(workspaces.agentId, ids[2]!)));
    expect(await git(thirdTree!.worktreePath, 'rev-parse', `${newBranch}^`)).toBe(wip);

    // Both members' work reached the integration branch.
    const [integration] = await db
      .select()
      .from(workspaces)
      .where(and(eq(workspaces.taskId, taskId), eq(workspaces.kind, 'integration')));
    expect(fs.readFileSync(path.join(integration!.worktreePath, 'api.txt'), 'utf8')).toBe('started by Block Peer\nfinished by Block Third\n');
    expect(await openRequests(taskId)).toEqual([]);
    expect((await integrationViolations()).filter((v) => v.subject === taskId)).toEqual([]);
  });

  it('skips a package whose build failed, asks about the package that depends on it, and retries another with a note', { timeout: T }, async () => {
    const names = ['Skip Lead', 'Skip Peer', 'Skip Third'];
    planPackages = [
      { key: 'api', owner: names[1]! },
      { key: 'ui', owner: names[0]!, dependsOn: ['api'] },
      { key: 'docs', owner: names[2]! },
    ];
    behaviors = { [`api:${names[1]}`]: ['fail'], [`docs:${names[2]}`]: ['block', 'done'] };
    const { taskId, ids, number } = await newWorkshop(names);
    await request(app).post(`/api/tasks/${taskId}/start`).set(auth());
    await drainRunsForTests();

    const open = await openRequests(taskId);
    const failed = open.find((r) => r.payload.packageKey === 'api')!;
    const docs = open.find((r) => r.payload.packageKey === 'docs')!;
    expect(open).toHaveLength(2);
    expect(failed.payload).toMatchObject({ cause: 'failed', purpose: 'build', agentId: ids[1] });
    expect(docs.payload).toMatchObject({ cause: 'blocked' });

    // A retry builds docs again with the person's note.
    await answer(docs.id, 'retry', 'Put the page under docs/guide.');
    const retried = seen.filter((s) => s.key === 'docs');
    expect(retried).toHaveLength(2);
    expect(retried[1]!.prompt).toContain("A person's note on it: Put the page under docs/guide.");
    expect(retried[1]!.prompt).not.toContain('reassigned');
    expect((await db.select().from(workPackages).where(and(eq(workPackages.taskId, taskId), eq(workPackages.key, 'docs'))))[0]!.status).toBe(
      'integrated'
    );

    // Skipping api sets the crashed build's work aside, then asks about ui, which was planned on top of it.
    await answer(failed.id, 'skip');
    const [api] = await db.select().from(workPackages).where(and(eq(workPackages.taskId, taskId), eq(workPackages.key, 'api')));
    expect(api!.status).toBe('skipped');
    const [peerTree] = await db
      .select()
      .from(workspaces)
      .where(and(eq(workspaces.taskId, taskId), eq(workspaces.kind, 'member'), eq(workspaces.agentId, ids[1]!)));
    expect(await git(peerTree!.worktreePath, 'show', `loxo/t${number}/p/api:api.txt`)).toBe('half written by Skip Peer');
    const [dependent, ...rest] = await openRequests(taskId);
    expect(rest).toEqual([]);
    expect(dependent).toMatchObject({
      kind: 'package_blocked',
      payload: { packageKey: 'ui', cause: 'dependency_skipped', dependencies: ['api'] },
      choices: ['proceed', 'skip', 'stop'],
    });

    await answer(dependent!.id, 'proceed');
    const ui = seen.find((s) => s.key === 'ui')!;
    expect(ui.prompt).toContain('It was planned on top of api, which a person skipped; build it without that work.');
    const [task] = await db.select().from(tasks).where(eq(tasks.id, taskId));
    expect(task!.phase).toBe('check');
    const [toCheck] = await db
      .select()
      .from(phaseTransitions)
      .where(and(eq(phaseTransitions.taskId, taskId), eq(phaseTransitions.toPhase, 'check')));
    expect(toCheck!.cause).toEqual({ settled: 'build', packages: 3, skipped: 1 });
    expect((await integrationViolations()).filter((v) => v.subject === taskId)).toEqual([]);
  });

  it('asks about a package operation that keeps failing, and runs it again from its first attempt on retry', { timeout: T }, async () => {
    const names = ['Op Lead', 'Op Peer'];
    planPackages = [{ key: 'api', owner: names[1]! }];
    behaviors = {};
    let failing = true;
    let calls = 0;
    setPlatformOpHandlerForTests('checkpoint', async (op, ctx) => {
      calls += 1;
      if (failing) throw new Error('index.lock is held by another process');
      return BUILT_IN_PLATFORM_OPS.checkpoint!(op, ctx);
    });
    try {
      const { taskId, ids } = await newWorkshop(names);
      await request(app).post(`/api/tasks/${taskId}/start`).set(auth());
      await drainRunsForTests();

      const [ops] = await db.select().from(platformOps).where(and(eq(platformOps.taskId, taskId), eq(platformOps.kind, 'checkpoint')));
      expect(ops).toMatchObject({ status: 'failed', attempts: config.runMaxAttempts });
      // One question, from the engine, about the package; none about the operation alone.
      const open = await openRequests(taskId);
      expect(open).toHaveLength(1);
      expect(open[0]).toMatchObject({
        kind: 'package_blocked',
        payload: { packageKey: 'api', cause: 'operation_failed', operation: 'checkpoint' },
        choices: ['retry', `reassign:${ids[0]}`, 'skip', 'stop'],
      });

      failing = false;
      const before = calls;
      await answer(open[0]!.id, 'retry');
      expect(calls).toBe(before + 1);
      const [task] = await db.select().from(tasks).where(eq(tasks.id, taskId));
      expect(task!.phase).toBe('check');
      expect(await openRequests(taskId)).toEqual([]);
    } finally {
      setPlatformOpHandlerForTests('checkpoint', null);
    }
  });
});
