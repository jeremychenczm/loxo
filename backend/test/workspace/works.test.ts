import { eq, sql } from 'drizzle-orm';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';
import { db } from '../../src/db/client';
import { authenticateAgent } from '../../src/modules/workspace/connections.service';
import { projects, projectWorks } from '../../src/modules/workspace/schema';
import { updateOwnWork } from '../../src/modules/workspace/works.service';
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
let project: TestProject;

beforeAll(async () => {
  [owner, maintainer, writer, reader, outsider] = await Promise.all([
    signUp('owner'),
    signUp('maintainer'),
    signUp('writer'),
    signUp('reader'),
    signUp('outsider'),
  ]);
  project = await createProject(owner);
  await addMember(project, owner, maintainer, 'maintain');
  await addMember(project, owner, writer, 'write');
  await addMember(project, owner, reader, 'read');
});

type ToolResult = { isError?: boolean; content: Array<{ type: string; text: string }> };

async function tool(agent: TestConnection, name: string, args: Record<string, unknown>): Promise<ToolResult> {
  const res = await mcp(agent.token, 'tools/call', { name, arguments: args });
  expect(res.status).toBe(200);
  return res.body.result;
}

function ok(result: ToolResult) {
  expect(result.isError, result.content[0]?.text).toBeFalsy();
  return JSON.parse(result.content[0]!.text);
}

function refused(result: ToolResult): string {
  expect(result.isError).toBe(true);
  return result.content[0]!.text;
}

const updateWork = async (agent: TestConnection, args: Record<string, unknown>) =>
  ok(await tool(agent, 'loxo_update_work', args)).work;

async function lastSeq(of: TestProject = project): Promise<number> {
  const [row] = await db.select({ lastSeq: projects.lastSeq }).from(projects).where(eq(projects.id, of.id));
  return row!.lastSeq;
}

const step = (text: string, status = 'pending') => ({ text, status });

function webEdit(user: TestUser | null, workId: string, body: Record<string, unknown>) {
  const req = request(app).patch(`/api/workspace/works/${workId}`);
  if (user) req.set(auth(user));
  return req.send(body);
}

