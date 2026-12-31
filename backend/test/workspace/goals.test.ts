import { eq } from 'drizzle-orm';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';
import { db } from '../../src/db/client';
import { confirmGoal, proposeGoalAsMember, withdrawGoal } from '../../src/modules/workspace/goals.service';
import { projectGoals } from '../../src/modules/workspace/schema';
import {
  addMember,
  app,
  auth,
  connectAgent,
  createProject,
  eventsOf,
  mcp,
  signUp,
  unique,
  type TestConnection,
  type TestProject,
  type TestUser,
} from './support';

let owner: TestUser;
let maintainer: TestUser;
let writer: TestUser;
let reader: TestUser;
let outsider: TestUser;

beforeAll(async () => {
  [owner, maintainer, writer, reader, outsider] = await Promise.all([
    signUp('owner'),
    signUp('maintainer'),
    signUp('writer'),
    signUp('reader'),
    signUp('outsider'),
  ]);
});

/** A project of its own per test, so goal numbers start at 1. */
async function teamProject(): Promise<TestProject> {
  const project = await createProject(owner);
  await addMember(project, owner, maintainer, 'maintain');
  await addMember(project, owner, writer, 'write');
  await addMember(project, owner, reader, 'read');
  return project;
}

const goalsPath = (project: TestProject) => `/api/workspace/projects/${project.id}/goals`;

function propose(project: TestProject, user: TestUser, body: Record<string, unknown>) {
  return request(app).post(goalsPath(project)).set(auth(user)).send(body);
}

function decide(project: TestProject, user: TestUser | null, goalId: string, action: 'confirm' | 'withdraw', body = {}) {
  const req = request(app).post(`${goalsPath(project)}/${goalId}/${action}`);
  if (user) req.set(auth(user));
  return req.send(body);
}

async function draft(project: TestProject, text: string): Promise<{ id: string; number: number }> {
  const res = await propose(project, writer, { text });
  expect(res.status).toBe(201);
  return res.body.goal;
}

async function goalsOf(project: TestProject) {
  const res = await request(app).get(goalsPath(project)).set(auth(reader));
  expect(res.status).toBe(200);
  return res.body.goals as Array<{ id: string; number: number; status: string }>;
}

type ToolResult = { isError?: boolean; content: Array<{ type: string; text: string }> };

async function tool(agent: TestConnection, name: string, args: Record<string, unknown>): Promise<ToolResult> {
  const res = await mcp(agent.token, 'tools/call', { name, arguments: args });
  expect(res.status).toBe(200);
  return res.body.result;
}

