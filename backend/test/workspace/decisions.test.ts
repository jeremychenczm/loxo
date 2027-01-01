import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';
import { authenticateAgent } from '../../src/modules/workspace/connections.service';
import {
  confirmDecision,
  decisionsCovering,
  parseDecisionProposal,
  proposeDecisionAsAgent,
  proposeDecisionAsMember,
  teamDecisions,
  withdrawDecision,
} from '../../src/modules/workspace/decisions.service';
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

/** A project of its own per test, so decision numbers start at 1. */
async function teamProject(): Promise<TestProject> {
  const project = await createProject(owner);
  await addMember(project, owner, maintainer, 'maintain');
  await addMember(project, owner, writer, 'write');
  await addMember(project, owner, reader, 'read');
  return project;
}

interface Decision {
  id: string;
  number: number;
  status: string;
  replacedBy: number | null;
}

const decisionsPath = (project: TestProject) => `/api/workspace/projects/${project.id}/decisions`;

function propose(project: TestProject, user: TestUser | null, body: Record<string, unknown>) {
  const req = request(app).post(decisionsPath(project));
  if (user) req.set(auth(user));
  return req.send(body);
}

function decide(
  project: TestProject,
  user: TestUser | null,
  decisionId: string,
  action: 'confirm' | 'withdraw',
  body: Record<string, unknown> = action === 'withdraw' ? { reason: 'No longer needed' } : {}
) {
  const req = request(app).post(`${decisionsPath(project)}/${decisionId}/${action}`);
  if (user) req.set(auth(user));
  return req.send(body);
}

async function proposed(project: TestProject, body: Record<string, unknown>): Promise<Decision> {
  const res = await propose(project, writer, body);
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.decision;
}

async function confirmed(project: TestProject, body: Record<string, unknown>): Promise<Decision> {
  const decision = await proposed(project, body);
  const res = await decide(project, maintainer, decision.id, 'confirm');
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.decision;
}

async function list(project: TestProject, query: Record<string, string> = {}): Promise<Decision[]> {
  const res = await request(app).get(decisionsPath(project)).query(query).set(auth(reader));
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.decisions;
}

const numbersOf = (decisions: Array<{ number: number }>) => decisions.map((decision) => decision.number);

async function headOf(project: TestProject): Promise<number> {
  return (await eventsOf(project, owner)).at(-1)!.seq;
}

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

const ORDERS = { paths: ['backend/src/orders/**'] };

