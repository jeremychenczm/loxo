import { createHash } from 'node:crypto';
import { asc, eq } from 'drizzle-orm';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';
import { db } from '../../src/db/client';
import {
  deliveryOf,
  type Delivery,
  type DeliveryInput,
  type ItemOffer,
  type PendingReason,
} from '../../src/modules/workspace/deliveries.service';
import { agentSessions, sessionDeliveries } from '../../src/modules/workspace/schema';
import {
  addMember,
  app,
  auth,
  connectAgent,
  createProject,
  HookClient,
  INITIALIZE_PARAMS,
  mcp,
  signUp,
  unique,
  type TestConnection,
  type TestProject,
  type TestUser,
} from './support';

let owner: TestUser;
let writer: TestUser;

beforeAll(async () => {
  [owner, writer] = await Promise.all([signUp('owner'), signUp('writer')]);
});

async function teamProject(): Promise<TestProject> {
  const project = await createProject(owner);
  await addMember(project, owner, writer, 'write');
  return project;
}

const at = (minutesAgo: number) => new Date(Date.UTC(2026, 11, 26, 14, 26) - minutesAgo * 60_000);
const offer = (minutesAgo: number, receipt: 'confirmed' | 'lost' | 'open', event: ItemOffer['event'] = 'tool'): ItemOffer => ({
  event,
  createdAt: at(minutesAgo),
  settled: receipt !== 'open',
  ackedAt: receipt === 'confirmed' ? at(minutesAgo - 1) : null,
});

describe('where an item stands for a work', () => {
  const base: DeliveryInput = {
    offers: [],
    hasSessions: true,
    openSessions: 1,
    paused: false,
    status: 'working',
    needed: true,
    passed: false,
    whenClosed: 'next_session',
    whenPassed: null,
  };
  const pending = (reason: PendingReason): Delivery => ({ state: 'pending', at: null, moment: null, reason });

  it.each<[string, Partial<DeliveryInput>, Delivery]>([
    [
      'delivered by the first confirmed offer, lost ones before it aside',
      { offers: [offer(30, 'lost'), offer(20, 'confirmed', 'prompt'), offer(10, 'confirmed')] },
      { state: 'delivered', at: at(20), moment: 'prompt', reason: null },
    ],
    ['unreachable without any session report', { hasSessions: false, offers: [] }, { state: 'unreachable', at: null, moment: null, reason: null }],
    ['not needed yet when neither needed nor offered', { needed: false }, { state: 'later', at: null, moment: null, reason: null }],
    ['pending once offered even if not needed by its paths', { needed: false, offers: [offer(5, 'lost')] }, pending('working')],
    ['handed over while the latest offer awaits the next call', { offers: [offer(9, 'lost'), offer(3, 'open')] }, { ...pending('handed_over'), at: at(3) }],
    ['waiting on the owner while paused', { paused: true }, pending('paused')],
    ['with the next session when none is open', { openSessions: 0, whenClosed: 'next_session' }, pending('next_session')],
    ['on touch for a path decision when no session is open', { openSessions: 0, whenClosed: 'on_touch' }, pending('on_touch')],
    ['on touch once its change was passed', { passed: true, whenPassed: 'on_touch' }, pending('on_touch')],
    ['by status once passed when nothing else says when', { passed: true, status: 'turn_done' }, pending('turn_done')],
    ['after the next tool call while working', { status: 'working' }, pending('working')],
    ['with the next prompt once the turn is done', { status: 'turn_done' }, pending('turn_done')],
    ['once it goes on while waiting', { status: 'waiting' }, pending('waiting')],
    ['the next time it runs when silent', { status: 'silent' }, pending('silent')],
  ])('%s', (_name, input, expected) => {
    expect(deliveryOf({ ...base, ...input })).toEqual(expected);
  });
});

const decisionsPath = (project: TestProject) => `/api/workspace/projects/${project.id}/decisions`;