describe('drafting a goal', () => {
  it('is open to members with write, who see every version', async () => {
    const project = await teamProject();
    const res = await propose(project, writer, { text: '  Ship CSV export for orders by Friday\nwithout breaking the API  ' });
    expect(res.status).toBe(201);
    expect(res.body.goal).toMatchObject({
      number: 1,
      text: 'Ship CSV export for orders by Friday\nwithout breaking the API',
      status: 'draft',
      basedOn: null,
      proposedBy: { userId: writer.id, username: writer.username },
      proposedByAgent: null,
      decidedBy: null,
      decidedAt: null,
    });
    expect((await propose(project, maintainer, { text: 'A second draft' })).body.goal.number).toBe(2);

    expect((await propose(project, reader, { text: 'Readers only read' })).status).toBe(403);
    expect((await propose(project, outsider, { text: 'Outside' })).status).toBe(404);
    expect((await request(app).post(goalsPath(project)).send({ text: 'Anonymous' })).status).toBe(401);
    for (const text of ['', '   ', 'x'.repeat(301), 'bell\u0007', 42]) {
      expect((await propose(project, writer, { text })).body).toMatchObject({ code: 'invalid_input' });
    }

    expect((await goalsOf(project)).map((goal) => [goal.number, goal.status])).toEqual([
      [2, 'draft'],
      [1, 'draft'],
    ]);
    expect((await request(app).get(goalsPath(project)).set(auth(outsider))).status).toBe(404);
  });

  it('applies a retried draft once', async () => {
    const project = await teamProject();
    const requestId = unique('goal-request');
    const first = await propose(project, writer, { text: 'Ship it', requestId });
    const retried = await propose(project, writer, { text: 'Ship it', requestId });
    expect(retried.body.goal.id).toBe(first.body.goal.id);
    expect(await goalsOf(project)).toHaveLength(1);
    expect((await propose(project, writer, { text: 'Something else', requestId })).body.code).toBe('request_id_reused');
  });

  it('is open to agents, which tie the draft to their work and cannot confirm it', async () => {
    const project = await teamProject();
    const agent = await connectAgent(project, writer, 'laptop');
    const work = JSON.parse(
      (await tool(agent, 'loxo_update_work', { branch: 'feature/csv', baseVersion: 0, summary: 'Exporting' })).content[0]!.text
    ).work;
    const head = (await eventsOf(project, owner)).at(-1)!.seq;

    const drafted = await tool(agent, 'loxo_propose_goal', { text: 'Ship CSV export by Friday', branch: 'feature/csv' });
    expect(drafted.isError).toBeFalsy();
    const { goal, next } = JSON.parse(drafted.content[0]!.text);
    expect(goal).toMatchObject({
      number: 1,
      status: 'draft',
      proposedBy: { userId: writer.id, username: writer.username },
      proposedByAgent: { connectionId: agent.id, client: 'claude-code', name: 'laptop' },
    });
    expect(next).toContain('maintain');
    expect(await eventsOf(project, owner, head)).toEqual([
      expect.objectContaining({
        type: 'goal.proposed',
        actor: expect.objectContaining({ userId: writer.id }),
        connectionId: agent.id,
        data: { goalId: goal.id, number: 1, text: 'Ship CSV export by Friday', basedOn: null },
      }),
    ]);
    const [stored] = await db.select().from(projectGoals).where(eq(projectGoals.id, goal.id));
    expect(stored!.proposedInWork).toBe(work.workId);

    const tools = await mcp(agent.token, 'tools/list');
    const names: string[] = tools.body.result.tools.map((t: { name: string }) => t.name);
    expect(names).toContain('loxo_propose_goal');
    expect(names.filter((name) => /confirm|withdraw|decide/.test(name))).toEqual([]);
    for (const action of ['confirm', 'withdraw'] as const) {
      const res = await request(app)
        .post(`${goalsPath(project)}/${goal.id}/${action}`)
        .set('Authorization', `Bearer ${agent.token}`)
        .send({ activeGoal: 0 });
      expect(res.status).toBe(401);
    }
    expect((await goalsOf(project))[0]!.status).toBe('draft');

    const tooLong = await tool(agent, 'loxo_propose_goal', { text: 'x'.repeat(301) });
    expect(tooLong.isError).toBe(true);
    expect(tooLong.content[0]!.text).toBe('invalid_input: A goal can be at most 300 characters');
  });
});

