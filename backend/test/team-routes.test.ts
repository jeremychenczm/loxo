import fs from 'node:fs';
import path from 'node:path';
import { and, asc, eq } from 'drizzle-orm';
import type { Router } from 'express';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { db, pool } from '../src/db/client';
import {
  approvals,
  humanRequests,
  phaseTransitions,
  repositoryMembers,
  runs,
  tasks,
  turns,
  users,
  type RepositoryRole,
} from '../src/db/schema';
import { API_MOUNTS, createApp } from '../src/http/app';
import { guard } from '../src/http/middleware/access';
import { LeaseKeeper } from '../src/modules/ownership/lease';
import { reconcileOnce } from '../src/modules/ownership/reconciler';
import { setTaskHostFactoryForTests } from '../src/modules/runs/task-run';
import { drainRunsForTests } from '../src/modules/runs/wake';
import { setWorkshopRunStarterForTests } from '../src/modules/workshop/advance';
import { initFixtureRepo, makeSandbox, removeSandbox } from './fixtures/git-repo';
import { deadRun } from './support/dead-run';
import { scriptedHost, type ScriptedTurn } from './support/scripted-host';

/**
 * Several people on one repository, through the real routes. Jeremy owns the
 * repository; Maya maintains it, Rhea reads it, Olly is not a member. What
 * Maya does in Jeremy's repository is filed under Jeremy (task numbers, runs,
 * system entries) and credited to Maya (turns, approvals, answers, workshop
 * starts and stops).
 */

const app = createApp();
const T = 30_000;

type Person = 'jeremy' | 'maya' | 'rhea' | 'olly';
const token = {} as Record<Person, string>;
const id = {} as Record<Person, string>;
let repositoryId = '';
let builder = '';
let sandbox = '';
let keeper: LeaseKeeper;
let onTurn: (turn: ScriptedTurn) => void = () => {};

const as = (who: Person) => ({ Authorization: `Bearer ${token[who]}` });

async function register(who: Person): Promise<void> {
  const res = await request(app)
    .post('/auth/register')
    .send({ email: `${who}@team.test`, username: `team-${who}`, password: 'a-strong-password' });
  expect(res.status).toBe(201);
  token[who] = res.body.token;
  id[who] = res.body.user.id;
}

async function join(who: Person, role: RepositoryRole): Promise<void> {
  await db.insert(repositoryMembers).values({ repositoryId, userId: id[who], role, addedBy: id.jeremy });
}

async function newTask(who: Person, title: string, extra: Record<string, unknown> = {}) {
  const res = await request(app)
    .post('/api/tasks')
    .set(as(who))
    .send({ title, repositoryId, playbook: 'legacy', leadAgentId: builder, memberAgentIds: [builder], ...extra });
  expect(res.status).toBe(201);
  return res.body.task as { id: string; number: number };
}

const taskRow = async (taskId: string) => (await db.select().from(tasks).where(eq(tasks.id, taskId)))[0]!;
const counterOf = async (who: Person) => (await db.select().from(users).where(eq(users.id, id[who])))[0]!.taskCounter;

beforeAll(async () => {
  await pool.query('TRUNCATE TABLE users CASCADE');
  setTaskHostFactoryForTests(
    scriptedHost(async (turn) => {
      onTurn(turn);
      return { text: 'Done on my side.' };
    })
  );
  for (const who of ['jeremy', 'maya', 'rhea', 'olly'] as const) await register(who);

  const agent = await request(app).post('/api/agents').set(as('jeremy')).send({ name: 'Builder', runtime: 'claude-code' });
  builder = agent.body.agent.id;

  sandbox = makeSandbox('team-routes');
  const repo = await initFixtureRepo(path.join(sandbox, 'repo'), { 'README.md': '# ledger\n' });
  const created = await request(app).post('/api/repositories').set(as('jeremy')).send({ rootPath: repo });
  expect(created.status).toBe(201);
  repositoryId = created.body.repository.id;
  await join('maya', 'maintain');
  await join('rhea', 'read');
  keeper = new LeaseKeeper({ instance: 'team-routes-test' });
});