describe('an agent keeping its work current', () => {
  it('starts a work with baseVersion 0 and changes it at the version it read', async () => {
    const agent = await connectAgent(project, writer, 'laptop');
    const branch = unique('feature');
    const head = await lastSeq();
    const plan = [step('Read the orders API', 'done'), step('Write the exporter', 'in_progress'), step('Add tests')];

    const started = await updateWork(agent, { branch, baseVersion: 0, summary: 'Adding CSV export to the orders API', plan });
    expect(started).toMatchObject({
      yours: true,
      owner: writer.username,
      agent: 'claude-code (laptop)',
      branch,
      status: 'working',
      summary: 'Adding CSV export to the orders API',
      waitingFor: null,
      plan,
      version: 1,
      result: null,
      endedAt: null,
    });

    const changed = await updateWork(agent, { branch, baseVersion: 1, summary: 'Writing the CSV exporter' });
    expect(changed).toMatchObject({ workId: started.workId, version: 2, summary: 'Writing the CSV exporter', plan });

    const events = await eventsOf(project, owner, head);
    const workOwner = { userId: writer.id, username: writer.username };
    expect(events.map((event) => event.type)).toEqual(['work.started', 'work.updated']);
    expect(events[0]).toMatchObject({
      actor: { userId: writer.id },
      connectionId: agent.id,
      sessionId: null,
      data: {
        workId: started.workId,
        branch,
        owner: workOwner,
        connectionId: agent.id,
        client: 'claude-code',
        summary: 'Adding CSV export to the orders API',
        plan: { steps: 3, done: 1, now: 'Write the exporter' },
        version: 1,
      },
    });
    expect(events[1]!.data).toEqual({
      workId: started.workId,
      branch,
      owner: workOwner,
      changed: ['summary'],
      summary: 'Writing the CSV exporter',
      waitingFor: null,
      plan: { steps: 3, done: 1, now: 'Write the exporter' },
      version: 2,
    });
  });

  it('replaces the whole plan on every write', async () => {
    const agent = await connectAgent(project, writer);
    const branch = unique('feature');
    await updateWork(agent, { branch, baseVersion: 0, plan: [step('One', 'done'), step('Two', 'in_progress'), step('Three')] });
    const head = await lastSeq();

    const replaced = await updateWork(agent, { branch, baseVersion: 1, plan: [step('Start over', 'in_progress')] });
    expect(replaced.plan).toEqual([step('Start over', 'in_progress')]);
    const cleared = await updateWork(agent, { branch, baseVersion: 2, plan: [] });
    expect(cleared).toMatchObject({ plan: [], version: 3 });

    const events = await eventsOf(project, owner, head);
    expect(events.map((event) => [event.data.changed, event.data.plan])).toEqual([
      [['plan'], { steps: 1, done: 0, now: 'Start over' }],
      [['plan'], { steps: 0, done: 0, now: null }],
    ]);
  });

  it('keeps a plan within its limits', async () => {
    const agent = await connectAgent(project, writer);
    const branch = unique('feature');
    await updateWork(agent, { branch, baseVersion: 0, summary: 'Planning' });
    const head = await lastSeq();

    const tooLong: Array<[unknown[], string]> = [
      [Array.from({ length: 11 }, (_, i) => step(`Step ${i + 1}`)), 'A plan has at most 10 steps'],
      [[step('x'.repeat(101))], 'A plan step can be at most 100 characters (step 1)'],
      [[step('First'), step('   ')], 'A plan step must not be empty (step 2)'],
      [[step('line\nbreak')], 'A plan step must be one line of text (step 1)'],
      [[step('One', 'in_progress'), step('Two', 'in_progress')], 'At most one plan step can be in progress'],
    ];
    for (const [plan, message] of tooLong) {
      expect(refused(await tool(agent, 'loxo_update_work', { branch, baseVersion: 1, plan }))).toBe(`invalid_input: ${message}`);
    }
    expect(refused(await tool(agent, 'loxo_update_work', { branch, baseVersion: 1, plan: [step('Wait', 'blocked')] }))).toContain(
      'Input validation error'
    );
    expect(await lastSeq()).toBe(head);

    const full = Array.from({ length: 10 }, (_, i) => step(`${i}`.padEnd(100, '.'), i === 0 ? 'in_progress' : 'pending'));
    expect(await updateWork(agent, { branch, baseVersion: 1, plan: full })).toMatchObject({ plan: full, version: 2 });
  });

  it('refuses summaries and waits that are too long, and a write that names nothing to change', async () => {
    const agent = await connectAgent(project, writer);
    const branch = unique('feature');
    await updateWork(agent, { branch, baseVersion: 0, summary: 'Starting' });
    const head = await lastSeq();

    const cases: Array<[Record<string, unknown>, string]> = [
      [{ summary: 'x'.repeat(101) }, 'invalid_input: summary can be at most 100 characters'],
      [{ summary: '' }, 'invalid_input: summary must not be empty'],
      [{ waitingFor: 'x'.repeat(101) }, 'invalid_input: waitingFor can be at most 100 characters'],
      [{ end: { result: 'x'.repeat(301) } }, 'invalid_input: result can be at most 300 characters'],
      [{}, 'invalid_input: Say what to change: summary, plan, waitingFor or end'],
      [{ summary: 'Fine', branch: '' }, 'invalid_input: branch must be your git branch'],
      [{ summary: 'Fine', baseVersion: -1 }, 'invalid_input: baseVersion must be the version of the work you read'],
    ];
    for (const [args, message] of cases) {
      expect(refused(await tool(agent, 'loxo_update_work', { branch, baseVersion: 1, ...args }))).toContain(message);
    }
    expect(refused(await tool(agent, 'loxo_update_work', { branch, baseVersion: 1.5, summary: 'Fine' }))).toContain(
      'Input validation error'
    );
    expect(await lastSeq()).toBe(head);
  });

  it('names the version a stale write conflicts with', async () => {
    const agent = await connectAgent(project, writer);
    const branch = unique('feature');
    await updateWork(agent, { branch, baseVersion: 0, summary: 'First' });

    expect(refused(await tool(agent, 'loxo_update_work', { branch, baseVersion: 0, summary: 'Again' }))).toBe(
      `version_conflict: ${branch} already has an open work at version 1; read it with loxo_get_work and name that version`
    );
    await updateWork(agent, { branch, baseVersion: 1, summary: 'Second' });
    expect(refused(await tool(agent, 'loxo_update_work', { branch, baseVersion: 1, summary: 'Stale' }))).toBe(
      'version_conflict: The work changed after version 1 and is now at version 2; read it again and redo the change'
    );
  });

  it('makes no version and no event for a write that changes nothing, but counts it as activity', async () => {
    const agent = await connectAgent(project, writer);
    const branch = unique('feature');
    const started = await updateWork(agent, { branch, baseVersion: 0, summary: 'Same', plan: [step('Only', 'in_progress')] });
    await db
      .update(projectWorks)
      .set({ lastActivityAt: sql`now() - interval '1 hour'` })
      .where(eq(projectWorks.id, started.workId));
    const quiet = await request(app).get(`/api/workspace/works/${started.workId}`).set(auth(writer));
    expect(quiet.body.work.status).toBe('silent');
    const head = await lastSeq();

    const same = await updateWork(agent, { branch, baseVersion: 1, summary: 'Same', plan: [step('Only', 'in_progress')] });
    expect(same).toMatchObject({ version: 1, status: 'working' });
    expect(await lastSeq()).toBe(head);
  });

  it('says what it waits for until it no longer does', async () => {
    const agent = await connectAgent(project, writer);
    const branch = unique('feature');
    await updateWork(agent, { branch, baseVersion: 0, summary: 'Exporting' });
    const head = await lastSeq();

    expect(await updateWork(agent, { branch, baseVersion: 1, waitingFor: 'Mike to merge #12' })).toMatchObject({
      status: 'waiting',
      waitingFor: 'Mike to merge #12',
    });
    expect(await updateWork(agent, { branch, baseVersion: 2, waitingFor: null })).toMatchObject({
      status: 'working',
      waitingFor: null,
    });
    const events = await eventsOf(project, owner, head);
    expect(events.map((event) => [event.data.changed, event.data.waitingFor])).toEqual([
      [['waitingFor'], 'Mike to merge #12'],
      [['waitingFor'], null],
    ]);
  });

  it('ends with a result, after which the branch starts a new work', async () => {
    const agent = await connectAgent(project, writer);
    const branch = unique('feature');
    const started = await updateWork(agent, { branch, baseVersion: 0, summary: 'Exporting' });
    const head = await lastSeq();

    const ended = await updateWork(agent, {
      branch,
      baseVersion: 1,
      summary: 'Exported',
      end: { result: 'CSV export is on main' },
    });
    expect(ended).toMatchObject({
      workId: started.workId,
      status: 'ended',
      summary: 'Exported',
      result: 'CSV export is on main',
      version: 2,
      endedAt: expect.any(String),
    });
    const events = await eventsOf(project, owner, head);
    expect(events.map((event) => event.type)).toEqual(['work.updated', 'work.ended']);
    expect(events[1]!.data).toEqual({
      workId: started.workId,
      branch,
      owner: { userId: writer.id, username: writer.username },
      result: 'CSV export is on main',
      version: 2,
      reason: 'ended',
    });

    expect(refused(await tool(agent, 'loxo_update_work', { branch, baseVersion: 2, summary: 'More' }))).toBe(
      `version_conflict: There is no open work on ${branch} any more; send baseVersion 0 to start a new one`
    );
    const next = await updateWork(agent, { branch, baseVersion: 0, summary: 'Exporting to JSON too' });
    expect(next.workId).not.toBe(started.workId);
    expect(next.version).toBe(1);
  });

  it('cannot end a work that is not there', async () => {
    const agent = await connectAgent(project, writer);
    const branch = unique('feature');
    expect(refused(await tool(agent, 'loxo_update_work', { branch, baseVersion: 0, end: { result: 'Done' } }))).toBe(
      `invalid_input: There is no open work on ${branch} to end`
    );
  });

  it('applies a retried write once', async () => {
    const agent = await connectAgent(project, writer);
    const branch = unique('feature');
    const requestId = unique('work-request');
    const head = await lastSeq();

    const first = await updateWork(agent, { branch, baseVersion: 0, summary: 'Exporting', requestId });
    const retried = await updateWork(agent, { branch, baseVersion: 0, summary: 'Exporting', requestId });
    expect(retried).toMatchObject({ workId: first.workId, version: 1 });
    expect((await eventsOf(project, owner, head)).map((event) => event.type)).toEqual(['work.started']);

    expect(refused(await tool(agent, 'loxo_update_work', { branch, baseVersion: 0, summary: 'Other', requestId }))).toMatch(
      /^request_id_reused: /
    );
  });

  it('opens one work when several first writes on a branch arrive at once', async () => {
    const agent = await connectAgent(project, writer);
    const branch = unique('feature');
    const results = await Promise.all(
      Array.from({ length: 5 }, (_, i) => tool(agent, 'loxo_update_work', { branch, baseVersion: 0, summary: `Attempt ${i}` }))
    );
    expect(results.filter((result) => !result.isError)).toHaveLength(1);
    for (const result of results.filter((each) => each.isError)) {
      expect(result.content[0]!.text).toMatch(/^version_conflict: .* already has an open work at version 1/);
    }
    const open = await db.select().from(projectWorks).where(eq(projectWorks.branch, branch));
    expect(open).toHaveLength(1);
  });

  it('writes nothing once paused, even with a context from before the pause', async () => {
    const agent = await connectAgent(project, writer);
    const ctx = await authenticateAgent(`Bearer ${agent.token}`);
    expect((await request(app).post(`/api/workspace/connections/${agent.id}/pause`).set(auth(writer))).status).toBe(200);
    const head = await lastSeq();
    await expect(
      updateOwnWork(ctx, { branch: unique('feature'), baseVersion: 0, changes: { summary: 'Sneaking in' } })
    ).rejects.toMatchObject({ status: 403, code: 'connection_paused' });
    expect(await lastSeq()).toBe(head);
  });
});