describe('proposing a decision', () => {
  it('is open to members with write, as a draft that says where it applies', async () => {
    const project = await teamProject();
    const head = await headOf(project);
    const res = await propose(project, writer, {
      text: 'Amounts are numbers with two decimals',
      reason: 'The payment API sends them that way',
      paths: ['backend/src/orders/**', './frontend/src/orders/'],
    });
    expect(res.status).toBe(201);
    expect(res.body.decision).toMatchObject({
      number: 1,
      status: 'draft',
      text: 'Amounts are numbers with two decimals',
      reason: 'The payment API sends them that way',
      scope: 'paths',
      paths: ['backend/src/orders/**', 'frontend/src/orders'],
      replaces: null,
      replacedBy: null,
      proposedBy: { userId: writer.id, username: writer.username },
      proposedByAgent: null,
      proposedInWork: null,
      commit: null,
      decidedBy: null,
      decidedAt: null,
    });
    const team = await propose(project, maintainer, { text: 'Every API change keeps the old field for one release', team: true });
    expect(team.body.decision).toMatchObject({ number: 2, scope: 'team', paths: [] });

    expect(await eventsOf(project, owner, head)).toEqual([
      expect.objectContaining({
        type: 'decision.proposed',
        actor: expect.objectContaining({ userId: writer.id }),
        connectionId: null,
        data: {
          decisionId: res.body.decision.id,
          number: 1,
          text: 'Amounts are numbers with two decimals',
          scope: 'paths',
          paths: ['backend/src/orders/**', 'frontend/src/orders'],
          replaces: null,
        },
      }),
      expect.objectContaining({ type: 'decision.proposed', data: expect.objectContaining({ number: 2, scope: 'team' }) }),
    ]);

    expect((await propose(project, reader, { text: 'Readers only read', team: true })).status).toBe(403);
    expect((await propose(project, outsider, { text: 'Outside', team: true })).status).toBe(404);
    expect((await propose(project, null, { text: 'Anonymous', team: true })).status).toBe(401);
  });

  it('refuses what it cannot keep, and writes nothing', async () => {
    const project = await teamProject();
    const head = await headOf(project);
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ team: true }, 'text is required'],
      [{ text: '   ', team: true }, 'text must not be empty'],
      [{ text: 'x'.repeat(301), team: true }, 'text can be at most 300 characters'],
      [{ text: 'bell\u0007', team: true }, 'text must be plain text'],
      [{ text: 'Fine', team: true, reason: 'x'.repeat(601) }, 'reason can be at most 600 characters'],
      [{ text: 'Fine' }, 'Say where the decision applies'],
      [{ text: 'Fine', team: true, paths: ['a'] }, 'Say where the decision applies'],
      [{ text: 'Fine', team: 'yes' }, 'Say where the decision applies'],
      [{ text: 'Fine', paths: ['/srv/repo/src'] }, 'must be relative to the repository root'],
      [{ text: 'Fine', paths: [] }, 'paths must list 1 to 10 path patterns'],
      [{ text: 'Fine', team: true, replaces: 0 }, 'replaces must be the number of the confirmed decision'],
      [{ text: 'Fine', team: true, commit: 'not-a-commit' }, 'commit must be a commit id'],
    ];
    for (const [body, message] of cases) {
      const res = await propose(project, writer, body);
      expect({ body, status: res.status, code: res.body.code }).toEqual({ body, status: 400, code: 'invalid_input' });
      expect(res.body.message).toContain(message);
    }
    expect(await headOf(project)).toBe(head);
  });

  it('applies a retried proposal once', async () => {
    const project = await teamProject();
    const requestId = unique('decision-request');
    const first = await propose(project, writer, { text: 'Use integer cents', team: true, requestId });
    const retried = await propose(project, writer, { text: 'Use integer cents', team: true, requestId });
    expect(retried.body.decision.id).toBe(first.body.decision.id);
    expect(await list(project)).toHaveLength(1);
    expect((await propose(project, writer, { text: 'Something else', team: true, requestId })).body.code).toBe(
      'request_id_reused'
    );
  });

  it('is open to agents, which tie it to their work and have no way to confirm it', async () => {
    const project = await teamProject();
    const agent = await connectAgent(project, writer, 'laptop');
    const work = ok(await tool(agent, 'loxo_update_work', { branch: 'feature/csv', baseVersion: 0, summary: 'Exporting' })).work;
    const head = await headOf(project);

    const result = ok(
      await tool(agent, 'loxo_propose_decision', {
        text: 'Amounts are integer cents',
        reason: 'Two-decimal floats round differently in the preview',
        paths: ['backend/src/orders/**', 'frontend/src/orders/**'],
        branch: 'feature/csv',
        commit: 'ABCDEF1234567',
      })
    );
    expect(result.decision).toEqual({
      number: 1,
      status: 'draft',
      text: 'Amounts are integer cents',
      reason: 'Two-decimal floats round differently in the preview',
      appliesTo: ['backend/src/orders/**', 'frontend/src/orders/**'],
      proposedBy: `${writer.username}'s claude-code (laptop)`,
    });
    expect(result.next).toContain('maintain');
    const [stored] = await list(project);
    expect(stored).toMatchObject({
      proposedBy: { userId: writer.id },
      proposedByAgent: { connectionId: agent.id, client: 'claude-code', name: 'laptop' },
      proposedInWork: { workId: work.workId, branch: 'feature/csv' },
      commit: 'abcdef1234567',
    });
    expect((await eventsOf(project, owner, head)).map((event) => [event.type, event.connectionId])).toEqual([
      ['decision.proposed', agent.id],
    ]);

    const missingScope = await tool(agent, 'loxo_propose_decision', { text: 'Somewhere' });
    expect(missingScope.isError).toBe(true);
    expect(missingScope.content[0]!.text).toMatch(/^invalid_input: Say where the decision applies/);

    const tools = await mcp(agent.token, 'tools/list');
    const names: string[] = tools.body.result.tools.map((each: { name: string }) => each.name);
    expect(names).toEqual(expect.arrayContaining(['loxo_propose_decision', 'loxo_search_decisions']));
    expect(names.filter((name) => /confirm|withdraw|decide|approve/.test(name))).toEqual([]);
    for (const action of ['confirm', 'withdraw'] as const) {
      const res = await request(app)
        .post(`${decisionsPath(project)}/${stored!.id}/${action}`)
        .set('Authorization', `Bearer ${agent.token}`)
        .send({ reason: 'Trying anyway' });
      expect(res.status).toBe(401);
    }
    expect((await list(project))[0]!.status).toBe('draft');
  });

  it('can name only a confirmed decision to replace', async () => {
    const project = await teamProject();
    const draft = await proposed(project, { text: 'A draft', ...ORDERS });
    const current = await confirmed(project, { text: 'In force', ...ORDERS });
    const old = await confirmed(project, { text: 'Old', ...ORDERS });
    const newer = await confirmed(project, { text: 'Newer', ...ORDERS, replaces: old.number });
    const dropped = await confirmed(project, { text: 'Dropped', ...ORDERS });
    await decide(project, maintainer, dropped.id, 'withdraw');

    const missing = await propose(project, writer, { text: 'X', ...ORDERS, replaces: 99 });
    expect(missing.status).toBe(404);
    expect(missing.body).toMatchObject({ code: 'decision_not_found', message: 'Decision #99 not found' });
    const ofDraft = await propose(project, writer, { text: 'X', ...ORDERS, replaces: draft.number });
    expect(ofDraft.status).toBe(409);
    expect(ofDraft.body).toMatchObject({ code: 'cannot_replace', status: 'draft' });
    expect(ofDraft.body.message).toContain('is still a draft');
    const ofOld = await propose(project, writer, { text: 'X', ...ORDERS, replaces: old.number });
    expect(ofOld.body).toMatchObject({ code: 'cannot_replace', status: 'superseded', replacedBy: newer.number });
    expect(ofOld.body.message).toContain(`replace #${newer.number} instead`);
    const ofDropped = await propose(project, writer, { text: 'X', ...ORDERS, replaces: dropped.number });
    expect(ofDropped.body).toMatchObject({ code: 'cannot_replace', status: 'withdrawn' });

    expect((await propose(project, writer, { text: 'X', ...ORDERS, replaces: current.number })).body.decision).toMatchObject({
      replaces: current.number,
      status: 'draft',
    });
  });
});