async function confirmDecision(project: TestProject, body: Record<string, unknown>): Promise<{ id: string; number: number }> {
  const proposed = await request(app).post(decisionsPath(project)).set(auth(writer)).send(body);
  expect(proposed.status, JSON.stringify(proposed.body)).toBe(201);
  const confirmed = await request(app).post(`${decisionsPath(project)}/${proposed.body.decision.id}/confirm`).set(auth(owner)).send({});
  expect(confirmed.status, JSON.stringify(confirmed.body)).toBe(200);
  return confirmed.body.decision;
}

interface WorkDeliveryBody {
  workId: string;
  branch: string;
  agent: { connectionId: string };
  state: string;
  at: string | null;
  moment: string | null;
  reason: string | null;
}

async function deliveryOn(project: TestProject, number: number) {
  const res = await request(app).get(decisionsPath(project)).query({ status: 'any' }).set(auth(owner));
  expect(res.status).toBe(200);
  const decision = (res.body.decisions as Array<{ number: number; delivery: unknown }>).find((d) => d.number === number);
  return decision!.delivery as { needed: number; delivered: number; works: WorkDeliveryBody[] } | null;
}

async function offersOf(session: HookClient) {
  const [row] = await db
    .select({ id: agentSessions.id })
    .from(agentSessions)
    .where(eq(agentSessions.clientSessionId, session.sessionId));
  return db
    .select({
      decisions: sessionDeliveries.decisions,
      event: sessionDeliveries.event,
      settled: sessionDeliveries.settled,
      ackedAt: sessionDeliveries.ackedAt,
      createdAt: sessionDeliveries.createdAt,
    })
    .from(sessionDeliveries)
    .where(eq(sessionDeliveries.sessionId, row!.id))
    .orderBy(asc(sessionDeliveries.createdAt));
}

async function updateWorkOverMcp(agent: TestConnection, branch: string): Promise<void> {
  await mcp(agent.token, 'initialize', INITIALIZE_PARAMS);
  const res = await mcp(agent.token, 'tools/call', {
    name: 'loxo_update_work',
    arguments: { branch, baseVersion: 0, summary: 'Works without hooks' },
  });
  expect(res.body.result.isError, JSON.stringify(res.body)).toBeFalsy();
}