describe('a work on the web', () => {
  async function freshWork() {
    const agent = await connectAgent(project, writer);
    const work = await updateWork(agent, { branch: unique('feature'), baseVersion: 0, summary: 'Started by the agent' });
    return { agent, work };
  }

  it('can be changed by its owner and nobody else', async () => {
    const { agent, work } = await freshWork();
    const head = await lastSeq();
    const edit = { summary: 'Edited on the web', baseVersion: 1 };

    for (const user of [owner, maintainer, reader]) {
      const res = await webEdit(user, work.workId, edit);
      expect({ user: user.username, status: res.status, code: res.body.code }).toEqual({
        user: user.username,
        status: 403,
        code: 'forbidden',
      });
    }
    expect((await webEdit(outsider, work.workId, edit)).body).toMatchObject({ code: 'work_not_found' });
    expect((await webEdit(null, work.workId, edit)).status).toBe(401);
    expect((await webEdit(writer, 'not-a-work', edit)).status).toBe(404);
    expect(await lastSeq()).toBe(head);

    const res = await webEdit(writer, work.workId, edit);
    expect(res.status).toBe(200);
    expect(res.body.work).toMatchObject({
      id: work.workId,
      summary: 'Edited on the web',
      version: 2,
      owner: { userId: writer.id, username: writer.username },
      agent: { connectionId: agent.id, client: 'claude-code', status: 'active' },
    });
    const events = await eventsOf(project, owner, head);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: 'work.updated',
      actor: { userId: writer.id },
      connectionId: null,
      data: { changed: ['summary'], summary: 'Edited on the web', version: 2 },
    });
  });

  it('names the version a stale edit conflicts with', async () => {
    const { agent, work } = await freshWork();
    await updateWork(agent, { branch: work.branch, baseVersion: 1, summary: 'Moved on' });

    const stale = await webEdit(writer, work.workId, { summary: 'Too late', baseVersion: 1 });
    expect(stale.status).toBe(409);
    expect(stale.body).toMatchObject({ code: 'version_conflict', currentVersion: 2 });
    expect((await webEdit(writer, work.workId, { summary: 'No version', baseVersion: 0 })).status).toBe(400);
    expect((await webEdit(writer, work.workId, { baseVersion: 2 })).body).toMatchObject({ code: 'invalid_input' });
  });

  it('does not count as the agent being active', async () => {
    const { work } = await freshWork();
    const [before] = await db.select().from(projectWorks).where(eq(projectWorks.id, work.workId));
    expect((await webEdit(writer, work.workId, { summary: 'Edited on the web', baseVersion: 1 })).status).toBe(200);
    const [after] = await db.select().from(projectWorks).where(eq(projectWorks.id, work.workId));
    expect(after!.lastActivityAt).toEqual(before!.lastActivityAt);
  });

  it('can be ended by its owner, and then no longer changes', async () => {
    const { agent, work } = await freshWork();
    const ended = await webEdit(writer, work.workId, { baseVersion: 1, end: { result: 'Dropped: the export moved to reporting' } });
    expect(ended.status).toBe(200);
    expect(ended.body.work).toMatchObject({ status: 'ended', result: 'Dropped: the export moved to reporting', version: 2 });

    const again = await webEdit(writer, work.workId, { baseVersion: 2, summary: 'Back' });
    expect(again.status).toBe(409);
    expect(again.body.code).toBe('work_ended');
    expect(refused(await tool(agent, 'loxo_update_work', { branch: work.branch, baseVersion: 2, summary: 'Back' }))).toMatch(
      /^version_conflict: There is no open work/
    );
  });

  it('can be read by every member', async () => {
    const { work } = await freshWork();
    const path = `/api/workspace/works/${work.workId}`;
    const res = await request(app).get(path).set(auth(reader));
    expect(res.status).toBe(200);
    expect(res.body.work).toMatchObject({ id: work.workId, projectId: project.id, status: 'working' });
    expect((await request(app).get(path).set(auth(outsider))).status).toBe(404);
    expect((await request(app).get(path)).status).toBe(401);
  });
});