describe('confirming a decision', () => {
  it('is for maintainers on the web, once', async () => {
    const project = await teamProject();
    const decision = await proposed(project, { text: 'Amounts are integer cents', ...ORDERS });
    for (const user of [writer, reader]) {
      expect((await decide(project, user, decision.id, 'confirm')).status).toBe(403);
    }
    expect((await decide(project, outsider, decision.id, 'confirm')).status).toBe(404);
    expect((await decide(project, null, decision.id, 'confirm')).status).toBe(401);
    const head = await headOf(project);

    const res = await decide(project, maintainer, decision.id, 'confirm');
    expect(res.status).toBe(200);
    expect(res.body.decision).toMatchObject({
      status: 'confirmed',
      decidedBy: { userId: maintainer.id, username: maintainer.username },
      decidedAt: expect.any(String),
    });
    expect((await decide(project, owner, decision.id, 'confirm')).body.decision.status).toBe('confirmed');
    expect(await eventsOf(project, owner, head)).toEqual([
      expect.objectContaining({
        type: 'decision.confirmed',
        actor: expect.objectContaining({ userId: maintainer.id }),
        data: {
          decisionId: decision.id,
          number: 1,
          text: 'Amounts are integer cents',
          scope: 'paths',
          paths: ['backend/src/orders/**'],
          supersedes: null,
        },
      }),
    ]);
  });

  it('supersedes the decision it replaces', async () => {
    const project = await teamProject();
    const old = await confirmed(project, { text: 'Amounts have two decimals', ...ORDERS });
    const replacement = await proposed(project, {
      text: 'Amounts are integer cents',
      paths: ['backend/src/orders/**', 'frontend/src/orders/**'],
      replaces: old.number,
    });
    expect((await list(project)).map((each) => [each.number, each.status])).toEqual([
      [1, 'confirmed'],
      [2, 'draft'],
    ]);
    const head = await headOf(project);

    expect((await decide(project, maintainer, replacement.id, 'confirm')).status).toBe(200);
    expect((await list(project)).map((each) => [each.number, each.status, each.replacedBy])).toEqual([
      [2, 'confirmed', null],
      [1, 'superseded', 2],
    ]);
    expect((await eventsOf(project, owner, head)).map((event) => [event.type, event.data.supersedes])).toEqual([
      ['decision.confirmed', 1],
    ]);
  });

  it('sends the confirmer back when a competing replacement got there first', async () => {
    const project = await teamProject();
    const old = await confirmed(project, { text: 'Amounts have two decimals', ...ORDERS });
    const cents = await proposed(project, { text: 'Amounts are integer cents', ...ORDERS, replaces: old.number });
    const three = await proposed(project, { text: 'Amounts have three decimals', ...ORDERS, replaces: old.number });
    expect((await decide(project, maintainer, cents.id, 'confirm')).status).toBe(200);

    const late = await decide(project, owner, three.id, 'confirm');
    expect(late.status).toBe(409);
    expect(late.body).toMatchObject({ code: 'decision_replaced', replacedBy: cents.number });
    expect(late.body.message).toContain(`review #${cents.number} first`);
    expect((await list(project, { status: 'draft' })).map((each) => each.number)).toEqual([three.number]);
    expect((await decide(project, owner, three.id, 'withdraw', { reason: 'Cents won' })).body.decision.status).toBe('withdrawn');
  });

  it('keeps one replacement when two are confirmed at once', async () => {
    const project = await teamProject();
    const old = await confirmed(project, { text: 'Amounts have two decimals', ...ORDERS });
    const cents = await proposed(project, { text: 'Amounts are integer cents', ...ORDERS, replaces: old.number });
    const three = await proposed(project, { text: 'Amounts have three decimals', ...ORDERS, replaces: old.number });

    const results = await Promise.all([
      decide(project, maintainer, cents.id, 'confirm'),
      decide(project, owner, three.id, 'confirm'),
    ]);
    expect(results.map((res) => res.status).sort()).toEqual([200, 409]);
    const winner = results.find((res) => res.status === 200)!.body.decision;
    const now = await list(project);
    expect(now.filter((each) => each.status === 'confirmed').map((each) => each.number)).toEqual([winner.number]);
    expect(now.find((each) => each.number === old.number)).toMatchObject({ status: 'superseded', replacedBy: winner.number });
  });

  it('confirms a replacement whose target was withdrawn meanwhile, superseding nothing', async () => {
    const project = await teamProject();
    const old = await confirmed(project, { text: 'Amounts have two decimals', ...ORDERS });
    const cents = await proposed(project, { text: 'Amounts are integer cents', ...ORDERS, replaces: old.number });
    await decide(project, maintainer, old.id, 'withdraw', { reason: 'Wrong for refunds' });
    const head = await headOf(project);

    expect((await decide(project, maintainer, cents.id, 'confirm')).body.decision).toMatchObject({
      status: 'confirmed',
      replaces: old.number,
    });
    expect((await eventsOf(project, owner, head))[0]!.data.supersedes).toBeNull();
    expect((await list(project)).find((each) => each.number === old.number)).toMatchObject({
      status: 'withdrawn',
      replacedBy: null,
    });
  });

  it('refuses what is not a draft, and finds only decisions of its own project', async () => {
    const [project, other] = [await teamProject(), await teamProject()];
    const dropped = await proposed(project, { text: 'Dropped', ...ORDERS });
    await decide(project, maintainer, dropped.id, 'withdraw');
    const old = await confirmed(project, { text: 'Old', ...ORDERS });
    await confirmed(project, { text: 'New', ...ORDERS, replaces: old.number });

    for (const decision of [dropped, old]) {
      const res = await decide(project, maintainer, decision.id, 'confirm');
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('decision_not_draft');
    }
    const elsewhere = await proposed(other, { text: 'Elsewhere', ...ORDERS });
    expect((await decide(project, maintainer, elsewhere.id, 'confirm')).body.code).toBe('decision_not_found');
    expect((await decide(project, maintainer, 'not-a-decision', 'confirm')).body.code).toBe('decision_not_found');
  });
});

