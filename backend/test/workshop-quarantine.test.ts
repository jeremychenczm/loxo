import fs from 'node:fs';
import path from 'node:path';
import { and, asc, eq, sql } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { db, pool } from '../src/db/client';
import {
  agents,
  dispatchReports,
  dispatches,
  humanRequests,
  runs,
  tasks,
  workPackages,
  workspaces,
  type Agent,
  type HumanRequest,
} from '../src/db/schema';
import { createApp } from '../src/http/app';
import { submitDispatchReport, submitResult } from '../src/modules/control-plane/tools';
import { recoverRun } from '../src/modules/ownership/recovery';
import { takeOverRun } from '../src/modules/ownership/takeover';
import { setTaskHostFactoryForTests } from '../src/modules/runs/task-run';
import { drainRunsForTests } from '../src/modules/runs/wake';
import { agentPhase } from '../src/modules/workshop/phases';
import { setPlatformRetryBackoffForTests } from '../src/modules/workshop/platform-ops';
import { initFixtureRepo, makeSandbox, removeSandbox } from './fixtures/git-repo';
import { scriptedHost } from './support/scripted-host';
import { setWorkshopPhaseLimitForTests } from '../src/modules/workshop/advance';

/**
 * A member's build reports, then its run loses its owner while the agent may
 * still be writing: the worktree is quarantined and a person decides. Keep
 * re-reads the worktree and the package goes on from the report; discard
 * puts the worktree back to where the run began, and the package is built
 * again.
 */
const app = createApp();
const T = 120_000;
let token = '';
let repositoryId = '';
let sandbox = '';

/** Builds that hang after reporting until released or aborted; later builds finish. */
let release: (() => void) | null = null;
let builds = 0;

const auth = () => ({ Authorization: `Bearer ${token}` });

async function newWorkshop(names: string[]): Promise<{ taskId: string; ids: string[] }> {
  const ids: string[] = [];
  for (const name of names) {
    const res = await request(app).post('/api/agents').set(auth()).send({ name, runtime: 'claude-code' });
    ids.push(res.body.agent.id);
  }
  const res = await request(app)
    .post('/api/tasks')
    .set(auth())
    .send({ title: `Quarantine ${names[0]}`, playbook: 'build', repositoryId, leadAgentId: ids[0], memberAgentIds: ids });
  return { taskId: res.body.task.id, ids };
}

async function until<T>(label: string, read: () => Promise<T | undefined | null | false>, timeoutMs = 60_000): Promise<T> {
  const start = Date.now();
  for (;;) {
    const value = await read();
    if (value) return value;
    if (Date.now() - start > timeoutMs) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

async function openRequests(taskId: string): Promise<HumanRequest[]> {
  return db
    .select()
    .from(humanRequests)
    .where(and(eq(humanRequests.taskId, taskId), eq(humanRequests.status, 'open')))
    .orderBy(asc(humanRequests.createdAt));
}

/**
 * Starts a workshop whose only package is built by the peer, waits until the
 * build has reported and hangs, then lets its lease lapse and recovers it as
 * the reconciler would. Returns the quarantine request.
 */
async function quarantinedAfterReport(names: string[]) {
  const { taskId, ids } = await newWorkshop(names);
  await request(app).post(`/api/tasks/${taskId}/start`).set(auth());
  const build = await until('the build to report', async () => {
    const [row] = await db
      .select({ dispatch: dispatches })
      .from(dispatches)
      .innerJoin(dispatchReports, eq(dispatchReports.dispatchId, dispatches.id))
      .where(and(eq(dispatches.taskId, taskId), eq(dispatches.purpose, 'build')));
    return row?.dispatch;
  });
  const [run] = await db.select().from(runs).where(and(eq(runs.dispatchId, build.id), eq(runs.status, 'running')));
  await db.update(runs).set({ leaseExpiresAt: sql`clock_timestamp() - interval '1 second'` }).where(eq(runs.id, run!.id));
  const taken = await takeOverRun(run!.id, { instance: 'recoverer', reason: 'test' });
  expect(await recoverRun(taken!)).toMatchObject({ status: 'succeeded', recoveryClass: 'known' });
  release?.();
  const [member] = await db
    .select()
    .from(workspaces)
    .where(and(eq(workspaces.taskId, taskId), eq(workspaces.kind, 'member'), eq(workspaces.agentId, ids[1]!)));
  expect(member!.status).toBe('quarantined');
  const [asked, ...others] = await until('the recovery request', async () => {
    const open = await openRequests(taskId);
    return open.length > 0 ? open : null;
  });
  expect(others).toEqual([]);
  expect(asked).toMatchObject({
    kind: 'workspace_recovery',
    payload: { workspaceId: member!.id, agentId: ids[1], runId: run!.id, dispatchId: build.id },
    choices: ['keep', 'discard', 'stop'],
  });
  // Nothing of the package moved while the worktree waits.
  expect((await db.select().from(workPackages).where(eq(workPackages.taskId, taskId)))[0]!.status).toBe('branched');
  return { taskId, ids, asked: asked!, member: member! };
}

async function answer(requestId: string, choice: string) {
  const res = await request(app).post(`/api/human-requests/${requestId}/answer`).set(auth()).send({ choice });
  expect(res.status).toBe(200);
  await drainRunsForTests();
}

async function integrationFile(taskId: string, file: string): Promise<string> {
  const [integration] = await db.select().from(workspaces).where(and(eq(workspaces.taskId, taskId), eq(workspaces.kind, 'integration')));
  return fs.readFileSync(path.join(integration!.worktreePath, file), 'utf8');
}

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
        builds += 1;
        const first = builds === 1;
        fs.writeFileSync(path.join(turn.workspace, 'api.txt'), first ? 'built before the owner was lost\n' : 'built again\n');
        await submitResult(ctx, 'Built api.');
        if (first) {
          // The agent goes on after reporting; its owner is lost meanwhile.
          await new Promise<void>((resolve) => {
            release = resolve;
            turn.signal.addEventListener('abort', () => resolve(), { once: true });
          });
        }
      } else if (tool === 'submit_plan') {
        const [, peer] = await db.select({ name: agents.name }).from(agents).where(eq(agents.userId, agent!.userId)).orderBy(asc(agents.createdAt));
        await submitDispatchReport(ctx, tool, {
          summary: 'One package.',
          packages: [{ key: 'api', title: 'The api package', owner: peer!.name, area: 'api.txt', dependsOn: [], acceptance: ['api.txt exists'] }],
          integration: 'Nothing to fit.',
          verification: 'Read it.',
        });
      } else if (tool === 'submit_plan_review') {
        await submitDispatchReport(ctx, tool, { verdict: 'approve' });
      } else {
        await submitDispatchReport(ctx, tool, { summary: 'Looked.' });
      }
      return { text: 'Done.' };
    })(req)
  );
  sandbox = makeSandbox('workshop-quarantine');
});