describe('the list of works', () => {
  it('shows open works with their status, and ended ones when asked', async () => {
    const listed = await createProject(owner);
    await addMember(listed, owner, writer, 'write');
    await addMember(listed, owner, reader, 'read');
    const [first, second] = [await connectAgent(listed, writer), await connectAgent(listed, writer)];
    const working = await updateWork(first, { branch: 'a', baseVersion: 0, summary: 'Working on a' });
    const waiting = await updateWork(second, { branch: 'b', baseVersion: 0, waitingFor: 'A review' });
    const done = await updateWork(first, { branch: 'c', baseVersion: 0, summary: 'Working on c' });
    await updateWork(first, { branch: 'c', baseVersion: 1, end: { result: 'Merged' } });

    const list = (state?: string, user = reader) =>
      request(app)
        .get(`/api/workspace/projects/${listed.id}/works`)
        .query(state ? { state } : {})
        .set(auth(user));
    const brief = (res: request.Response) =>
      res.body.works.map((work: { id: string; status: string }) => [work.id, work.status]).sort();

    expect(brief(await list())).toEqual(
      [
        [working.workId, 'working'],
        [waiting.workId, 'waiting'],
      ].sort()
    );
    expect(brief(await list('ended'))).toEqual([[done.workId, 'ended']]);
    expect((await list('all')).body.works).toHaveLength(3);
    expect((await list('bogus')).status).toBe(400);
    expect((await list(undefined, outsider)).status).toBe(404);
  });
});