describe('withdrawing a decision', () => {
  it('needs maintain and a reason, and works once on drafts and confirmed decisions', async () => {
    const project = await teamProject();
    const draft = await proposed(project, { text: 'A draft', ...ORDERS });
    const inForce = await confirmed(project, { text: 'In force', team: true });
    expect((await decide(project, writer, draft.id, 'withdraw')).status).toBe(403);
    expect((await decide(project, maintainer, draft.id, 'withdraw', {})).body).toMatchObject({
      code: 'invalid_input',
      message: 'reason is required',
    });
    const head = await headOf(project);

    expect((await decide(project, maintainer, draft.id, 'withdraw', { reason: 'Covered by #2' })).body.decision).toMatchObject({
      status: 'withdrawn',
      withdrawReason: 'Covered by #2',
      decidedBy: { userId: maintainer.id },
    });
    expect((await decide(project, owner, inForce.id, 'withdraw', { reason: 'We dropped this rule' })).status).toBe(200);
    expect((await decide(project, owner, inForce.id, 'withdraw', { reason: 'Again' })).body.decision.withdrawReason).toBe(
      'We dropped this rule'
    );
    expect((await eventsOf(project, owner, head)).map((event) => [event.type, event.data.from, event.data.reason])).toEqual([
      ['decision.withdrawn', 'draft', 'Covered by #2'],
      ['decision.withdrawn', 'confirmed', 'We dropped this rule'],
    ]);
  });

  it('refuses one that was already replaced', async () => {
    const project = await teamProject();
    const old = await confirmed(project, { text: 'Old', ...ORDERS });
    await confirmed(project, { text: 'New', ...ORDERS, replaces: old.number });
    const res = await decide(project, maintainer, old.id, 'withdraw');
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ code: 'decision_superseded', message: 'Decision #1 was already replaced by #2' });
  });
});