afterEach(async () => {
  await drainRunsForTests();
  onTurn = () => {};
});

afterAll(async () => {
  setTaskHostFactoryForTests(null);
  setWorkshopRunStarterForTests(null);
  await keeper.stop();
  removeSandbox(sandbox);
});

describe('the access guard', () => {
  it('stands in front of every route the API serves', () => {
    type Layer = { route?: { path: string; stack: Array<{ handle: unknown }> } };
    const unguarded = API_MOUNTS.flatMap(([prefix, router]) =>
      (router as Router & { stack: Layer[] }).stack
        .filter((layer) => layer.route)
        .filter((layer) => {
          const handlers = layer.route!.stack.map((l) => l.handle);
          const at = handlers.indexOf(guard);
          return at === -1 || at === handlers.length - 1;
        })
        .map((layer) => `${prefix}${layer.route!.path}`)
    );
    expect(unguarded).toEqual([]);
  });

  it('answers a malformed id as not found', async () => {
    expect((await request(app).get('/api/tasks/not-a-task').set(as('jeremy'))).status).toBe(404);
    expect((await request(app).get('/api/runs/42').set(as('jeremy'))).status).toBe(404);
  });
});

describe("a member working in the owner's repository", () => {
  it('files the task under the owner and credits the member who created it', { timeout: T }, async () => {
    const before = await counterOf('jeremy');
    const task = await newTask('maya', 'Export to CSV');
    expect(task.number).toBe(before + 1);
    expect(await taskRow(task.id)).toMatchObject({ userId: id.jeremy, createdBy: id.maya });
    expect(await counterOf('maya')).toBe(0);

    const next = await newTask('jeremy', 'Import from CSV');
    expect(next.number).toBe(task.number + 1);
  });

  it("credits the member's words, while the run they wake belongs to the owner", { timeout: T }, async () => {
    const task = await newTask('maya', 'Totals row');
    const said = await request(app).post(`/api/tasks/${task.id}/turns`).set(as('maya')).send({ content: 'Keep it short.' });
    expect(said.status).toBe(201);
    expect(said.body.turn.authorUserId).toBe(id.maya);

    const woke = await request(app).post(`/api/tasks/${task.id}/wake`).set(as('maya')).send({});
    expect(woke.status).toBe(202);
    await drainRunsForTests();
    const [run] = await db.select().from(runs).where(eq(runs.taskId, task.id));
    expect(run).toMatchObject({ userId: id.jeremy, status: 'succeeded' });

    const listed = await request(app).get(`/api/runs?taskId=${task.id}`).set(as('maya'));
    expect(listed.body.runs.map((r: { id: string }) => r.id)).toEqual([run!.id]);
    expect((await request(app).get(`/api/runs/${run!.id}`).set(as('rhea'))).status).toBe(200);
    expect((await request(app).get(`/api/runs/${run!.id}/events`).set(as('maya'))).status).toBe(200);
    expect((await request(app).get(`/api/runs/${run!.id}`).set(as('olly'))).status).toBe(404);
    expect((await request(app).get(`/api/runs?taskId=${task.id}`).set(as('olly'))).body.runs).toEqual([]);
  });

  it("merges on another member's approval, with every record in the owner's name", { timeout: T }, async () => {
    const task = await newTask('maya', 'Ledger totals');
    onTurn = (turn) => fs.writeFileSync(path.join(turn.workspace, 'totals.ts'), 'export const totals = 0;\n');
    expect((await request(app).post(`/api/tasks/${task.id}/wake`).set(as('maya')).send({})).status).toBe(202);
    await drainRunsForTests();
    for (const status of ['todo', 'in_progress', 'in_review']) {
      expect((await request(app).post(`/api/tasks/${task.id}/move`).set(as('maya')).send({ status })).status).toBe(200);
    }

    const sentBack = await request(app)
      .post(`/api/tasks/${task.id}/approvals`)
      .set(as('maya'))
      .send({ decision: 'changes_requested', body: 'Round the totals.' });
    expect(sentBack.status).toBe(201);
    expect(sentBack.body.approval.userId).toBe(id.maya);
    const [comment] = await db
      .select()
      .from(turns)
      .where(and(eq(turns.taskId, task.id), eq(turns.kind, 'human')));
    expect(comment!.authorUserId).toBe(id.maya);
    expect((await request(app).post(`/api/tasks/${task.id}/move`).set(as('maya')).send({ status: 'in_review' })).status).toBe(200);

    const approved = await request(app)
      .post(`/api/tasks/${task.id}/approvals`)
      .set(as('jeremy'))
      .send({ decision: 'approved', body: 'Looks right.' });
    expect(approved.status).toBe(201);

    const merged = await request(app)
      .post(`/api/tasks/${task.id}/workspace/merge`)
      .set(as('maya'))
      .send({ confirmCheckpoint: true });
    expect(merged.status).toBe(200);
    expect(merged.body.taskStatus).toBe('done');
    expect(await taskRow(task.id)).toMatchObject({ userId: id.jeremy, status: 'done' });
    const decisions = await db.select().from(approvals).where(eq(approvals.taskId, task.id)).orderBy(asc(approvals.createdAt));
    expect(decisions.map((a) => [a.decision, a.userId])).toEqual([
      ['changes_requested', id.maya],
      ['approved', id.jeremy],
    ]);
    const system = await db.select().from(turns).where(and(eq(turns.taskId, task.id), eq(turns.kind, 'system')));
    expect(system.length).toBeGreaterThan(0);
  });

  it('records who answered, and keeps the follow-up run in the owner\'s name', { timeout: T }, async () => {
    const dead = await deadRun(
      { app, token: token.jeremy, userId: id.jeremy, repositoryId },
      { repository: true },
      async ({ worktree }) => fs.writeFileSync(path.join(worktree!, 'half.ts'), 'export const half = 1;\n')
    );
    await reconcileOnce(keeper);
    const [retry] = await db
      .select()
      .from(humanRequests)
      .where(and(eq(humanRequests.runId, dead.ctx.run.id), eq(humanRequests.kind, 'retry')));

    expect((await request(app).post(`/api/human-requests/${retry!.id}/answer`).set(as('rhea')).send({ choice: 'continue' })).status).toBe(403);
    expect((await request(app).post(`/api/human-requests/${retry!.id}/answer`).set(as('olly')).send({ choice: 'continue' })).status).toBe(404);
    const answered = await request(app).post(`/api/human-requests/${retry!.id}/answer`).set(as('maya')).send({ choice: 'continue' });
    expect(answered.status).toBe(200);
    expect(answered.body.request.answeredBy).toBe(id.maya);

    const [followUp] = await db.select().from(runs).where(eq(runs.parentRunId, dead.ctx.run.id));
    expect(followUp!.userId).toBe(id.jeremy);
    const system = await db
      .select()
      .from(turns)
      .where(and(eq(turns.taskId, dead.ctx.run.taskId!), eq(turns.kind, 'system')));
    expect(system.some((t) => t.content.startsWith('Interrupted run by'))).toBe(true);

    const task = await newTask('jeremy', 'Needs a decision');
    const [ask] = await db.insert(humanRequests).values({ taskId: task.id, kind: 'input' }).returning();
    const reply = await request(app).post(`/api/human-requests/${ask!.id}/answer`).set(as('maya')).send({ choice: 'Use cents.' });
    expect(reply.status).toBe(200);
    expect(reply.body.request.answeredBy).toBe(id.maya);
  });
});