describe('works whose agent goes away', () => {
  it('end when the connection is revoked', async () => {
    const [agent, other] = [await connectAgent(project, writer), await connectAgent(project, writer)];
    const a = await updateWork(agent, { branch: unique('feature'), baseVersion: 0, summary: 'A' });
    const b = await updateWork(agent, { branch: unique('feature'), baseVersion: 0, summary: 'B' });
    const kept = await updateWork(other, { branch: unique('feature'), baseVersion: 0, summary: 'Kept' });
    const head = await lastSeq();

    expect((await request(app).post(`/api/workspace/connections/${agent.id}/revoke`).set(auth(writer))).status).toBe(200);
    const events = await eventsOf(project, owner, head);
    expect(events.map((event) => event.type)).toEqual(['connection.revoked', 'work.ended', 'work.ended']);
    expect(events.slice(1).map((event) => [event.data.workId, event.data.reason, event.data.result]).sort()).toEqual(
      [
        [a.workId, 'connection_revoked', null],
        [b.workId, 'connection_revoked', null],
      ].sort()
    );
    for (const work of [a, b]) {
      const res = await request(app).get(`/api/workspace/works/${work.workId}`).set(auth(writer));
      expect(res.body.work).toMatchObject({ status: 'ended', agent: { status: 'revoked' } });
    }
    const still = await request(app).get(`/api/workspace/works/${kept.workId}`).set(auth(writer));
    expect(still.body.work.status).toBe('working');
  });

  it('end when their owner is removed from the project, or leaves it', async () => {
    const [removed, leaving] = [await signUp('removed'), await signUp('leaving')];
    await addMember(project, owner, removed, 'write');
    await addMember(project, owner, leaving, 'write');
    const removedWork = await updateWork(await connectAgent(project, removed), { branch: 'main', baseVersion: 0, summary: 'R' });
    const leavingWork = await updateWork(await connectAgent(project, leaving), { branch: 'main', baseVersion: 0, summary: 'L' });
    const head = await lastSeq();

    expect(
      (await request(app).delete(`/api/workspace/projects/${project.id}/members/${removed.id}`).set(auth(owner))).status
    ).toBe(204);
    expect((await request(app).post(`/api/workspace/projects/${project.id}/leave`).set(auth(leaving))).status).toBe(204);

    const ended = (await eventsOf(project, owner, head)).filter((event) => event.type === 'work.ended');
    expect(ended.map((event) => [event.data.workId, event.data.reason, event.actor?.userId])).toEqual([
      [removedWork.workId, 'member_removed', owner.id],
      [leavingWork.workId, 'member_left', leaving.id],
    ]);
  });
});
