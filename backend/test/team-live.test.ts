import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { and, eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { db, pool } from '../src/db/client';
import { repositories, repositoryMembers, runs, tasks } from '../src/db/schema';
import { createApp } from '../src/http/app';
import { noteMembershipChanged } from '../src/modules/access/access.service';
import { RunEventRecorder, type RecordedRun } from '../src/modules/runs/run-events.service';
import { admitRun } from '../src/modules/runs/runs.service';
import { attachWsGateway, type WsGateway } from '../src/ws/gateway';
import { VIEW_RECHECK_MS } from '../src/ws/task-channel';

/**
 * The live task stream with several people. Jeremy owns the repository, Maya
 * reads it, Olly is not a member. A subscriber's right to view is checked on
 * every event, so a removed member stops receiving the stream.
 */

const app = createApp();
const T = 15_000;
let server: Server;
let gateway: WsGateway;
let port = 0;
type Person = 'jeremy' | 'maya' | 'olly';
const token = {} as Record<Person, string>;
const id = {} as Record<Person, string>;
let repositoryId = '';
let agentId = '';
let taskId = '';

type Frame = { type: string; payload: Record<string, unknown> };

function connect(who: Person): Promise<{ ws: WebSocket; frames: Frame[] }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${token[who]}`);
    const frames: Frame[] = [];
    ws.on('message', (raw) => frames.push(JSON.parse(raw.toString())));
    ws.once('open', () => resolve({ ws, frames }));
    ws.once('error', reject);
  });
}

async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 100 && !check(); i += 1) await new Promise((r) => setTimeout(r, 30));
}

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
const events = (frames: Frame[]) => frames.filter((f) => f.type === 'task.run_event');
const messages = (frames: Frame[]) => events(frames).map((f) => (f.payload.payload as { message?: string }).message);
const errors = (frames: Frame[]) => frames.filter((f) => f.type === 'task.error');

async function subscribe(socket: { ws: WebSocket; frames: Frame[] }): Promise<void> {
  const before = socket.frames.length;
  socket.ws.send(JSON.stringify({ type: 'task.subscribe', payload: { taskId } }));
  await until(() => socket.frames.length > before);
}

/** A run on the task admitted by an owner, as a recorder writes for it. */
async function recordingRun(): Promise<RecordedRun> {
  await db
    .update(runs)
    .set({ status: 'succeeded', leaseExpiresAt: null })
    .where(and(eq(runs.agentId, agentId), eq(runs.status, 'running')));
  const [run] = await db
    .insert(runs)
    .values({ userId: id.jeremy, agentId, agentName: 'Streamer', taskId, trigger: 'manual' })
    .returning();
  const admission = await admitRun(run!.id, { instance: 'team-live-test' });
  return { id: run!.id, userId: id.jeremy, taskId, epoch: admission!.run.ownerEpoch, instance: 'team-live-test' };
}

async function emit(recorder: RunEventRecorder, message: string): Promise<void> {
  recorder.record({ kind: 'status', message });
  await recorder.flush();
}

const setRole = (who: Person, role: 'read') =>
  db.insert(repositoryMembers).values({ repositoryId, userId: id[who], role, addedBy: id.jeremy });
const removeMember = (who: Person) =>
  db
    .delete(repositoryMembers)
    .where(and(eq(repositoryMembers.repositoryId, repositoryId), eq(repositoryMembers.userId, id[who])));

beforeAll(async () => {
  await pool.query('TRUNCATE TABLE users CASCADE');
  for (const who of ['jeremy', 'maya', 'olly'] as const) {
    const res = await request(app)
      .post('/auth/register')
      .send({ email: `${who}@live.test`, username: `live-${who}`, password: 'a-strong-password' });
    token[who] = res.body.token;
    id[who] = res.body.user.id;
  }
  const [repo] = await db
    .insert(repositories)
    .values({ userId: id.jeremy, name: 'ledger', rootPath: '/nonexistent/live-ledger', fingerprint: 'f' })
    .returning();
  repositoryId = repo!.id;
  await db.insert(repositoryMembers).values({ repositoryId, userId: id.jeremy, role: 'owner' });
  await setRole('maya', 'read');
  const agent = await request(app)
    .post('/api/agents')
    .set({ Authorization: `Bearer ${token.jeremy}` })
    .send({ name: 'Streamer', runtime: 'api' });
  agentId = agent.body.agent.id;
  const [task] = await db
    .insert(tasks)
    .values({ userId: id.jeremy, createdBy: id.jeremy, repositoryId, number: 1, title: 'Live ledger', playbook: 'legacy' })
    .returning();
  taskId = task!.id;

  server = createServer(app);
  gateway = attachWsGateway(server);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  port = (server.address() as AddressInfo).port;
});

afterAll(async () => {
  await gateway.shutdown();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe('the live stream with several people', () => {
  it("gives a member the stream of a task in someone else's repository, and an outsider nothing", { timeout: T }, async () => {
    const maya = await connect('maya');
    const olly = await connect('olly');
    await subscribe(maya);
    await subscribe(olly);
    expect(maya.frames[0]).toMatchObject({ type: 'task.subscribed', payload: { taskId } });
    expect(olly.frames[0]).toMatchObject({ type: 'task.error', payload: { code: 'not_found' } });

    const recorder = new RunEventRecorder(await recordingRun());
    await emit(recorder, 'opened');
    await emit(recorder, 'reading');
    await until(() => events(maya.frames).length === 2);
    expect(messages(maya.frames)).toEqual(['opened', 'reading']);
    expect(events(maya.frames)[0]!.payload).not.toHaveProperty('userId');
    expect(events(olly.frames)).toEqual([]);
    maya.ws.close();
    olly.ws.close();
  });

  it('stops at once for a member removed through this instance', { timeout: T }, async () => {
    const maya = await connect('maya');
    await subscribe(maya);
    const recorder = new RunEventRecorder(await recordingRun());
    await emit(recorder, 'before');
    await until(() => events(maya.frames).length === 1);

    await removeMember('maya');
    noteMembershipChanged();
    await emit(recorder, 'after');
    await emit(recorder, 'later');
    await until(() => errors(maya.frames).length > 0);
    await pause(150);
    expect(messages(maya.frames)).toEqual(['before']);
    expect(errors(maya.frames)).toEqual([{ type: 'task.error', payload: { code: 'not_found', message: 'Task not found', taskId } }]);
    maya.ws.close();
    await setRole('maya', 'read');
  });

  it('stops within the recheck window for a removal made elsewhere', { timeout: T }, async () => {
    const maya = await connect('maya');
    await subscribe(maya);
    const recorder = new RunEventRecorder(await recordingRun());
    await emit(recorder, 'before');
    await until(() => events(maya.frames).length === 1);

    // Another instance removed her: nothing tells this one but time.
    await removeMember('maya');
    await pause(VIEW_RECHECK_MS + 100);
    await emit(recorder, 'after');
    await until(() => errors(maya.frames).length > 0);
    expect(messages(maya.frames)).toEqual(['before']);
    expect(errors(maya.frames)).toHaveLength(1);
    maya.ws.close();
    await setRole('maya', 'read');
  });

  it('keeps the order of events while their checks are in flight', { timeout: T }, async () => {
    const maya = await connect('maya');
    await subscribe(maya);
    const run = await recordingRun();
    const recorder = new RunEventRecorder(run);
    for (let i = 0; i < 20; i += 1) {
      // Some events wait on a fresh check, the ones right behind them do not.
      if (i % 3 === 0) noteMembershipChanged();
      recorder.record({ kind: 'status', message: `step ${i}` });
      if (i % 4 === 3) await recorder.flush();
    }
    await recorder.flush();
    await until(() => events(maya.frames).length === 20);
    expect(events(maya.frames).map((f) => f.payload.seq)).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
    expect(events(maya.frames).every((f) => f.payload.runId === run.id)).toBe(true);
    maya.ws.close();
  });

  it('refuses unknown frames and malformed task ids', { timeout: T }, async () => {
    const maya = await connect('maya');
    const send = async (frame: object) => {
      const before = maya.frames.length;
      maya.ws.send(JSON.stringify(frame));
      await until(() => maya.frames.length > before);
      return maya.frames.at(-1);
    };
    expect(await send({ type: 'task.delete', payload: { taskId } })).toMatchObject({ type: 'task.error', payload: { code: 'unknown_frame' } });
    expect(await send({ type: 'hello' })).toMatchObject({ type: 'error', payload: { code: 'unknown_frame' } });
    expect(await send({ type: 'task.subscribe', payload: { taskId: 'abc' } })).toMatchObject({ type: 'task.error', payload: { code: 'invalid_frame' } });
    expect(await send({ type: 'task.unsubscribe', payload: {} })).toMatchObject({ type: 'task.error', payload: { code: 'invalid_frame' } });
    expect(await send({ type: 'ping' })).toMatchObject({ type: 'pong' });
    maya.ws.close();
  });

  it("drops members' streams when the repository is deleted", { timeout: T }, async () => {
    const maya = await connect('maya');
    const jeremy = await connect('jeremy');
    await subscribe(maya);
    await subscribe(jeremy);
    const recorder = new RunEventRecorder(await recordingRun());
    const removed = await request(app)
      .delete(`/api/repositories/${repositoryId}`)
      .set({ Authorization: `Bearer ${token.jeremy}` });
    expect(removed.status).toBe(200);
    await emit(recorder, 'after the repository');
    await until(() => errors(maya.frames).length > 0 && events(jeremy.frames).length > 0);
    expect(events(maya.frames)).toEqual([]);
    expect(messages(jeremy.frames)).toEqual(['after the repository']);
    maya.ws.close();
    jeremy.ws.close();
  });
});