describe('delivery receipts', () => {
  it("confirm an offer only with the session's next hook call", async () => {
    const project = await teamProject();
    const agent = await connectAgent(project, writer);
    const decision = await confirmDecision(project, { text: 'Amounts are integer cents', team: true });

    const session = new HookClient(agent);
    expect((await session.send('session_start', { source: 'startup' })).given).toEqual([decision.number]);
    expect(await offersOf(session)).toEqual([expect.objectContaining({ decisions: [decision.number], event: 'session_start', settled: false, ackedAt: null })]);
    const handed = (await deliveryOn(project, decision.number))!;
    expect(handed).toMatchObject({ needed: 1, delivered: 0 });
    expect(handed.works[0]).toMatchObject({ state: 'pending', reason: 'handed_over', at: expect.any(String) });

    await session.send('prompt', { wants: { changes: true } });
    const [briefing] = await offersOf(session);
    expect(briefing).toMatchObject({ settled: true, ackedAt: expect.any(Date) });
    const delivered = (await deliveryOn(project, decision.number))!;
    expect(delivered).toMatchObject({ needed: 1, delivered: 1 });
    expect(delivered.works[0]).toMatchObject({ state: 'delivered', moment: 'session_start', at: briefing!.createdAt.toISOString() });
  });

  it('leave a reply lost to a timeout unconfirmed, and confirm the offer that repeats it', async () => {
    const project = await teamProject();
    const agent = await connectAgent(project, writer);
    const decision = await confirmDecision(project, { text: 'Orders keep cents', paths: ['src/orders/**'] });
    const session = new HookClient(agent);
    await session.send('session_start', { source: 'startup' });

    const lost = await session.lose('tool', { paths: [{ path: 'src/orders/a.ts', action: 'edit' }] });
    expect(lost.given).toEqual([decision.number]);
    expect((await session.edit('src/orders/b.ts')).given).toEqual([decision.number]);
    expect((await deliveryOn(project, decision.number))!.works[0]).toMatchObject({ state: 'pending', reason: 'handed_over' });
    await session.read('README.md');

    const offers = (await offersOf(session)).filter((row) => row.decisions.length > 0 && row.event === 'tool');
    expect(offers.map(({ settled, ackedAt }) => ({ settled, acked: ackedAt !== null }))).toEqual([
      { settled: true, acked: false },
      { settled: true, acked: true },
    ]);
    expect((await deliveryOn(project, decision.number))!.works[0]).toMatchObject({
      state: 'delivered',
      moment: 'tool',
      at: offers[1]!.createdAt.toISOString(),
    });
  });

  it('confirm nothing with a session start, which brings a fresh context', async () => {
    const project = await teamProject();
    const agent = await connectAgent(project, writer);
    await confirmDecision(project, { text: 'Amounts are integer cents', team: true });
    const session = new HookClient(agent);
    await session.send('session_start', { source: 'startup' });
    session.forget();
    await session.send('session_start', { source: 'compact' });

    const [first, second] = await offersOf(session);
    expect(first).toMatchObject({ settled: true, ackedAt: null });
    expect(second).toMatchObject({ settled: false, ackedAt: null });
  });

  it("confirm a subagent's offers by the decisions it holds", async () => {
    const project = await teamProject();
    const agent = await connectAgent(project, writer);
    const decision = await confirmDecision(project, { text: 'Orders keep cents', paths: ['src/orders/**'] });
    const main = new HookClient(agent);
    await main.send('session_start', { source: 'startup' });
    const helper = new HookClient(agent, 'main', main.sessionId, 'helper-1');

    expect((await helper.read('src/orders/a.ts')).given).toEqual([decision.number]);
    await helper.read('src/orders/b.ts');
    const [row] = await db
      .select({ id: agentSessions.id })
      .from(agentSessions)
      .where(eq(agentSessions.agentId, 'helper-1'));
    const offers = await db.select().from(sessionDeliveries).where(eq(sessionDeliveries.sessionId, row!.id));
    expect(offers).toEqual([expect.objectContaining({ decisions: [decision.number], settled: true, ackedAt: expect.any(Date) })]);
  });
});

describe('decisions on the web', () => {
  it('say which open works a confirmed decision reached, and why the others have not yet', async () => {
    const project = await teamProject();
    const [alpha, beta, gamma] = await Promise.all([
      connectAgent(project, writer, 'alpha'),
      connectAgent(project, writer, 'beta'),
      connectAgent(project, owner, 'gamma'),
    ]);
    const gammaSession = new HookClient(gamma, 'gamma-docs');
    await gammaSession.send('session_start', { source: 'startup' });
    await gammaSession.send('prompt', { wants: { changes: true } });
    await gammaSession.send('session_end', { reason: 'exit' });

    const team = await confirmDecision(project, { text: 'Amounts are integer cents', team: true });
    const alphaSession = new HookClient(alpha, 'alpha-export');
    await alphaSession.send('session_start', { source: 'startup' });
    await alphaSession.edit('src/orders/export.ts');
    await updateWorkOverMcp(beta, 'beta-import');
    const scoped = await confirmDecision(project, { text: 'Orders keep cents', paths: ['src/orders/**'] });
    expect((await alphaSession.changes()).given).toEqual([scoped.number]);

    const summarize = (works: WorkDeliveryBody[]) => works.map(({ branch, state, moment, reason }) => ({ branch, state, moment, reason }));
    const teamDelivery = (await deliveryOn(project, team.number))!;
    expect(teamDelivery).toMatchObject({ needed: 2, delivered: 1 });
    expect(summarize(teamDelivery.works)).toEqual([
      { branch: 'gamma-docs', state: 'pending', moment: null, reason: 'next_session' },
      { branch: 'alpha-export', state: 'delivered', moment: 'session_start', reason: null },
      { branch: 'beta-import', state: 'unreachable', moment: null, reason: null },
    ]);
    expect(summarize((await deliveryOn(project, scoped.number))!.works)).toEqual([
      { branch: 'alpha-export', state: 'pending', moment: null, reason: 'handed_over' },
      { branch: 'beta-import', state: 'unreachable', moment: null, reason: null },
      { branch: 'gamma-docs', state: 'later', moment: null, reason: null },
    ]);

    await alphaSession.stop();
    const scopedDelivery = (await deliveryOn(project, scoped.number))!;
    expect(scopedDelivery).toMatchObject({ needed: 1, delivered: 1 });
    expect(scopedDelivery.works[0]).toMatchObject({ branch: 'alpha-export', state: 'delivered', moment: 'tool' });

    // Drafts are never delivered, and history needs no delivery.
    const draft = await request(app).post(decisionsPath(project)).set(auth(writer)).send({ text: 'Exports are UTF-8', team: true });
    expect(await deliveryOn(project, draft.body.decision.number)).toBeNull();
    const replacement = await confirmDecision(project, { text: 'Amounts are integer cents everywhere', team: true, replaces: team.number });
    expect(await deliveryOn(project, team.number)).toBeNull();
    expect(await deliveryOn(project, replacement.number)).toMatchObject({ needed: 2, delivered: 0 });
  });
});

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
const filesOf = (content: string) => [{ path: 'example.csv', size: Buffer.byteLength(content), sha256: sha256(content) }];

