import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { pool } from '../src/db/client';
import { createApp } from '../src/http/app';
import { setTaskHostFactoryForTests } from '../src/modules/runs/task-run';
import { scriptedHost, type ScriptedReply, type ScriptedTurn } from './support/scripted-host';
import { drainRunsForTests } from '../src/modules/runs/wake';
import { RunnerError } from '../src/modules/runner/runner';

const app = createApp();
let token = '';
let agentA = '';
let agentB = '';

type Executor = (req: ScriptedTurn) => Promise<ScriptedReply>;
const succeedQuickly: Executor = async () => ({
  text: 'stub work report',
  sessionRef: 'sess-stub',
 
});
let executorImpl: Executor = succeedQuickly;

/** Gates released even when a test aborts mid-assertion. */
const pendingReleases: Array<() => void> = [];

/**
 * Executor whose first invocation parks until release(); `invoked` resolves
 * once that first call is actually inside the executor, making "the run is
 * really holding the lock now" a deterministic checkpoint.
 */
function gatedExecutor() {
  let entered!: () => void;
  const invoked = new Promise<void>((resolve) => (entered = resolve));
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let first = true;
  executorImpl = async (req) => {
    if (first) {
      first = false;
      entered();
      await gate;
    }
    return succeedQuickly(req);
  };
  pendingReleases.push(release);
  return { invoked, release };
}

beforeAll(async () => {
  await pool.query('TRUNCATE TABLE users CASCADE');
  setTaskHostFactoryForTests(scriptedHost((req) => executorImpl(req)));

  const reg = await request(app).post('/auth/register').send({
    email: 'wake@example.com',
    username: 'wakeuser',
    password: 'a-strong-password',
  });
  token = reg.body.token;

  for (const name of ['Worker A', 'Worker B']) {
    const agent = await request(app)
      .post('/api/agents')
      .set({ Authorization: `Bearer ${token}` })
      .send({ name, runtime: 'claude-code' });
    if (name === 'Worker A') agentA = agent.body.agent.id;
    else agentB = agent.body.agent.id;
  }
});

afterAll(() => {
  setTaskHostFactoryForTests(null);
});

beforeEach(() => {
  executorImpl = succeedQuickly;
});

afterEach(async () => {
  for (const release of pendingReleases) release();
  pendingReleases.length = 0;
  await drainRunsForTests();
});

const auth = () => ({ Authorization: `Bearer ${token}` });

async function createTask(title: string) {
  const res = await request(app).post('/api/tasks').set(auth()).send({ playbook: 'legacy', title });
  expect(res.status).toBe(201);
  return res.body.task as { id: string; number: number };
}

async function moveTo(taskId: string, status: string) {
  const res = await request(app).post(`/api/tasks/${taskId}/move`).set(auth()).send({ status });
  expect(res.status).toBe(200);
  return res.body.task;
}

/** A person wakes the task's lead; moves and assignments wake no one. */
async function wake(taskId: string) {
  const res = await request(app).post(`/api/tasks/${taskId}/wake`).set(auth()).send({});
  expect(res.status).toBe(202);
  return res.body;
}

/** Makes the agent the sole member and lead. */
async function assign(taskId: string, agentId: string) {
  const res = await request(app)
    .patch(`/api/tasks/${taskId}`)
    .set(auth())
    .send({ leadAgentId: agentId, memberAgentIds: [agentId] });
  expect(res.status).toBe(200);
  return res.body.task;
}

async function runsFor(taskId: string) {
  const res = await request(app).get(`/api/runs?taskId=${taskId}`).set(auth());
  expect(res.status).toBe(200);
  return res.body.runs as Array<{
    id: string;
    status: string;
    trigger: string;
    output: string;
    error: string | null;
    sessionRef: string | null;
  }>;
}

async function agentStatus(agentId: string) {
  const res = await request(app).get(`/api/agents/${agentId}`).set(auth());
  return res.body.agent.status as string;
}

