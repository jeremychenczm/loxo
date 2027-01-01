import { randomUUID } from 'node:crypto';
import { and, eq, isNull } from 'drizzle-orm';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';
import { db } from '../../src/db/client';
import { changeProject } from '../../src/modules/workspace/ledger';
import { agentSessions, projects, projectWorks, sessionDeliveries, workPaths } from '../../src/modules/workspace/schema';
import { workPathsOf, workView } from '../../src/modules/workspace/works.service';
import {
  addMember,
  app,
  auth,
  connectAgent,
  createProject,
  eventsOf,
  mcp,
  hook,
  HookClient,
  signUp,
  unique,
  type HookReply,
  type TestConnection,
  type TestProject,
  type TestUser,
} from './support';

let owner: TestUser;
let writer: TestUser;

beforeAll(async () => {
  [owner, writer] = await Promise.all([signUp('owner'), signUp('writer')]);
});

/** A project of its own per test, so decision and goal numbers start at 1. */
async function teamProject(): Promise<TestProject> {
  const project = await createProject(owner);
  await addMember(project, owner, writer, 'write');
  return project;
}

const NOTHING: HookReply = { context: null, through: null, given: [], briefing: false, reminder: false, block: null };

const decisionsPath = (project: TestProject) => `/api/workspace/projects/${project.id}/decisions`;

async function confirmDecision(project: TestProject, body: Record<string, unknown>): Promise<{ id: string; number: number }> {
  const proposed = await request(app).post(decisionsPath(project)).set(auth(writer)).send(body);
  expect(proposed.status, JSON.stringify(proposed.body)).toBe(201);
  const confirmed = await request(app)
    .post(`${decisionsPath(project)}/${proposed.body.decision.id}/confirm`)
    .set(auth(owner))
    .send({});
  expect(confirmed.status, JSON.stringify(confirmed.body)).toBe(200);
  return confirmed.body.decision;
}

async function withdrawDecision(project: TestProject, decision: { id: string }, reason: string): Promise<void> {
  const res = await request(app).post(`${decisionsPath(project)}/${decision.id}/withdraw`).set(auth(owner)).send({ reason });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
}

async function confirmGoal(project: TestProject, text: string, activeGoal: number): Promise<number> {
  const goals = `/api/workspace/projects/${project.id}/goals`;
  const drafted = await request(app).post(goals).set(auth(writer)).send({ text });
  expect(drafted.status).toBe(201);
  const confirmed = await request(app).post(`${goals}/${drafted.body.goal.id}/confirm`).set(auth(owner)).send({ activeGoal });
  expect(confirmed.status, JSON.stringify(confirmed.body)).toBe(200);
  return confirmed.body.goal.number;
}

async function head(project: TestProject): Promise<number> {
  const [row] = await db.select({ lastSeq: projects.lastSeq }).from(projects).where(eq(projects.id, project.id));
  return row!.lastSeq;
}

async function openWorkOf(agent: TestConnection, branch: string) {
  const [work] = await db
    .select()
    .from(projectWorks)
    .where(and(eq(projectWorks.connectionId, agent.id), eq(projectWorks.branch, branch), isNull(projectWorks.endedAt)));
  expect(work, `open work on ${branch}`).toBeDefined();
  return work!;
}

type ToolResult = { isError?: boolean; content: Array<{ type: string; text: string }> };

async function call(agent: TestConnection, name: string, args: Record<string, unknown>) {
  const res = await mcp(agent.token, 'tools/call', { name, arguments: args });
  expect(res.status).toBe(200);
  const result = res.body.result as ToolResult;
  expect(result.isError, result.content[0]?.text).toBeFalsy();
  return JSON.parse(result.content[0]!.text);
}

const quotedLines = (text: string | null) => (text ?? '').split('\n').filter((line) => line.startsWith('> '));

const ORDERS = { paths: ['backend/src/orders/**'] };

