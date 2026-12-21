import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { and, eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { db, pool } from '../src/db/client';
import { agents, repositories, repositoryInvites, repositoryMembers, runs, tasks, users, type RepositoryRole } from '../src/db/schema';
import { createApp } from '../src/http/app';
import { issueToken } from '../src/modules/auth/tokens';
import { changeMemberRole, removeMember } from '../src/modules/repositories/members.service';
import { RunEventRecorder, type RecordedRun } from '../src/modules/runs/run-events.service';
import { admitRun } from '../src/modules/runs/runs.service';
import { attachWsGateway, type WsGateway } from '../src/ws/gateway';

/**
 * Members of a repository over HTTP: who may see the list, change roles,
 * remove people and leave. Jeremy owns the repository; Abe and Ada are
 * admins, Mia maintains, Maya writes, Priya reads, Olly is not a member.
 */

const app = createApp();
const T = 15_000;

type Who = 'owner' | 'admin' | 'admin2' | 'maintainer' | 'writer' | 'reader' | 'outsider';
const NAMES: Record<Who, string> = {
  owner: 'jeremy',
  admin: 'ada',
  admin2: 'abe',
  maintainer: 'mia',
  writer: 'maya',
  reader: 'priya',
  outsider: 'olly',
};
const ROLES: Record<Exclude<Who, 'outsider'>, RepositoryRole> = {
  owner: 'owner',
  admin: 'admin',
  admin2: 'admin',
  maintainer: 'maintain',
  writer: 'write',
  reader: 'read',
};
const id = {} as Record<Who, string>;
const token = {} as Record<Who, string>;
let repositoryId = '';

const as = (who: Who) => ({ Authorization: `Bearer ${token[who]}` });
const repo = (suffix = '') => `/api/repositories/${repositoryId}${suffix}`;
const memberPath = (who: Who | string) => repo(`/members/${who in id ? id[who as Who] : who}`);

function expectError(res: request.Response, status: number, code: string): void {
  expect({ status: res.status, code: res.body.code }).toEqual({ status, code });
}

async function resetMembers(): Promise<void> {
  await db.delete(repositoryMembers).where(eq(repositoryMembers.repositoryId, repositoryId));
  await db.insert(repositoryMembers).values(
    (Object.keys(ROLES) as (keyof typeof ROLES)[]).map((who) => ({
      repositoryId,
      userId: id[who],
      role: ROLES[who],
      addedBy: id.owner,
    }))
  );
}

async function roleOf(who: Who): Promise<RepositoryRole | null> {
  const [row] = await db
    .select({ role: repositoryMembers.role })
    .from(repositoryMembers)
    .where(and(eq(repositoryMembers.repositoryId, repositoryId), eq(repositoryMembers.userId, id[who])));
  return row?.role ?? null;
}

beforeAll(async () => {
  await pool.query('TRUNCATE TABLE users CASCADE');
  for (const who of Object.keys(NAMES) as Who[]) {
    const [row] = await db
      .insert(users)
      .values({ email: `${NAMES[who]}@members.test`, username: NAMES[who], passwordHash: 'x' })
      .returning();
    id[who] = row!.id;
    token[who] = issueToken({ sub: row!.id, email: row!.email });
  }
  const [created] = await db
    .insert(repositories)
    .values({ userId: id.owner, name: 'ledger', rootPath: '/nonexistent/members-ledger', fingerprint: 'f' })
    .returning();
  repositoryId = created!.id;
});

beforeEach(resetMembers);

afterAll(async () => {
  await pool.query('TRUNCATE TABLE users CASCADE');
});

describe('the member list', () => {
  it('shows every member to any member, owner first, then by role and username, without emails', { timeout: T }, async () => {
    const res = await request(app).get(repo('/members')).set(as('reader'));
    expect(res.status).toBe(200);
    expect(res.body.members.map((m: { username: string; role: string }) => [m.username, m.role])).toEqual([
      ['jeremy', 'owner'],
      ['abe', 'admin'],
      ['ada', 'admin'],
      ['mia', 'maintain'],
      ['maya', 'write'],
      ['priya', 'read'],
    ]);
    expect(res.body.members[1]).toEqual({
      userId: id.admin2,
      username: 'abe',
      role: 'admin',
      addedBy: { userId: id.owner, username: 'jeremy' },
      createdAt: expect.any(String),
    });
    expect(JSON.stringify(res.body)).not.toContain('@members.test');
  });

  it('shows no adder when nobody is on record', { timeout: T }, async () => {
    await db
      .update(repositoryMembers)
      .set({ addedBy: null })
      .where(and(eq(repositoryMembers.repositoryId, repositoryId), eq(repositoryMembers.userId, id.reader)));
    const res = await request(app).get(repo('/members')).set(as('owner'));
    expect(res.body.members.find((m: { userId: string }) => m.userId === id.reader).addedBy).toBeNull();
  });
});

describe('membership routes by role', () => {
  it('refuses members below admin on every managing route and hides them all from outsiders', { timeout: T }, async () => {
    const [invite] = await db
      .insert(repositoryInvites)
      .values({ repositoryId, tokenHash: 'route-sweep', role: 'read', createdBy: id.owner, expiresAt: new Date(Date.now() + 86_400_000) })
      .returning();
    type Method = 'get' | 'post' | 'patch' | 'delete';
    const managing: [Method, string, object?][] = [
      ['patch', memberPath('reader'), { role: 'write' }],
      ['delete', memberPath('reader')],
      ['get', repo('/invites')],
      ['post', repo('/invites'), { role: 'read' }],
      ['delete', repo(`/invites/${invite!.id}`)],
    ];
    const call = (method: Method, path: string, who: Who | null, body?: object) => {
      const req = request(app)[method](path);
      if (who) req.set(as(who));
      return body ? req.send(body) : req;
    };
    for (const [method, path, body] of managing) {
      for (const who of ['maintainer', 'writer', 'reader'] as const) {
        expectError(await call(method, path, who, body), 403, 'forbidden');
      }
      expectError(await call(method, path, 'outsider', body), 404, 'not_found');
      expectError(await call(method, path, null, body), 401, 'unauthorized');
    }
    for (const [method, path] of [
      ['get', repo('/members')],
      ['post', repo('/leave')],
    ] as const) {
      expectError(await call(method, path, 'outsider'), 404, 'not_found');
      expectError(await call(method, path, null), 401, 'unauthorized');
    }
    expect(await roleOf('reader')).toBe('read');
    const [still] = await db.select().from(repositoryInvites).where(eq(repositoryInvites.id, invite!.id));
    expect(still!.revokedAt).toBeNull();
  });
});

describe('changing roles', () => {
  it('lets an admin manage members below admin and grant up to maintain', { timeout: T }, async () => {
    expectError(await request(app).patch(memberPath('owner')).set(as('admin')).send({ role: 'read' }), 403, 'role_too_high');
    expectError(await request(app).patch(memberPath('admin2')).set(as('admin')).send({ role: 'write' }), 403, 'role_too_high');
    expectError(await request(app).patch(memberPath('maintainer')).set(as('admin')).send({ role: 'admin' }), 403, 'role_too_high');
    expect(await roleOf('owner')).toBe('owner');
    expect(await roleOf('admin2')).toBe('admin');
    expect(await roleOf('maintainer')).toBe('maintain');

    const demoted = await request(app).patch(memberPath('maintainer')).set(as('admin')).send({ role: 'write' });
    expect(demoted.status).toBe(200);
    expect(demoted.body.member).toEqual({
      userId: id.maintainer,
      username: 'mia',
      role: 'write',
      addedBy: { userId: id.owner, username: 'jeremy' },
      createdAt: expect.any(String),
    });
    const promoted = await request(app).patch(memberPath('reader')).set(as('admin')).send({ role: 'maintain' });
    expect(promoted.status).toBe(200);
    expect(promoted.body.member.role).toBe('maintain');
    expect(await roleOf('reader')).toBe('maintain');
  });

  it('lets the owner grant admin and change admins', { timeout: T }, async () => {
    const granted = await request(app).patch(memberPath('writer')).set(as('owner')).send({ role: 'admin' });
    expect(granted.status).toBe(200);
    expect(granted.body.member.role).toBe('admin');
    const demoted = await request(app).patch(memberPath('admin')).set(as('owner')).send({ role: 'read' });
    expect(demoted.status).toBe(200);
    expect(await roleOf('admin')).toBe('read');
  });

  it('never grants ownership and refuses unknown roles', { timeout: T }, async () => {
    for (const who of ['owner', 'admin'] as const) {
      expectError(await request(app).patch(memberPath('reader')).set(as(who)).send({ role: 'owner' }), 400, 'invalid_role');
    }
    expectError(await request(app).patch(memberPath('reader')).set(as('owner')).send({ role: 'superuser' }), 400, 'invalid_role');
    expectError(await request(app).patch(memberPath('reader')).set(as('owner')).send({}), 400, 'invalid_role');
    expect(await roleOf('reader')).toBe('read');
    expect(await roleOf('owner')).toBe('owner');
  });

  it('refuses changing your own role', { timeout: T }, async () => {
    expectError(await request(app).patch(memberPath('owner')).set(as('owner')).send({ role: 'admin' }), 403, 'cannot_change_self');
    expectError(await request(app).patch(memberPath('admin')).set(as('admin')).send({ role: 'read' }), 403, 'cannot_change_self');
    expect(await roleOf('owner')).toBe('owner');
    expect(await roleOf('admin')).toBe('admin');
  });

  it('answers member_not_found for someone outside the repository or a malformed id', { timeout: T }, async () => {
    expectError(await request(app).patch(memberPath('outsider')).set(as('owner')).send({ role: 'read' }), 404, 'member_not_found');
    expectError(await request(app).patch(memberPath('not-a-uuid')).set(as('owner')).send({ role: 'read' }), 404, 'member_not_found');
    expect(await roleOf('outsider')).toBeNull();
  });

  it('re-reads the actor role inside the change, so a demotion that lands first wins', { timeout: T }, async () => {
    await db
      .update(repositoryMembers)
      .set({ role: 'write' })
      .where(and(eq(repositoryMembers.repositoryId, repositoryId), eq(repositoryMembers.userId, id.admin)));
    await expect(changeMemberRole(repositoryId, id.admin, id.reader, 'write')).rejects.toMatchObject({ status: 403 });
    await expect(removeMember(repositoryId, id.admin, id.reader)).rejects.toMatchObject({ status: 403 });
    expect(await roleOf('reader')).toBe('read');
  });
});

describe('removing members', () => {
  it('lets an admin remove members below admin only', { timeout: T }, async () => {
    expectError(await request(app).delete(memberPath('owner')).set(as('admin')), 403, 'role_too_high');
    expectError(await request(app).delete(memberPath('admin2')).set(as('admin')), 403, 'role_too_high');
    expect(await roleOf('owner')).toBe('owner');
    expect(await roleOf('admin2')).toBe('admin');

    const removed = await request(app).delete(memberPath('maintainer')).set(as('admin'));
    expect(removed.status).toBe(204);
    expect(await roleOf('maintainer')).toBeNull();
    expect((await request(app).get(repo()).set(as('maintainer'))).status).toBe(404);
  });

  it('lets the owner remove an admin', { timeout: T }, async () => {
    expect((await request(app).delete(memberPath('admin')).set(as('owner'))).status).toBe(204);
    expect(await roleOf('admin')).toBeNull();
    expectError(await request(app).get(repo('/members')).set(as('admin')), 404, 'not_found');
  });

  it('sends people removing themselves to leave instead', { timeout: T }, async () => {
    expectError(await request(app).delete(memberPath('owner')).set(as('owner')), 400, 'use_leave');
    expectError(await request(app).delete(memberPath('admin')).set(as('admin')), 400, 'use_leave');
    expect(await roleOf('owner')).toBe('owner');
    expect(await roleOf('admin')).toBe('admin');
  });

  it('answers member_not_found for someone outside the repository', { timeout: T }, async () => {
    expectError(await request(app).delete(memberPath('outsider')).set(as('owner')), 404, 'member_not_found');
    expectError(await request(app).delete(memberPath('12345')).set(as('owner')), 404, 'member_not_found');
  });
});

describe('leaving', () => {
  it('lets everyone but the owner leave', { timeout: T }, async () => {
    expectError(await request(app).post(repo('/leave')).set(as('owner')), 409, 'owner_cannot_leave');
    expect(await roleOf('owner')).toBe('owner');

    expect((await request(app).post(repo('/leave')).set(as('admin'))).status).toBe(204);
    expect((await request(app).post(repo('/leave')).set(as('reader'))).status).toBe(204);
    expect(await roleOf('reader')).toBeNull();
    expectError(await request(app).get(repo()).set(as('reader')), 404, 'not_found');
    expectError(await request(app).post(repo('/leave')).set(as('reader')), 404, 'not_found');
    const left = await request(app).get(repo('/members')).set(as('owner'));
    expect(left.body.members.map((m: { username: string }) => m.username)).toEqual(['jeremy', 'abe', 'mia', 'maya']);
  });
});

describe('the live stream after leaving or being removed', () => {
  let server: Server;
  let gateway: WsGateway;
  let port = 0;
  let agentId = '';
  let taskId = '';

  type Frame = { type: string; payload: Record<string, unknown> };
  const events = (frames: Frame[]) => frames.filter((f) => f.type === 'task.run_event');
  const messages = (frames: Frame[]) => events(frames).map((f) => (f.payload.payload as { message?: string }).message);
  const errors = (frames: Frame[]) => frames.filter((f) => f.type === 'task.error');
  const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

  async function until(check: () => boolean): Promise<void> {
    for (let i = 0; i < 100 && !check(); i += 1) await pause(30);
  }

  function connect(who: Who): Promise<{ ws: WebSocket; frames: Frame[] }> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${token[who]}`);
      const frames: Frame[] = [];
      ws.on('message', (raw) => frames.push(JSON.parse(raw.toString())));
      ws.once('open', () => resolve({ ws, frames }));
      ws.once('error', reject);
    });
  }

  async function subscribe(socket: { ws: WebSocket; frames: Frame[] }): Promise<void> {
    socket.ws.send(JSON.stringify({ type: 'task.subscribe', payload: { taskId } }));
    await until(() => socket.frames.length > 0);
    expect(socket.frames[0]).toMatchObject({ type: 'task.subscribed', payload: { taskId } });
  }

  async function recordingRun(): Promise<RecordedRun> {
    await db
      .update(runs)
      .set({ status: 'succeeded', leaseExpiresAt: null })
      .where(and(eq(runs.agentId, agentId), eq(runs.status, 'running')));
    const [run] = await db
      .insert(runs)
      .values({ userId: id.owner, agentId, agentName: 'Streamer', taskId, trigger: 'manual' })
      .returning();
    const admission = await admitRun(run!.id, { instance: 'team-members-test' });
    return { id: run!.id, userId: id.owner, taskId, epoch: admission!.run.ownerEpoch, instance: 'team-members-test' };
  }

  async function emit(recorder: RunEventRecorder, message: string): Promise<void> {
    recorder.record({ kind: 'status', message });
    await recorder.flush();
  }

  beforeAll(async () => {
    const [agent] = await db.insert(agents).values({ userId: id.owner, name: 'Streamer', runtime: 'api' }).returning();
    agentId = agent!.id;
    const [task] = await db
      .insert(tasks)
      .values({ userId: id.owner, createdBy: id.owner, repositoryId, number: 1, title: 'Live ledger', playbook: 'legacy' })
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

  it('stops pushing at once to a member the owner removes', { timeout: T }, async () => {
    const priya = await connect('reader');
    await subscribe(priya);
    const recorder = new RunEventRecorder(await recordingRun());
    await emit(recorder, 'before');
    await until(() => events(priya.frames).length === 1);

    expect((await request(app).delete(memberPath('reader')).set(as('owner'))).status).toBe(204);
    await emit(recorder, 'after');
    await emit(recorder, 'later');
    await until(() => errors(priya.frames).length > 0);
    await pause(150);
    expect(messages(priya.frames)).toEqual(['before']);
    expect(errors(priya.frames)).toEqual([
      { type: 'task.error', payload: { code: 'not_found', message: 'Task not found', taskId } },
    ]);
    priya.ws.close();
  });

  it('stops pushing at once to a member who leaves', { timeout: T }, async () => {
    const maya = await connect('writer');
    await subscribe(maya);
    const recorder = new RunEventRecorder(await recordingRun());
    await emit(recorder, 'before');
    await until(() => events(maya.frames).length === 1);

    expect((await request(app).post(repo('/leave')).set(as('writer'))).status).toBe(204);
    await emit(recorder, 'after');
    await until(() => errors(maya.frames).length > 0);
    await pause(150);
    expect(messages(maya.frames)).toEqual(['before']);
    expect(errors(maya.frames)).toEqual([
      { type: 'task.error', payload: { code: 'not_found', message: 'Task not found', taskId } },
    ]);
    maya.ws.close();
  });

  it('keeps the stream for a member whose role changes', { timeout: T }, async () => {
    const mia = await connect('maintainer');
    await subscribe(mia);
    const recorder = new RunEventRecorder(await recordingRun());
    await emit(recorder, 'before');
    expect((await request(app).patch(memberPath('maintainer')).set(as('owner')).send({ role: 'read' })).status).toBe(200);
    await emit(recorder, 'after');
    await until(() => events(mia.frames).length === 2);
    expect(messages(mia.frames)).toEqual(['before', 'after']);
    expect(errors(mia.frames)).toEqual([]);
    mia.ws.close();
  });
});