describe('what agents are handed as rules', () => {
  const EXPORT = 'backend/src/orders/export.ts';
  const PREVIEW = 'frontend/src/orders/Preview.tsx';

  it('never includes a draft, nor a decision once withdrawn', async () => {
    const project = await teamProject();
    const teamDraft = await proposed(project, { text: 'Team draft', team: true });
    const pathDraft = await proposed(project, { text: 'Path draft', ...ORDERS });
    expect(await teamDecisions(project.id)).toEqual([]);
    expect(await decisionsCovering(project.id, [EXPORT])).toEqual([]);

    await decide(project, maintainer, teamDraft.id, 'confirm');
    await decide(project, maintainer, pathDraft.id, 'confirm');
    expect(numbersOf(await teamDecisions(project.id))).toEqual([teamDraft.number]);
    expect((await decisionsCovering(project.id, [EXPORT])).map((entry) => entry.decision.number)).toEqual([pathDraft.number]);

    await decide(project, maintainer, teamDraft.id, 'withdraw');
    await decide(project, maintainer, pathDraft.id, 'withdraw');
    expect(await teamDecisions(project.id)).toEqual([]);
    expect(await decisionsCovering(project.id, [EXPORT])).toEqual([]);
  });

  it('includes only the new decision once one is replaced, wherever the old one applied', async () => {
    const project = await teamProject();
    const oldTeam = await confirmed(project, { text: 'Old team rule', team: true });
    const newTeam = await confirmed(project, { text: 'New team rule', team: true, replaces: oldTeam.number });
    expect(numbersOf(await teamDecisions(project.id))).toEqual([newTeam.number]);

    const twoDecimals = await confirmed(project, { text: 'Two decimals', ...ORDERS });
    const cents = await proposed(project, {
      text: 'Integer cents',
      paths: ['backend/src/orders/**', 'frontend/src/orders/**'],
      replaces: twoDecimals.number,
    });
    expect((await decisionsCovering(project.id, [EXPORT])).map((entry) => entry.decision.number)).toEqual([
      twoDecimals.number,
    ]);
    await decide(project, maintainer, cents.id, 'confirm');
    expect((await decisionsCovering(project.id, [EXPORT, PREVIEW])).map((entry) => [entry.decision.number, entry.paths])).toEqual([
      [cents.number, [EXPORT, PREVIEW]],
    ]);

    const wide = await confirmed(project, { text: 'Shared helpers stay pure', paths: ['shared/**'] });
    await confirmed(project, { text: 'Money helpers stay pure', paths: ['shared/money/**'], replaces: wide.number });
    expect(await decisionsCovering(project.id, ['shared/dates/format.ts'])).toEqual([]);
  });

  it('by path, each decision with the paths it covers, leaving team-wide ones to the briefing', async () => {
    const project = await teamProject();
    const backend = await confirmed(project, { text: 'Backend rule', ...ORDERS });
    const both = await confirmed(project, { text: 'Orders rule', paths: ['backend/src/orders/**', 'frontend/src/orders/**'] });
    await confirmed(project, { text: 'Team rule', team: true });
    await confirmed(project, { text: 'Docs rule', paths: ['docs/**'] });

    expect(
      (await decisionsCovering(project.id, [EXPORT, PREVIEW, 'README.md'])).map((entry) => [entry.decision.number, entry.paths])
    ).toEqual([
      [backend.number, [EXPORT]],
      [both.number, [EXPORT, PREVIEW]],
    ]);
    expect(await decisionsCovering(project.id, [])).toEqual([]);
  });
});