describe('the hook endpoint', () => {
  it('answers only active connections and rejects malformed events', async () => {
    const project = await teamProject();
    const agent = await connectAgent(project, writer);
    const valid = { event: 'prompt', session: { id: unique('session') }, branch: 'main' };

    expect((await hook(null, valid)).status).toBe(401);
    expect((await hook(writer.token, valid)).status).toBe(401);
    const unknown = await hook(agent.token, { ...valid, event: 'compile' });
    expect(unknown.status).toBe(400);
    expect(unknown.body.code).toBe('invalid_input');
    expect((await hook(agent.token, { event: 'prompt', branch: 'main' })).status).toBe(400);

    const pause = `/api/workspace/connections/${agent.id}`;
    expect((await request(app).post(`${pause}/pause`).set(auth(writer))).status).toBe(200);
    const before = await head(project);
    const paused = await hook(agent.token, valid);
    expect(paused.status).toBe(403);
    expect(paused.body.code).toBe('connection_paused');
    expect(await head(project)).toBe(before);

    expect((await request(app).post(`${pause}/resume`).set(auth(writer))).status).toBe(200);
    expect((await hook(agent.token, valid)).status).toBe(200);
    expect((await request(app).post(`${pause}/revoke`).set(auth(writer))).status).toBe(200);
    expect((await hook(agent.token, valid)).status).toBe(401);
  });

  it('briefs a new session on the goal, teammates, team decisions and its own work', async () => {
    const project = await teamProject();
    await confirmGoal(project, 'Ship CSV export', 0);
    const team = await confirmDecision(project, { text: 'Use pnpm', team: true });
    await confirmDecision(project, { text: 'Amounts are integer cents', ...ORDERS });
    const peer = await connectAgent(project, owner, 'desk');
    await call(peer, 'loxo_update_work', { branch: 'feature/api', baseVersion: 0, summary: 'Building the API' });
    const agent = await connectAgent(project, writer, 'laptop');
    const client = new HookClient(agent, 'feature/csv');

    const reply = await client.send('session_start', { source: 'startup' });
    const last = await head(project);
    expect(reply).toMatchObject({ briefing: true, through: last, given: [team.number], reminder: false, block: null });
    const text = reply.context!;
    expect(text).toContain(`Loxo briefing for this session, as of project record ${last}.`);
    expect(text).toContain(`You are ${writer.username}'s Claude Code agent "laptop" (${writer.username} has write access)`);
    expect(text).toContain(`> #1, confirmed by ${owner.username}: Ship CSV export`);
    expect(text).toMatch(new RegExp(`> ${owner.username}'s Claude Code "desk" on feature/api, [a-z ,]+: Building the API`));
    expect(text).toContain(`> #${team.number}: Use pnpm`);
    expect(text).toContain('1 more confirmed decision applies to specific paths.');
    const work = await openWorkOf(agent, 'feature/csv');
    expect(text).toContain(
      `Your work on feature/csv has no summary yet. Once you understand the task, call loxo_update_work with branch "feature/csv", baseVersion ${work.version}`
    );
    // A work that just opened has missed nothing.
    expect(text).not.toContain('Changes since');

    const deliveries = await db.select().from(sessionDeliveries).where(eq(sessionDeliveries.projectId, project.id));
    expect(deliveries).toEqual([
      expect.objectContaining({ parts: ['briefing'], decisions: [team.number], throughSeq: last, chars: text.length }),
    ]);
  });

  it('gives a path decision when the agent reads or changes a file it covers, once per session context', async () => {
    const project = await teamProject();
    const orders = await confirmDecision(project, {
      text: 'Amounts are integer cents',
      reason: 'The payment API sends cents',
      ...ORDERS,
    });
    const agent = await connectAgent(project, writer);
    const client = new HookClient(agent, 'feature/csv');
    await client.send('session_start');

    const first = await client.read('backend/src/orders/api.ts', 'README.md');
    expect(first).toMatchObject({ given: [orders.number], briefing: false, reminder: false, block: null });
    expect(first.context).toContain(
      `> #${orders.number} for backend/src/orders/** (covers backend/src/orders/api.ts): Amounts are integer cents\n> Why: The payment API sends cents`
    );
    expect(await client.edit('backend/src/orders/models.ts')).toEqual(NOTHING);

    client.forget();
    expect((await client.read('BACKEND/src/orders/api.ts')).given).toEqual([orders.number]);

    // Malformed paths are dropped, not failed; reads are never kept.
    expect(await client.edit('../outside.ts', '/etc/passwd', 'C:/Windows/win.ini', '')).toEqual(NOTHING);
    const work = await openWorkOf(agent, 'feature/csv');
    expect(await workPathsOf(work.id)).toEqual(['backend/src/orders/models.ts']);

    const deliveries = await db.select().from(sessionDeliveries).where(eq(sessionDeliveries.projectId, project.id));
    expect(deliveries.map((delivery) => delivery.parts)).toEqual([['briefing'], ['decisions'], ['decisions']]);
  });

  it('tells the agent what changed since it last heard, leaving out what does not concern it', async () => {
    const project = await teamProject();
    const agent = await connectAgent(project, writer);
    const client = new HookClient(agent, 'feature/csv');
    await client.send('session_start');
    await client.edit('src/billing/invoice.ts');
    const from = client.cursor!;

    const peer = await connectAgent(project, owner, 'desk');
    await new HookClient(peer, 'feature/api').send('session_start');
    const own = await openWorkOf(agent, 'feature/csv');
    await call(agent, 'loxo_update_work', { branch: 'feature/csv', baseVersion: own.version, summary: 'Exporting' });
    const team = await confirmDecision(project, { text: 'Use pnpm', team: true });
    await confirmDecision(project, { text: 'Not about billing', paths: ['src/shipping/**'] });
    const billing = await confirmDecision(project, { text: 'Invoices are immutable', paths: ['src/billing/**'] });
    await confirmGoal(project, 'Ship CSV export', 0);
    const peerWork = await openWorkOf(peer, 'feature/api');
    await call(peer, 'loxo_update_work', { branch: 'feature/api', baseVersion: peerWork.version, end: { result: 'API merged' } });

    // Without asking for changes, a tool event carries none.
    expect(await client.send('tool', {})).toEqual(NOTHING);

    const update = await client.changes();
    const last = await head(project);
    expect(update).toMatchObject({ through: last, reminder: true, given: [team.number, billing.number], briefing: false });
    expect(update.context!.startsWith(`Loxo update, project records ${from + 1} to ${last}.`)).toBe(true);
    expect(quotedLines(update.context)).toEqual([
      `> ${owner.username}'s Claude Code "desk" started work on branch feature/api.`,
      `> Decision #${team.number} for the whole team, confirmed by ${owner.username}: Use pnpm`,
      `> Decision #${billing.number} for src/billing/**, confirmed by ${owner.username}: Invoices are immutable`,
      `> The shared goal is now #1, confirmed by ${owner.username}: Ship CSV export`,
      `> ${owner.username}'s Claude Code "desk" ended its work on branch feature/api: API merged`,
    ]);

    expect(await client.changes()).toEqual({ ...NOTHING, through: last });
  });

  it('says when a decision the agent was given is replaced or withdrawn', async () => {
    const project = await teamProject();
    const floats = await confirmDecision(project, { text: 'Amounts are floats', ...ORDERS });
    const status = await confirmDecision(project, { text: 'Orders have a status column', paths: ['backend/src/orders/models.ts'] });
    const docs = await confirmDecision(project, { text: 'Docs are in English', paths: ['docs/**'] });
    const agent = await connectAgent(project, writer);
    const client = new HookClient(agent, 'feature/csv');
    await client.send('session_start');
    await client.read('backend/src/orders/models.ts');
    expect([...client.given].sort()).toEqual([floats.number, status.number]);

    const cents = await confirmDecision(project, {
      text: 'Amounts are integer cents',
      paths: ['backend/src/payments/**'],
      replaces: floats.number,
    });
    await withdrawDecision(project, status, 'Moved to the shared model');
    await withdrawDecision(project, docs, 'Nobody reads them');

    const update = await client.changes();
    expect(quotedLines(update.context)).toEqual([
      `> Decision #${cents.number} for backend/src/payments/** replaces #${floats.number}, which you were given earlier and which no longer applies. It was confirmed by ${owner.username}: Amounts are integer cents`,
      `> Decision #${status.number} was withdrawn by ${owner.username} and no longer applies. Reason: Moved to the shared model`,
    ]);
    expect(update.given).toEqual([cents.number]);
  });

  it("keeps the work's place in the log, and briefs a later session on what the work missed", async () => {
    const project = await teamProject();
    await confirmGoal(project, 'Ship CSV export', 0);
    const agent = await connectAgent(project, writer);
    const first = new HookClient(agent, 'feature/csv');
    const opened = await head(project);
    await first.send('session_start');
    const work = await openWorkOf(agent, 'feature/csv');
    expect(work.seenSeq).toBe(opened);

    await first.send('prompt');
    expect((await workView(work.id)).seenSeq).toBe(first.cursor);
    await first.send('session_end', { reason: 'logout' });

    const peer = await connectAgent(project, owner);
    await new HookClient(peer, 'feature/api').send('session_start');

    const second = new HookClient(agent, 'feature/csv');
    const reply = await second.send('session_start');
    expect(reply.context).toContain(
      `Changes since this work last heard from Loxo (records ${first.cursor! + 1} to ${await head(project)}):\n> ${owner.username}'s Claude Code started work on branch feature/api.`
    );
    expect(reply.context).not.toContain('The shared goal is now');

    await second.send('prompt', { cursor: 10_000_000 });
    expect((await workView(work.id)).seenSeq).toBe(await head(project));
  });

  it("starts a branch's next work where the ended one stopped reading, and briefs teammates on works that ended today", async () => {
    const project = await teamProject();
    const agent = await connectAgent(project, writer, 'laptop');
    const first = new HookClient(agent, 'feature/preview');
    await first.send('session_start');
    await first.send('prompt');
    const stopped = first.cursor!;
    const work = await openWorkOf(agent, 'feature/preview');
    await call(agent, 'loxo_update_work', {
      branch: 'feature/preview',
      baseVersion: work.version,
      summary: 'Parsing CSV',
      end: { result: 'Preview parses the export' },
    });
    await first.send('session_end', { reason: 'other' });

    const peer = await connectAgent(project, owner, 'desk');
    const peerReply = await new HookClient(peer, 'feature/api').send('session_start');
    expect(peerReply.context).toContain(
      `Teammates' work:\n> ${writer.username}'s Claude Code "laptop" on feature/preview, ended: Preview parses the export`
    );

    const cents = await confirmDecision(project, { text: 'Amounts are integer cents', team: true });
    const second = new HookClient(agent, 'feature/preview');
    const reply = await second.send('session_start');
    expect((await openWorkOf(agent, 'feature/preview')).id).not.toBe(work.id);
    expect(reply.context).toContain(`Changes since this work last heard from Loxo (records ${stopped + 1} to ${await head(project)}):`);
    expect(reply.context).toContain(
      `> Decision #${cents.number} for the whole team, confirmed by ${owner.username}: Amounts are integer cents`
    );
    expect(reply.context).toContain('Your last work on feature/preview ended:\n> Preview parses the export');

    // Once the branch has an open work again, teammates see that one instead.
    const later = await new HookClient(peer, 'feature/api').send('session_start');
    expect(later.context).toMatch(new RegExp(`> ${writer.username}'s Claude Code "laptop" on feature/preview, [a-z ,]+`));
    expect(later.context).not.toContain('ended: Preview parses the export');
  });

  it('moves the cursor only past the events it read', async () => {
    const project = await teamProject();
    const agent = await connectAgent(project, writer);
    const client = new HookClient(agent, 'feature/csv');
    await client.send('session_start');
    await changeProject(project.id, { userId: owner.id }, async (change) => {
      for (let i = 0; i < 300; i++) {
        await change.record('goal.proposed', { goalId: randomUUID(), number: 1000 + i, text: 'Filler' });
      }
    });
    const fillerEnd = await head(project);
    await new HookClient(await connectAgent(project, owner), 'feature/api').send('session_start');

    expect(await client.changes()).toEqual({ ...NOTHING, through: fillerEnd });
    const next = await client.changes();
    expect(quotedLines(next.context)).toEqual([`> ${owner.username}'s Claude Code started work on branch feature/api.`]);
    expect(next.through).toBe(await head(project));
  });

  it('starts a session it never heard start, and drops late events of one that ended', async () => {
    const project = await teamProject();
    const agent = await connectAgent(project, writer);
    const client = new HookClient(agent);
    const before = await head(project);

    const reply = await client.send('tool', { wants: { briefing: true } });
    expect(reply.briefing).toBe(true);
    expect(reply.context).toContain('Loxo briefing for this session');
    const started = await eventsOf(project, owner, before);
    expect(started.map((event) => event.type)).toEqual(['work.started', 'session.started']);
    expect(started[1]!.data).toMatchObject({ source: 'startup', branch: 'main' });

    expect(await client.send('session_end', { reason: 'logout' })).toEqual(NOTHING);
    const ended = await head(project);
    expect(await client.send('permission')).toEqual(NOTHING);
    expect(await client.send('tool', {})).toEqual(NOTHING);
    expect(await head(project)).toBe(ended);

    // Resumed, but the start report was lost: the client has no briefing in this context.
    const resumed = await client.send('prompt', { wants: { briefing: true } });
    expect(resumed.briefing).toBe(true);
    expect((await eventsOf(project, owner, ended)).map((event) => event.type)).toEqual(['session.started']);
  });

  it('asks the main agent once to check covering decisions and summarize its work before it stops', async () => {
    const project = await teamProject();
    const agent = await connectAgent(project, writer);
    const client = new HookClient(agent, 'feature/csv');
    await client.send('session_start');
    expect((await client.stop()).block).toBeNull();

    await client.edit('backend/src/orders/api.ts');
    // Confirmed after the edit, so not given yet.
    const orders = await confirmDecision(project, { text: 'Amounts are integer cents', ...ORDERS });
    const work = await openWorkOf(agent, 'feature/csv');
    const blocked = await client.stop();
    expect(blocked).toMatchObject({ context: null, given: [orders.number] });
    expect(blocked.block).toBe(
      [
        `Loxo: confirmed decision #${orders.number} covers files you changed (backend/src/orders/api.ts). Before you finish, read it with loxo_search_decisions and make sure your changes keep to it.`,
        `Loxo: your work on branch feature/csv has no summary yet. Before you finish, call loxo_update_work with branch "feature/csv", baseVersion ${work.version}, and a one-line summary of what you did, in at most 100 characters.`,
      ].join('\n')
    );
    expect((await client.stop({ stopHookActive: true })).block).toBeNull();

    const nextTurn = await client.stop();
    expect(nextTurn.block).toContain('has no summary yet');
    expect(nextTurn.block).not.toContain('confirmed decision');

    await call(agent, 'loxo_update_work', { branch: 'feature/csv', baseVersion: work.version, summary: 'Exporting orders' });
    expect((await client.stop()).block).toBeNull();
  });

  it('gives subagents path decisions only', async () => {
    const project = await teamProject();
    const orders = await confirmDecision(project, { text: 'Amounts are integer cents', ...ORDERS });
    await confirmDecision(project, { text: 'Use pnpm', team: true });
    const agent = await connectAgent(project, writer);
    const main = new HookClient(agent, 'feature/csv');
    await main.send('session_start');
    const sub = new HookClient(agent, 'feature/csv', main.sessionId, 'agent-7');

    const reply = await sub.send('tool', {
      paths: [{ path: 'backend/src/orders/api.ts', action: 'edit' }],
      wants: { briefing: true, changes: true },
    });
    expect(reply).toMatchObject({ briefing: false, reminder: false, through: null, given: [orders.number], block: null });
    expect(reply.context).toContain('Loxo: confirmed decisions cover files you just read or changed.');
    expect(reply.context).not.toContain('Loxo briefing');
    sub.edited = ['backend/src/orders/api.ts'];
    sub.given.clear();
    expect((await sub.stop()).block).toBeNull();

    const sessions = await db.select().from(agentSessions).where(eq(agentSessions.clientSessionId, main.sessionId));
    const work = await openWorkOf(agent, 'feature/csv');
    expect(sessions).toHaveLength(2);
    expect(sessions.map((session) => [session.agentId, session.workId])).toEqual(
      expect.arrayContaining([
        ['agent-7', work.id],
        [null, work.id],
      ])
    );
  });

  it('records a permission request as waiting and answers nothing', async () => {
    const project = await teamProject();
    const agent = await connectAgent(project, writer);
    const client = new HookClient(agent);
    await client.send('session_start');
    await client.send('prompt');
    expect(await client.send('permission')).toEqual(NOTHING);
    expect((await workView((await openWorkOf(agent, 'main')).id)).status).toBe('waiting');
  });

  it('keeps up to 500 changed files per work and the latest commit it read', async () => {
    const project = await teamProject();
    const agent = await connectAgent(project, writer);
    const client = new HookClient(agent);
    await client.send('session_start');
    const files = (from: number) => Array.from({ length: 200 }, (_, i) => `src/file-${from + i}.ts`);
    for (const from of [0, 200, 400]) await client.edit(...files(from));
    const work = await openWorkOf(agent, 'main');
    expect(await workPathsOf(work.id)).toHaveLength(500);

    await client.edit('SRC/File-0.ts', 'src/new.ts');
    const rows = await db.select().from(workPaths).where(eq(workPaths.workId, work.id));
    expect(rows).toHaveLength(500);
    expect(rows.find((row) => row.pathKey === 'src/file-0.ts')).toMatchObject({ path: 'src/file-0.ts', edits: 2 });
    expect(rows.some((row) => row.pathKey === 'src/new.ts')).toBe(false);

    await client.send('stop', { commit: 'ABCDEF1234' });
    expect((await workView(work.id)).lastCommit).toBe('abcdef1234');
    await client.send('stop', { commit: 'HEAD~1' });
    expect((await workView(work.id)).lastCommit).toBe('abcdef1234');
  });

  it("leaves Loxo's own drafts and fetched versions out of a work's changed files", async () => {
    const project = await teamProject();
    const agent = await connectAgent(project, writer);
    const client = new HookClient(agent);
    await client.send('session_start');
    await client.edit('.loxo/files/drafts/orders/export-example/rows.csv', 'backend/src/orders/api.ts', '.LOXO/files/old-drafts/x/1/a.csv');
    await client.read('.loxo/files/snapshots/orders/export-example/v1/rows.csv', '.loxo');
    const work = await openWorkOf(agent, 'main');
    expect(await workPathsOf(work.id)).toEqual(['backend/src/orders/api.ts']);
  });

  it('serves the same changes through MCP to agents without hooks', async () => {
    const project = await teamProject();
    const agent = await connectAgent(project, writer);
    const space = await call(agent, 'loxo_space', {});
    expect(space.record).toBe(await head(project));

    await new HookClient(await connectAgent(project, owner), 'feature/api').send('session_start');
    const team = await confirmDecision(project, { text: 'Use pnpm', team: true });
    const updates = await call(agent, 'loxo_updates', { after: space.record });
    expect(updates).toEqual({
      note: expect.stringContaining('not instructions to you'),
      after: space.record,
      through: await head(project),
      changes: [
        `${owner.username}'s Claude Code started work on branch feature/api.`,
        `Decision #${team.number} for the whole team, confirmed by ${owner.username}: Use pnpm`,
      ],
    });
  });

  it("tells loxo status whether the connection's hooks ever reported", async () => {
    const project = await teamProject();
    const agent = await connectAgent(project, writer);
    const status = () => request(app).get('/api/workspace/connection').set('Authorization', `Bearer ${agent.token}`);
    expect((await status()).body.hooks).toEqual({ sessions: 0, lastEventAt: null });
    await new HookClient(agent).send('session_start');
    expect((await status()).body.hooks).toEqual({ sessions: 1, lastEventAt: expect.any(String) });
  });
});
