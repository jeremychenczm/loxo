import { eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { db, pool } from '../src/db/client';
import { runs } from '../src/db/schema';
import { createApp } from '../src/http/app';
import { armCrashPointForTests, type CrashPoint } from '../src/modules/ownership/crash-points';
import { runLeases } from '../src/modules/ownership/lease';
import { reconcileOnce } from '../src/modules/ownership/reconciler';
import { setTaskHostFactoryForTests } from '../src/modules/runs/task-run';
import { drainRunsForTests, enqueueWake, startQueuedRuns } from '../src/modules/runs/wake';
import { moveTask } from '../src/modules/tasks/tasks.service';
import { scriptedHost } from './support/scripted-host';

const app = createApp();
let token = '';
let userId = '';

const auth = () => ({ Authorization: `Bearer ${token}` });

beforeAll(async () => {
  await pool.query('TRUNCATE TABLE users CASCADE');
  setTaskHostFactoryForTests(scriptedHost(async () => ({ text: 'done' })));
  const reg = await request(app)
    .post('/auth/register')
    .send({ email: 'outbox@example.com', username: 'outboxuser', password: 'a-strong-password' });
  token = reg.body.token;
  userId = reg.body.user.id;
});

afterAll(() => setTaskHostFactoryForTests(null));

afterEach(async () => {
  await drainRunsForTests();
});

async function createAgent(name: string): Promise<string> {
  const res = await request(app).post('/api/agents').set(auth()).send({ name, runtime: 'claude-code' });
  return res.body.agent.id;
}

/** A backlog task outside a workshop with a lead and an optional second member. */
async function createTask(title: string, lead: string, reviewer?: string): Promise<string> {
  const created = await request(app).post('/api/tasks').set(auth()).send({ playbook: 'legacy', title });
  const taskId = created.body.task.id as string;
  const members = reviewer ? [lead, reviewer] : [lead];
  await request(app).patch(`/api/tasks/${taskId}`).set(auth()).send({ leadAgentId: lead, memberAgentIds: members });
  expect(await runsOf(taskId)).toEqual([]);
  return taskId;
}

async function runsOf(taskId: string) {
  return db
    .select({ id: runs.id, agentId: runs.agentId, status: runs.status, trigger: runs.trigger })
    .from(runs)
    .where(eq(runs.taskId, taskId));
}

async function withCrash<T>(point: CrashPoint, action: () => Promise<T>): Promise<void> {
  const disarm = armCrashPointForTests(point);
  try {
    await expect(action()).rejects.toThrow(`crash point ${point}`);
  } finally {
    disarm();
  }
}

describe('wakes as an outbox in the writing transaction', () => {
  it('keeps a wake queued in a committed write when the process dies before starting it, and the reconciler starts it', async () => {
    const lead = await createAgent('Outbox Lead');
    const taskId = await createTask('Crash after commit', lead);

    const { run } = await db.transaction((tx) => enqueueWake(tx, userId, { agentId: lead, taskId, trigger: 'manual', reason: 'Asked by hand' }));
    await withCrash('wake.before_start', () => startQueuedRuns([run]));

    const queued = await runsOf(taskId);
    expect(queued).toMatchObject([{ agentId: lead, status: 'queued', trigger: 'manual' }]);

    const result = await reconcileOnce(runLeases);
    expect(result.promoted).toEqual([queued[0]!.id]);
    await drainRunsForTests();
    expect(await runsOf(taskId)).toMatchObject([{ id: queued[0]!.id, status: 'succeeded' }]);
  });

  it('wakes no one on a move or a submitted result', async () => {
    const lead = await createAgent('Quiet Lead');
    const reviewer = await createAgent('Quiet Reviewer');
    const taskId = await createTask('Board moves', lead, reviewer);
    await moveTask(userId, taskId, { status: 'todo' });
    await moveTask(userId, taskId, { status: 'in_progress' });
    await moveTask(userId, taskId, { status: 'in_review' });
    expect(await runsOf(taskId)).toEqual([]);
  });
});