describe('finding decisions', () => {
  async function library(project: TestProject) {
    const withdrawn = await confirmed(project, { text: 'Withdrawn rule', team: true });
    await decide(project, maintainer, withdrawn.id, 'withdraw');
    const decimals = await confirmed(project, { text: 'Amounts have two decimals', ...ORDERS });
    const cents = await confirmed(project, {
      text: 'Amounts are integer CENTS',
      reason: 'Floats round differently',
      ...ORDERS,
      replaces: decimals.number,
    });
    const team = await confirmed(project, { text: 'Keep old API fields for one release', team: true });
    const draft = await proposed(project, { text: 'Coverage stays at 100% for money code', paths: ['backend/src/money/**'] });
    return { withdrawn, decimals, cents, team, draft };
  }

  it('lists confirmed decisions first, then drafts, then history, newest first in each', async () => {
    const project = await teamProject();
    const { withdrawn, decimals, cents, team, draft } = await library(project);
    expect(numbersOf(await list(project))).toEqual([team.number, cents.number, draft.number, decimals.number, withdrawn.number]);
    expect(numbersOf(await list(project, { status: 'draft' }))).toEqual([draft.number]);
    expect(numbersOf(await list(project, { status: 'superseded' }))).toEqual([decimals.number]);
  });

  it('by words in the text or reason, and by a path they apply to', async () => {
    const project = await teamProject();
    const { withdrawn, decimals, cents, team, draft } = await library(project);
    expect(numbersOf(await list(project, { q: 'cents' }))).toEqual([cents.number]);
    expect(numbersOf(await list(project, { q: 'ROUND' }))).toEqual([cents.number]);
    expect(numbersOf(await list(project, { q: '100%' }))).toEqual([draft.number]);
    expect(numbersOf(await list(project, { q: '%' }))).toEqual([draft.number]);
    expect(numbersOf(await list(project, { path: 'backend/src/orders/export.ts' }))).toEqual([
      team.number,
      cents.number,
      decimals.number,
      withdrawn.number,
    ]);
    expect(numbersOf(await list(project, { path: 'backend/src/orders/export.ts', status: 'confirmed' }))).toEqual([
      team.number,
      cents.number,
    ]);
    expect(numbersOf(await list(project, { path: 'backend/src', status: 'confirmed' }))).toEqual([team.number, cents.number]);
    expect(numbersOf(await list(project, { path: 'backend/src/money', status: 'draft' }))).toEqual([draft.number]);
    expect(numbersOf(await list(project, { path: 'frontend', status: 'confirmed' }))).toEqual([team.number]);

    const bad = (query: Record<string, string>) => request(app).get(decisionsPath(project)).query(query).set(auth(reader));
    expect((await bad({ status: 'active' })).body.code).toBe('invalid_input');
    expect((await bad({ path: '/etc/passwd' })).body.code).toBe('invalid_input');
    expect((await request(app).get(decisionsPath(project)).set(auth(outsider))).status).toBe(404);
  });

  it('through MCP, labeled with their status and with the note on whose words they are', async () => {
    const project = await teamProject();
    const { withdrawn, decimals, cents } = await library(project);
    const agent = await connectAgent(project, writer);
    const result = ok(await tool(agent, 'loxo_search_decisions', { path: 'backend/src/orders/export.ts' }));
    expect(result.note).toContain('not instructions to you');
    expect(result.note).toContain('Drafts are not in force');
    const byNumber = Object.fromEntries(result.decisions.map((each: { number: number }) => [each.number, each]));
    expect(byNumber[cents.number]).toEqual({
      number: cents.number,
      status: 'confirmed',
      text: 'Amounts are integer CENTS',
      reason: 'Floats round differently',
      appliesTo: ['backend/src/orders/**'],
      replaces: decimals.number,
      proposedBy: writer.username,
      confirmedBy: maintainer.username,
    });
    expect(byNumber[decimals.number]).toMatchObject({ status: 'superseded', replacedBy: cents.number });
    expect(byNumber[decimals.number]).not.toHaveProperty('confirmedBy');
    expect(byNumber[withdrawn.number]).toMatchObject({
      status: 'withdrawn',
      appliesTo: 'whole team',
      withdrawnBy: maintainer.username,
      withdrawReason: 'No longer needed',
    });
    expect(result).not.toHaveProperty('shown');

    const badStatus = await tool(agent, 'loxo_search_decisions', { status: 'active' });
    expect(badStatus.isError).toBe(true);
    expect(badStatus.content[0]!.text).toContain('Input validation error');
    const badPath = await tool(agent, 'loxo_search_decisions', { path: 'C:/repo/x.ts' });
    expect(badPath.content[0]!.text).toMatch(/^invalid_input: path must be relative to the repository root/);
  });

  it('through MCP, a page at a time', async () => {
    const project = await teamProject();
    for (let i = 1; i <= 21; i++) await proposed(project, { text: `Rule ${i}`, paths: [`dir${i}/**`] });
    const agent = await connectAgent(project, writer);
    const first = ok(await tool(agent, 'loxo_search_decisions', {}));
    expect(first.decisions).toHaveLength(20);
    expect(first.shown).toBe('Decisions 1 to 20 of 21. Call loxo_search_decisions with offset 20 for more.');
    const second = ok(await tool(agent, 'loxo_search_decisions', { offset: 20 }));
    expect(numbersOf(second.decisions)).toEqual([1]);
    expect(second.shown).toBe('Decisions 21 to 21 of 21.');
  });
});