describe('wake admission', () => {
  it('wakes the lead on a person\'s request, runs, and posts the work report', async () => {
    const task = await createTask('Manual wake');
    await moveTo(task.id, 'todo');
    await assign(task.id, agentA);
    await wake(task.id);
    await drainRunsForTests();

    const [run] = await runsFor(task.id);
    expect(run).toBeDefined();
    expect(run!.status).toBe('succeeded');
    expect(run!.trigger).toBe('manual');
    expect(run!.output).toBe('stub work report');
    expect(run!.sessionRef).toBe('sess-stub');

    const turns = await request(app).get(`/api/tasks/${task.id}/turns`).set(auth());
    const agentTurns = turns.body.turns.filter((t: { kind: string }) => t.kind === 'agent');
    expect(agentTurns).toHaveLength(1);
    expect(agentTurns[0].content).toBe('stub work report');
    expect(agentTurns[0].runId).toBe(run!.id);

    expect(await agentStatus(agentA)).toBe('idle');
  });

  it('wakes no one on an assignment or a move on the board', async () => {
    const task = await createTask('Moves stay quiet');
    await assign(task.id, agentA);
    await moveTo(task.id, 'todo');
    await moveTo(task.id, 'in_progress');
    await drainRunsForTests();
    expect(await runsFor(task.id)).toHaveLength(0);
  });

  it('queues a wake behind a running run instead of merging into it', async () => {
    const gated = gatedExecutor();

    const task = await createTask('Merge target');
    await moveTo(task.id, 'todo');
    await assign(task.id, agentA);
    await wake(task.id);
    await gated.invoked;

    const [running] = await runsFor(task.id);
    expect(running!.status).toBe('running');

    const second = await request(app).post(`/api/tasks/${task.id}/wake`).set(auth()).send({});
    expect(second.status).toBe(202);
    expect(second.body.admitted).toBe('queued');
    expect(second.body.run.id).not.toBe(running!.id);

    // Further wakes join the run that is still waiting.
    const third = await request(app).post(`/api/tasks/${task.id}/wake`).set(auth()).send({});
    expect(third.body.admitted).toBe('merged');
    expect(third.body.run.id).toBe(second.body.run.id);

    gated.release();
    await drainRunsForTests();
    const runs = await runsFor(task.id);
    expect(runs).toHaveLength(2);
    expect(runs.every((r) => r.status === 'succeeded')).toBe(true);
  });

  it('parks a second agent behind the task lock and promotes it afterwards', async () => {
    const gated = gatedExecutor();

    const task = await createTask('Lock contention');
    await moveTo(task.id, 'todo');
    await assign(task.id, agentA);
    await wake(task.id);
    await gated.invoked;

    await assign(task.id, agentB);
    await wake(task.id);

    let runs = await runsFor(task.id);
    expect(runs.map((r) => r.status).sort()).toEqual(['queued', 'running']);

    gated.release();
    await drainRunsForTests();

    runs = await runsFor(task.id);
    expect(runs).toHaveLength(2);
    expect(runs.every((r) => r.status === 'succeeded')).toBe(true);
    expect(await agentStatus(agentB)).toBe('idle');
  });

  it('serializes one agent across two tasks', async () => {
    const gated = gatedExecutor();

    const first = await createTask('Busy agent 1');
    await moveTo(first.id, 'todo');
    await assign(first.id, agentA);
    await wake(first.id);
    await gated.invoked;

    const second = await createTask('Busy agent 2');
    await moveTo(second.id, 'todo');
    await assign(second.id, agentA);
    await wake(second.id);

    expect((await runsFor(second.id))[0]!.status).toBe('queued');

    gated.release();
    await drainRunsForTests();

    expect((await runsFor(first.id))[0]!.status).toBe('succeeded');
    expect((await runsFor(second.id))[0]!.status).toBe('succeeded');
  });

  it('marks the run failed, frees the lock, and lets a retry through', async () => {
    executorImpl = async () => {
      throw new RunnerError('CLI exploded', 'cli_failed');
    };

    const task = await createTask('Failure path');
    await moveTo(task.id, 'todo');
    await assign(task.id, agentA);
    await wake(task.id);
    await drainRunsForTests();

    const [failed] = await runsFor(task.id);
    expect(failed!.status).toBe('failed');
    expect(failed!.error).toBe('CLI exploded');
    expect(await agentStatus(agentA)).toBe('error');

    executorImpl = succeedQuickly;
    const retry = await request(app).post(`/api/tasks/${task.id}/wake`).set(auth()).send({});
    expect(retry.status).toBe(202);
    expect(retry.body.admitted).toBe('started');
    await drainRunsForTests();

    const runs = await runsFor(task.id);
    expect(runs.some((r) => r.status === 'succeeded')).toBe(true);
    expect(await agentStatus(agentA)).toBe('idle');
  });

  it('fails runs for an agent whose runtime was retired, without invoking the CLI', async () => {
    let invoked = false;
    executorImpl = async (req) => {
      invoked = true;
      return succeedQuickly(req);
    };
    const legacy = await request(app)
      .post('/api/agents')
      .set(auth())
      .send({ name: 'Legacy runner', runtime: 'codex' });
    await pool.query(`UPDATE agents SET runtime = 'hermes' WHERE id = $1`, [legacy.body.agent.id]);

    const task = await createTask('Retired runtime');
    await moveTo(task.id, 'todo');
    await assign(task.id, legacy.body.agent.id);
    await wake(task.id);
    await drainRunsForTests();

    const [run] = await runsFor(task.id);
    expect(run!.status).toBe('failed');
    expect(run!.error).toMatch(/no longer supported/);
    expect(invoked).toBe(false);
  });

  it('rejects a manual wake when the task has no lead', async () => {
    const task = await createTask('Nobody home');
    const res = await request(app).post(`/api/tasks/${task.id}/wake`).set(auth()).send({});
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('no_lead');
  });
});