describe('confirming a goal', () => {
  it('is for maintainers, and supersedes the goal that was active', async () => {
    const project = await teamProject();
    const first = await draft(project, 'Ship CSV export');
    for (const user of [writer, reader]) {
      expect((await decide(project, user, first.id, 'confirm', { activeGoal: 0 })).status).toBe(403);
    }
    expect((await decide(project, outsider, first.id, 'confirm', { activeGoal: 0 })).status).toBe(404);
    expect((await decide(project, null, first.id, 'confirm', { activeGoal: 0 })).status).toBe(401);

    const confirmed = await decide(project, maintainer, first.id, 'confirm', { activeGoal: 0 });
    expect(confirmed.status).toBe(200);
    expect(confirmed.body.goal).toMatchObject({
      number: 1,
      status: 'active',
      decidedBy: { userId: maintainer.id, username: maintainer.username },
      decidedAt: expect.any(String),
    });

    const second = await draft(project, 'Ship CSV and JSON export');
    expect((await goalsOf(project)).find((goal) => goal.id === second.id)).toMatchObject({ basedOn: 1 });
    const head = (await eventsOf(project, owner)).at(-1)!.seq;
    expect((await decide(project, owner, second.id, 'confirm', { activeGoal: 1 })).body.goal.status).toBe('active');
    expect((await goalsOf(project)).map((goal) => [goal.number, goal.status])).toEqual([
      [2, 'active'],
      [1, 'superseded'],
    ]);
    expect(await eventsOf(project, owner, head)).toEqual([
      expect.objectContaining({
        type: 'goal.confirmed',
        data: { goalId: second.id, number: 2, text: 'Ship CSV and JSON export', supersedes: 1 },
      }),
    ]);
  });

  it('asks the confirmer to look again when the active goal changed after they looked', async () => {
    const project = await teamProject();
    const [a, b] = [await draft(project, 'Goal A'), await draft(project, 'Goal B')];
    expect((await decide(project, maintainer, a.id, 'confirm', { activeGoal: 0 })).status).toBe(200);

    const stale = await decide(project, owner, b.id, 'confirm', { activeGoal: 0 });
    expect(stale.status).toBe(409);
    expect(stale.body).toMatchObject({ code: 'goal_changed', activeGoal: 1 });
    expect((await goalsOf(project)).map((goal) => goal.status)).toEqual(['draft', 'active']);

    expect((await decide(project, maintainer, a.id, 'withdraw')).status).toBe(200);
    const afterWithdraw = await decide(project, owner, b.id, 'confirm', { activeGoal: 1 });
    expect(afterWithdraw.body).toMatchObject({ code: 'goal_changed', activeGoal: 0 });
    expect((await decide(project, owner, b.id, 'confirm', {})).body.code).toBe('invalid_input');
  });

  it('changes nothing when repeated, and refuses goals that are not drafts', async () => {
    const project = await teamProject();
    const [a, b] = [await draft(project, 'Goal A'), await draft(project, 'Goal B')];
    await decide(project, maintainer, a.id, 'confirm', { activeGoal: 0 });
    const head = (await eventsOf(project, owner)).at(-1)!.seq;
    const repeated = await decide(project, maintainer, a.id, 'confirm', { activeGoal: 0 });
    expect(repeated.body.goal.status).toBe('active');
    expect(await eventsOf(project, owner, head)).toEqual([]);

    await decide(project, maintainer, b.id, 'confirm', { activeGoal: 1 });
    const superseded = await decide(project, maintainer, a.id, 'confirm', { activeGoal: 2 });
    expect(superseded.status).toBe(409);
    expect(superseded.body.code).toBe('goal_not_draft');
  });

  it('only finds goals of the same project', async () => {
    const [project, other] = [await teamProject(), await teamProject()];
    const elsewhere = await draft(other, 'Not here');
    expect((await decide(project, maintainer, elsewhere.id, 'confirm', { activeGoal: 0 })).body.code).toBe('goal_not_found');
    expect((await decide(project, maintainer, 'not-a-goal', 'confirm', { activeGoal: 0 })).body.code).toBe('goal_not_found');
  });

  it('keeps one active goal when two maintainers confirm different drafts at once', async () => {
    const project = await teamProject();
    const [a, b] = [await draft(project, 'Goal A'), await draft(project, 'Goal B')];
    const results = await Promise.all([
      decide(project, maintainer, a.id, 'confirm', { activeGoal: 0 }),
      decide(project, owner, b.id, 'confirm', { activeGoal: 0 }),
    ]);
    expect(results.map((res) => res.status).sort()).toEqual([200, 409]);
    expect((await goalsOf(project)).filter((goal) => goal.status === 'active')).toHaveLength(1);
  });
});

describe('withdrawing a goal', () => {
  it('works on drafts and the active goal, once', async () => {
    const project = await teamProject();
    const [a, b] = [await draft(project, 'Goal A'), await draft(project, 'Goal B')];
    expect((await decide(project, writer, a.id, 'withdraw')).status).toBe(403);
    await decide(project, maintainer, a.id, 'confirm', { activeGoal: 0 });
    const head = (await eventsOf(project, owner)).at(-1)!.seq;

    expect((await decide(project, maintainer, b.id, 'withdraw')).body.goal.status).toBe('withdrawn');
    expect((await decide(project, maintainer, a.id, 'withdraw')).body.goal.status).toBe('withdrawn');
    expect((await decide(project, maintainer, a.id, 'withdraw')).status).toBe(200);
    expect((await eventsOf(project, owner, head)).map((event) => [event.type, event.data.number, event.data.from])).toEqual([
      ['goal.withdrawn', 2, 'draft'],
      ['goal.withdrawn', 1, 'active'],
    ]);
  });

  it('refuses a goal that was already superseded', async () => {
    const project = await teamProject();
    const [a, b] = [await draft(project, 'Goal A'), await draft(project, 'Goal B')];
    await decide(project, maintainer, a.id, 'confirm', { activeGoal: 0 });
    await decide(project, maintainer, b.id, 'confirm', { activeGoal: 1 });
    const res = await decide(project, maintainer, a.id, 'withdraw');
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('goal_superseded');
  });
});

describe('a goal change by someone whose role dropped after the access check', () => {
  it('is refused inside the change', async () => {
    const project = await teamProject();
    const goal = await draft(project, 'Goal A');
    await expect(confirmGoal(project.id, writer.id, goal.id, 0)).rejects.toMatchObject({ status: 403 });
    await expect(withdrawGoal(project.id, writer.id, goal.id)).rejects.toMatchObject({ status: 403 });
    await expect(proposeGoalAsMember(project.id, reader.id, 'Readers only read')).rejects.toMatchObject({ status: 403 });
    await expect(confirmGoal(project.id, outsider.id, goal.id, 0)).rejects.toMatchObject({ status: 404 });
    expect((await goalsOf(project)).map((each) => each.status)).toEqual(['draft']);
  });
});