afterEach(async () => {
  release?.();
  release = null;
  builds = 0;
  await drainRunsForTests();
});

afterAll(() => {
  setWorkshopPhaseLimitForTests(null);
  setTaskHostFactoryForTests(null);
  setPlatformRetryBackoffForTests(null);
  removeSandbox(sandbox);
});

/** Each test gets its own user and repository: task numbers, and so branch names, start over per user. */
async function freshUser(tag: string) {
  const repoDir = await initFixtureRepo(path.join(sandbox, `repo-${tag}`), { 'README.md': '# quarantine\n' });
  const reg = await request(app).post('/auth/register').send({
    email: `workshop-quarantine-${tag}@example.com`,
    username: `workshopquarantine${tag}`,
    password: 'a-strong-password',
  });
  token = reg.body.token;
  const repo = await request(app).post('/api/repositories').set(auth()).send({ rootPath: repoDir });
  repositoryId = repo.body.repository.id;
}

describe('a quarantined member worktree', () => {
  it('keeps what is there on request, and the package goes on from the report', { timeout: T }, async () => {
    await freshUser('keep');
    const { taskId, asked, member } = await quarantinedAfterReport(['Keep Lead', 'Keep Peer']);
    await answer(asked.id, 'keep');
    const [task] = await db.select().from(tasks).where(eq(tasks.id, taskId));
    expect(task!.phase).toBe('check');
    expect((await db.select().from(workspaces).where(eq(workspaces.id, member.id)))[0]!.status).toBe('ready');
    expect(await integrationFile(taskId, 'api.txt')).toBe('built before the owner was lost\n');
    expect(builds).toBe(1);
    expect(await openRequests(taskId)).toEqual([]);
  });

  it('discards what the run did on request, and the package is built again', { timeout: T }, async () => {
    await freshUser('discard');
    const { taskId, asked } = await quarantinedAfterReport(['Discard Lead', 'Discard Peer']);
    await answer(asked.id, 'discard');
    const [task] = await db.select().from(tasks).where(eq(tasks.id, taskId));
    expect(task!.phase).toBe('check');
    expect(builds).toBe(2);
    const rounds = await db
      .select({ round: dispatches.round, status: dispatches.status })
      .from(dispatches)
      .where(and(eq(dispatches.taskId, taskId), eq(dispatches.purpose, 'build')))
      .orderBy(asc(dispatches.round));
    expect(rounds).toEqual([
      { round: 0, status: 'reported' },
      { round: 1, status: 'reported' },
    ]);
    expect(await integrationFile(taskId, 'api.txt')).toBe('built again\n');
    expect(await openRequests(taskId)).toEqual([]);
  });

  it('stops the workshop on request', { timeout: T }, async () => {
    await freshUser('stop');
    const { taskId, asked } = await quarantinedAfterReport(['Stop Lead', 'Stop Peer']);
    await answer(asked.id, 'stop');
    const [task] = await db.select().from(tasks).where(eq(tasks.id, taskId));
    expect(task!.phase).toBe('stopped');
  });
});