function publish(agent: TestConnection, baseVersion: number, content: string) {
  return request(app)
    .post('/api/workspace/files/publish')
    .set('Authorization', `Bearer ${agent.token}`)
    .send({
      name: 'orders/export-example',
      baseVersion,
      commit: createHash('sha1').update(content).digest('hex'),
      files: filesOf(content),
      description: 'Example CSV export for orders',
      branch: 'main',
      requestId: unique('publish'),
    });
}

interface UseBody {
  work: { branch: string };
  reminder: { version: number; state: string; moment: string | null; reason: string | null } | null;
}

async function usesOn(project: TestProject): Promise<Map<string, UseBody['reminder']>> {
  const res = await request(app).get(`/api/workspace/projects/${project.id}/files`).set(auth(owner));
  expect(res.status).toBe(200);
  const uses = res.body.resources[0].uses as UseBody[];
  return new Map(uses.map((use) => [use.work.branch, use.reminder]));
}

describe('shared files on the web', () => {
  it('say whether the reminder of a newer version reached each work still on an older one', async () => {
    const project = await teamProject();
    const [ava, mike, sam] = await Promise.all([
      connectAgent(project, owner, 'laptop'),
      connectAgent(project, writer, 'desk'),
      connectAgent(project, writer, 'shell'),
    ]);
    const first = await publish(ava, 0, 'id,total\n');
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    const open = (agent: TestConnection, branch: string) =>
      request(app)
        .post('/api/workspace/files/uses')
        .set('Authorization', `Bearer ${agent.token}`)
        .send({ kind: 'opened', name: 'orders/export-example', version: 1, branch });
    const session = new HookClient(mike, 'import-preview');
    await session.send('session_start', { source: 'startup' });
    expect((await open(mike, 'import-preview')).status).toBe(201);
    expect((await open(sam, 'sam-report')).status).toBe(201);
    await session.send('prompt', { wants: { changes: true } });

    expect((await publish(ava, 1, 'id,total,tax\n')).status).toBe(201);
    const before = await usesOn(project);
    expect(before.get('main')).toBeNull();
    expect(before.get('import-preview')).toMatchObject({ version: 2, state: 'pending', reason: 'working' });
    expect(before.get('sam-report')).toMatchObject({ version: 2, state: 'unreachable' });

    expect((await session.changes()).reminder).toBe(true);
    expect((await usesOn(project)).get('import-preview')).toMatchObject({ state: 'pending', reason: 'handed_over' });
    await session.send('prompt', { wants: { changes: true } });
    expect((await usesOn(project)).get('import-preview')).toMatchObject({ version: 2, state: 'delivered', moment: 'tool' });
  });
});