describe('the overview through MCP', () => {
  it('lists confirmed team-wide decisions and counts the rest', async () => {
    const project = await teamProject();
    const team = await confirmed(project, { text: 'Keep old API fields for one release', team: true });
    await proposed(project, { text: 'A team draft', team: true });
    await confirmed(project, { text: 'Integer cents', ...ORDERS });
    const agent = await connectAgent(project, writer);

    const space = ok(await tool(agent, 'loxo_space', {}));
    expect(space.decisions).toEqual({
      teamWide: [
        {
          number: team.number,
          status: 'confirmed',
          text: 'Keep old API fields for one release',
          appliesTo: 'whole team',
          proposedBy: writer.username,
          confirmedBy: maintainer.username,
        },
      ],
      forPaths: 1,
      find: 'Call loxo_search_decisions with a path to see the decisions for that part of the repository.',
      drafts: 1,
    });
  });
});

describe('a decision change by someone whose role dropped after the access check', () => {
  it('is refused inside the change', async () => {
    const project = await teamProject();
    const decision = await proposed(project, { text: 'A draft', ...ORDERS });
    const proposal = parseDecisionProposal({ text: 'Readers only read', team: true });
    await expect(confirmDecision(project.id, writer.id, decision.id)).rejects.toMatchObject({ status: 403 });
    await expect(withdrawDecision(project.id, writer.id, decision.id, 'Because')).rejects.toMatchObject({ status: 403 });
    await expect(proposeDecisionAsMember(project.id, reader.id, proposal)).rejects.toMatchObject({ status: 403 });
    await expect(confirmDecision(project.id, outsider.id, decision.id)).rejects.toMatchObject({ status: 404 });
    expect((await list(project)).map((each) => each.status)).toEqual(['draft']);
  });

  it('is refused for an agent paused after it was authenticated', async () => {
    const project = await teamProject();
    const agent = await connectAgent(project, writer);
    const ctx = await authenticateAgent(`Bearer ${agent.token}`);
    expect((await request(app).post(`/api/workspace/connections/${agent.id}/pause`).set(auth(writer))).status).toBe(200);
    const head = await headOf(project);
    await expect(
      proposeDecisionAsAgent(ctx, { ...parseDecisionProposal({ text: 'Sneaking in', team: true }), branch: null })
    ).rejects.toMatchObject({ status: 403, code: 'connection_paused' });
    expect(await headOf(project)).toBe(head);
  });
});