describe('what each person can see and do', () => {
  it('lists the repository and its tasks for members only', { timeout: T }, async () => {
    const task = await newTask('jeremy', 'Visible to members');
    const names = async (who: Person) =>
      (await request(app).get('/api/repositories').set(as(who))).body.repositories.map((r: { id: string }) => r.id);
    expect(await names('maya')).toEqual([repositoryId]);
    expect(await names('rhea')).toEqual([repositoryId]);
    expect(await names('olly')).toEqual([]);

    const listed = async (who: Person) =>
      (await request(app).get(`/api/tasks?repositoryId=${repositoryId}`).set(as(who))).body.tasks.map((t: { id: string }) => t.id);
    expect(await listed('rhea')).toContain(task.id);
    expect(await listed('olly')).toEqual([]);
    const board = await request(app).get(`/api/tasks/board?repositoryId=${repositoryId}`).set(as('rhea'));
    expect(board.body.board.backlog.map((t: { id: string }) => t.id)).toContain(task.id);

    expect((await request(app).get(`/api/repositories/${repositoryId}`).set(as('rhea'))).status).toBe(200);
    expect((await request(app).get(`/api/repositories/${repositoryId}`).set(as('olly'))).status).toBe(404);
    expect((await request(app).get(`/api/tasks/${task.id}`).set(as('rhea'))).status).toBe(200);
    expect((await request(app).get(`/api/tasks/${task.id}`).set(as('olly'))).status).toBe(404);
  });

  it('refuses members by role, and outsiders as if nothing were there', { timeout: T }, async () => {
    const task = await newTask('jeremy', 'Guarded');
    const send = (who: Person, method: 'post' | 'patch' | 'delete', url: string, body: object = {}) =>
      request(app)[method](url).set(as(who)).send(body).then((res) => [res.status, res.body.code]);

    expect(await send('rhea', 'post', '/api/tasks', { title: 'Nope', repositoryId })).toEqual([403, 'forbidden']);
    expect(await send('olly', 'post', '/api/tasks', { title: 'Nope', repositoryId })).toEqual([400, 'invalid_repository']);
    expect(await send('rhea', 'post', `/api/tasks/${task.id}/turns`, { content: 'hi' })).toEqual([403, 'forbidden']);
    expect(await send('olly', 'post', `/api/tasks/${task.id}/turns`, { content: 'hi' })).toEqual([404, 'not_found']);
    expect(await send('rhea', 'delete', `/api/tasks/${task.id}`)).toEqual([403, 'forbidden']);
    expect(await send('maya', 'patch', `/api/repositories/${repositoryId}`, { name: 'Renamed' })).toEqual([403, 'forbidden']);
    expect((await send('maya', 'patch', `/api/repositories/${repositoryId}`, { defaultBranch: 'main' }))[0]).toBe(200);
    expect(await send('maya', 'delete', `/api/repositories/${repositoryId}`)).toEqual([403, 'forbidden']);
    expect(await send('olly', 'delete', `/api/repositories/${repositoryId}`)).toEqual([404, 'not_found']);
    expect((await taskRow(task.id)).userId).toBe(id.jeremy);
  });

  it('records which member started and stopped a workshop', { timeout: T }, async () => {
    setWorkshopRunStarterForTests(async () => {});
    const task = await newTask('maya', 'Solo workshop', { playbook: 'solo' });
    expect((await request(app).post(`/api/tasks/${task.id}/start`).set(as('maya'))).status).toBe(202);
    expect((await request(app).post(`/api/tasks/${task.id}/stop`).set(as('maya'))).status).toBe(200);
    const moves = await db
      .select()
      .from(phaseTransitions)
      .where(eq(phaseTransitions.taskId, task.id))
      .orderBy(asc(phaseTransitions.createdAt));
    expect(moves[0]).toMatchObject({ toPhase: 'brief', cause: { startedBy: id.maya } });
    expect(moves.at(-1)).toMatchObject({ toPhase: 'stopped', cause: { stoppedBy: id.maya } });
    setWorkshopRunStarterForTests(null);
  });
});
