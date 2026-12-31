import { and, eq, gt } from 'drizzle-orm';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';
import { db } from '../../src/db/client';
import { authenticateAgent } from '../../src/modules/workspace/connections.service';
import { changeProject } from '../../src/modules/workspace/ledger';
import {
  agentSessions,
  projectDecisions,
  projectEvents,
  projectGoals,
  projects,
  projectWorks,
  requestRecords,
} from '../../src/modules/workspace/schema';
import { startSession } from '../../src/modules/workspace/sessions.service';
import {
  addMember,
  app,
  auth,
  connectAgent,
  connectCode,
  createProject,
  eventsOf,
  setRole,
  signUp,
  unique,
  type TestEvent,
  type TestProject,
  type TestUser,
} from './support';

async function projectRow(id: string) {
  const [row] = await db.select().from(projects).where(eq(projects.id, id));
  return row!;
}

function rename(project: TestProject, user: TestUser, body: Record<string, unknown>) {
  return request(app).patch(`/api/workspace/projects/${project.id}`).set(auth(user)).send(body);
}

const typesOf = (events: TestEvent[]) => events.map((event) => event.type);
const lastSeqOf = async (project: TestProject) => (await projectRow(project.id)).lastSeq;

let owner: TestUser;
let admin: TestUser;
let maintainer: TestUser;
let writer: TestUser;
let reader: TestUser;
let outsider: TestUser;

beforeAll(async () => {
  [owner, admin, maintainer, writer, reader, outsider] = await Promise.all([
    signUp('owner'),
    signUp('admin'),
    signUp('maintainer'),
    signUp('writer'),
    signUp('reader'),
    signUp('outsider'),
  ]);
});

async function teamProject(): Promise<TestProject> {
  const project = await createProject(owner);
  await addMember(project, owner, admin, 'admin');
  await addMember(project, owner, maintainer, 'maintain');
  await addMember(project, owner, writer, 'write');
  await addMember(project, owner, reader, 'read');
  return project;
}

describe('project events', () => {
  it('start at 1 with the creation and number every change without gaps', async () => {
    const project = await createProject(owner);
    const [created] = await eventsOf(project, owner);
    expect(created).toMatchObject({
      seq: 1,
      type: 'project.created',
      actor: { userId: owner.id, username: owner.username },
      connectionId: null,
      sessionId: null,
      data: { name: project.name, repository: project.repository },
    });

    await addMember(project, owner, writer, 'write');
    const events = await eventsOf(project, owner);
    expect(events.map((event) => event.seq)).toEqual([1, 2, 3]);
    expect(typesOf(events)).toEqual(['project.created', 'invite.created', 'member.joined']);
    expect(await lastSeqOf(project)).toBe(3);
  });

  it('stay gap-free and in commit order when changes race', async () => {
    const project = await createProject(owner);
    const head = await lastSeqOf(project);
    const results = await Promise.all(
      Array.from({ length: 20 }, () =>
        request(app).post(`/api/workspace/projects/${project.id}/invites`).set(auth(owner)).send({ role: 'read' })
      )
    );
    expect(results.map((res) => res.status)).toEqual(Array(20).fill(201));

    const events = await eventsOf(project, owner, head);
    expect(events.map((event) => event.seq)).toEqual(Array.from({ length: 20 }, (_, i) => head + 1 + i));
    expect(new Set(events.map((event) => event.data.inviteId)).size).toBe(20);
    const times = events.map((event) => Date.parse(event.at));
    expect(times).toEqual([...times].sort((a, b) => a - b));
    expect(await lastSeqOf(project)).toBe(head + 20);
  });

  it('keep each project on its own sequence', async () => {
    const [first, second] = await Promise.all([createProject(owner), createProject(owner)]);
    await addMember(first, owner, reader, 'read');
    expect((await eventsOf(first, owner)).map((event) => event.seq)).toEqual([1, 2, 3]);
    expect((await eventsOf(second, owner)).map((event) => event.seq)).toEqual([1]);
  });

  it('page by sequence number, so a reader catches up from the last one it saw', async () => {
    const project = await teamProject();
    const head = await lastSeqOf(project);
    expect(head).toBeGreaterThan(4);

    const page = (query: Record<string, unknown>) =>
      request(app).get(`/api/workspace/projects/${project.id}/events`).query(query).set(auth(reader));

    const first = await page({ after: 0, limit: 2 });
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ lastSeq: head, hasMore: true });
    expect(first.body.events.map((event: TestEvent) => event.seq)).toEqual([1, 2]);

    const rest = await page({ after: 2 });
    expect(rest.body.events.map((event: TestEvent) => event.seq)).toEqual(Array.from({ length: head - 2 }, (_, i) => 3 + i));
    expect(rest.body.hasMore).toBe(false);

    expect((await page({ after: head })).body).toEqual({ events: [], lastSeq: head, hasMore: false });
    expect((await page({ after: head + 100 })).body).toEqual({ events: [], lastSeq: head, hasMore: false });

    for (const query of [{ limit: 0 }, { limit: 501 }, { after: -1 }, { after: 'abc' }, { after: 1.5 }]) {
      const res = await page(query);
      expect({ query, status: res.status }).toEqual({ query, status: 400 });
    }
  });

  it('go away with the project, along with its sessions, works, goals, decisions and request records', async () => {
    const project = await createProject(owner);
    await addMember(project, owner, writer, 'write');
    const connection = await connectAgent(project, writer);
    await startSession(await authenticateAgent(`Bearer ${connection.token}`), {
      clientSessionId: unique('session'),
      source: 'startup',
      branch: 'main',
    });
    const goal = await request(app).post(`/api/workspace/projects/${project.id}/goals`).set(auth(writer)).send({ text: 'Ship it' });
    expect(goal.status).toBe(201);
    const decision = await request(app)
      .post(`/api/workspace/projects/${project.id}/decisions`)
      .set(auth(writer))
      .send({ text: 'Integer cents', paths: ['backend/**'] });
    expect(decision.status).toBe(201);
    const { version } = await projectRow(project.id);
    expect((await rename(project, owner, { name: 'Doomed', baseVersion: version, requestId: unique('rename') })).status).toBe(200);

    expect((await request(app).delete(`/api/workspace/projects/${project.id}`).set(auth(owner))).status).toBe(204);
    expect(await db.select().from(projectEvents).where(eq(projectEvents.projectId, project.id))).toEqual([]);
    expect(await db.select().from(agentSessions).where(eq(agentSessions.projectId, project.id))).toEqual([]);
    expect(await db.select().from(projectWorks).where(eq(projectWorks.projectId, project.id))).toEqual([]);
    expect(await db.select().from(projectGoals).where(eq(projectGoals.projectId, project.id))).toEqual([]);
    expect(await db.select().from(projectDecisions).where(eq(projectDecisions.projectId, project.id))).toEqual([]);
    expect(await db.select().from(requestRecords).where(eq(requestRecords.projectId, project.id))).toEqual([]);
  });

  it('are visible to every member and nobody else', async () => {
    const project = await teamProject();
    const path = `/api/workspace/projects/${project.id}/events`;
    expect((await request(app).get(path).set(auth(reader))).status).toBe(200);
    expect((await request(app).get(path).set(auth(outsider))).status).toBe(404);
    expect((await request(app).get(path)).status).toBe(401);
  });
});

describe('a change that fails', () => {
  it('leaves no event, no sequence number and no request record, so a retry runs afresh', async () => {
    const project = await createProject(owner);
    const before = await projectRow(project.id);
    const key = { id: unique('request'), operation: 'test.failure', input: { attempt: 1 } };

    await expect(
      changeProject(
        project.id,
        { userId: owner.id },
        async ({ tx, record }) => {
          await record('project.renamed', { from: before.name, to: 'Half done' });
          await tx.update(projects).set({ name: 'Half done' }).where(eq(projects.id, project.id));
          throw new Error('fails after writing');
        },
        key
      )
    ).rejects.toThrow('fails after writing');

    const after = await projectRow(project.id);
    expect({ name: after.name, lastSeq: after.lastSeq }).toEqual({ name: before.name, lastSeq: before.lastSeq });
    const stray = await db
      .select()
      .from(projectEvents)
      .where(and(eq(projectEvents.projectId, project.id), gt(projectEvents.seq, before.lastSeq)));
    expect(stray).toEqual([]);
    expect(await db.select().from(requestRecords).where(eq(requestRecords.requestId, key.id))).toEqual([]);

    const seq = await changeProject(project.id, { userId: owner.id }, ({ record }) => record('project.renamed', {}), key);
    expect(seq).toBe(before.lastSeq + 1);
  });
});

describe('renaming a project', () => {
  let project: TestProject;
  beforeAll(async () => {
    project = await teamProject();
  });

  async function current() {
    const res = await request(app).get(`/api/workspace/projects/${project.id}`).set(auth(owner));
    return res.body.project as { name: string; version: number };
  }

  it('needs the version the caller read and says which version it is at now', async () => {
    const { version } = await current();
    const head = await lastSeqOf(project);
    const renamed = await rename(project, admin, { name: 'Order export', baseVersion: version });
    expect(renamed.status).toBe(200);
    expect(renamed.body.project).toMatchObject({ name: 'Order export', version: version + 1, role: 'admin' });

    const stale = await rename(project, owner, { name: 'Order import', baseVersion: version });
    expect(stale.status).toBe(409);
    expect(stale.body).toMatchObject({ code: 'version_conflict', currentVersion: version + 1 });
    expect(await current()).toMatchObject({ name: 'Order export', version: version + 1 });

    expect((await rename(project, owner, { name: 'No version' })).status).toBe(400);
    const events = await eventsOf(project, owner, head);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: 'project.renamed',
      actor: { userId: admin.id },
      data: { to: 'Order export', version: version + 1 },
    });
  });

  it('lets exactly one of several renames from the same version win', async () => {
    const { version } = await current();
    const head = await lastSeqOf(project);
    const results = await Promise.all(
      Array.from({ length: 5 }, (_, i) => rename(project, owner, { name: `Racer ${i}`, baseVersion: version }))
    );
    const won = results.filter((res) => res.status === 200);
    const lost = results.filter((res) => res.status === 409);
    expect(won).toHaveLength(1);
    expect(lost).toHaveLength(4);
    for (const res of lost) expect(res.body).toMatchObject({ code: 'version_conflict', currentVersion: version + 1 });
    expect(await current()).toEqual(expect.objectContaining({ name: won[0]!.body.project.name, version: version + 1 }));
    expect(typesOf(await eventsOf(project, owner, head))).toEqual(['project.renamed']);
  });

  it('answers a retried request with the first response and changes nothing more', async () => {
    const { version } = await current();
    const head = await lastSeqOf(project);
    const body = { name: 'Retried', baseVersion: version, requestId: unique('rename') };
    const first = await rename(project, owner, body);
    const again = await rename(project, owner, body);
    expect(first.status).toBe(200);
    expect(again.status).toBe(200);
    expect(again.body).toEqual(first.body);
    expect((await current()).version).toBe(version + 1);
    expect(await eventsOf(project, owner, head)).toHaveLength(1);
  });

  it('applies a burst of identical retries once', async () => {
    const { version } = await current();
    const head = await lastSeqOf(project);
    const body = { name: 'Burst', baseVersion: version, requestId: unique('rename') };
    const results = await Promise.all(Array.from({ length: 6 }, () => rename(project, owner, body)));
    expect(results.map((res) => res.status)).toEqual(Array(6).fill(200));
    for (const res of results) expect(res.body).toEqual(results[0]!.body);
    expect((await current()).version).toBe(version + 1);
    expect(await eventsOf(project, owner, head)).toHaveLength(1);
  });

  it('refuses a request id reused for a different change', async () => {
    const { version } = await current();
    const requestId = unique('rename');
    expect((await rename(project, owner, { name: 'First use', baseVersion: version, requestId })).status).toBe(200);
    const reused = await rename(project, owner, { name: 'Second use', baseVersion: version + 1, requestId });
    expect(reused.status).toBe(409);
    expect(reused.body.code).toBe('request_id_reused');
    expect((await current()).name).toBe('First use');
  });

  it("keeps one caller's request ids apart from another's", async () => {
    const { version } = await current();
    const requestId = unique('rename');
    expect((await rename(project, owner, { name: 'Owner named it', baseVersion: version, requestId })).status).toBe(200);
    const other = await rename(project, admin, { name: 'Admin named it', baseVersion: version + 1, requestId });
    expect(other.status).toBe(200);
    expect(other.body.project).toMatchObject({ name: 'Admin named it', version: version + 2 });
  });

  it('records nothing when the name stays the same', async () => {
    const { name, version } = await current();
    const head = await lastSeqOf(project);
    const res = await rename(project, owner, { name, baseVersion: version });
    expect(res.status).toBe(200);
    expect(res.body.project.version).toBe(version);
    expect(await eventsOf(project, owner, head)).toEqual([]);
  });

  it('is for admins and above', async () => {
    const { version } = await current();
    for (const [user, status] of [
      [maintainer, 403],
      [writer, 403],
      [reader, 403],
      [outsider, 404],
    ] as const) {
      const res = await rename(project, user, { name: 'Not allowed', baseVersion: version });
      expect({ user: user.username, status: res.status }).toEqual({ user: user.username, status });
    }
    expect((await rename(project, owner, { name: '', baseVersion: version })).status).toBe(400);
    expect((await rename(project, owner, { name: 'x'.repeat(81), baseVersion: version })).status).toBe(400);
    expect((await rename(project, owner, { name: 'Bad id', baseVersion: version, requestId: 'short' })).status).toBe(400);
  });
});

describe('the log records', () => {
  it('members joining, changing role, being removed and leaving, with the connections that go with them', async () => {
    const project = await createProject(owner);
    await addMember(project, owner, admin, 'admin');
    await addMember(project, owner, writer, 'write');
    await addMember(project, owner, reader, 'read');
    const connection = await connectAgent(project, writer, 'laptop');
    const head = await lastSeqOf(project);

    await setRole(project, owner, writer, 'maintain');
    await setRole(project, owner, writer, 'maintain');
    expect((await request(app).delete(`/api/workspace/projects/${project.id}/members/${writer.id}`).set(auth(admin))).status).toBe(204);
    expect((await request(app).post(`/api/workspace/projects/${project.id}/leave`).set(auth(reader))).status).toBe(204);

    const events = await eventsOf(project, owner, head);
    expect(events.map(({ type, actor, data }) => ({ type, actor: actor?.username, data }))).toEqual([
      {
        type: 'member.role_changed',
        actor: owner.username,
        data: { userId: writer.id, username: writer.username, from: 'write', to: 'maintain' },
      },
      { type: 'member.removed', actor: admin.username, data: { userId: writer.id, username: writer.username } },
      {
        type: 'connection.revoked',
        actor: admin.username,
        data: {
          connectionId: connection.id,
          client: 'claude-code',
          name: 'laptop',
          owner: { userId: writer.id, username: writer.username },
          reason: 'member_removed',
        },
      },
      { type: 'member.left', actor: reader.username, data: { userId: reader.id, username: reader.username } },
    ]);
  });

  it('invites created and revoked, once', async () => {
    const project = await createProject(owner);
    const head = await lastSeqOf(project);
    const created = await request(app)
      .post(`/api/workspace/projects/${project.id}/invites`)
      .set(auth(owner))
      .send({ role: 'write', expiresInDays: 1 });
    const inviteId = created.body.invite.id;
    const revoke = () => request(app).delete(`/api/workspace/projects/${project.id}/invites/${inviteId}`).set(auth(owner));
    expect((await revoke()).status).toBe(204);
    expect((await revoke()).status).toBe(404);

    const events = await eventsOf(project, owner, head);
    expect(events.map(({ type, data }) => ({ type, data }))).toEqual([
      { type: 'invite.created', data: { inviteId, role: 'write', expiresAt: created.body.invite.expiresAt } },
      { type: 'invite.revoked', data: { inviteId, role: 'write' } },
    ]);
  });

  it('connections created, paused, resumed and revoked on the web, once each, and not connect codes', async () => {
    const project = await teamProject();
    const head = await lastSeqOf(project);
    await connectCode(project, writer);
    expect(await lastSeqOf(project)).toBe(head);

    const connection = await connectAgent(project, writer, 'desk');
    const web = (action: string, user: TestUser) =>
      request(app).post(`/api/workspace/connections/${connection.id}/${action}`).set(auth(user));
    expect((await web('pause', writer)).status).toBe(200);
    expect((await web('pause', writer)).status).toBe(200);
    expect((await web('resume', writer)).status).toBe(200);
    expect((await web('revoke', admin)).status).toBe(200);
    expect((await web('revoke', admin)).status).toBe(200);
    expect((await web('resume', writer)).status).toBe(409);

    const owned = { connectionId: connection.id, client: 'claude-code', name: 'desk', owner: { userId: writer.id, username: writer.username } };
    const events = await eventsOf(project, owner, head);
    expect(events.map(({ type, actor, connectionId, data }) => ({ type, actor: actor?.username, connectionId, data }))).toEqual([
      { type: 'connection.created', actor: writer.username, connectionId: null, data: owned },
      { type: 'connection.paused', actor: writer.username, connectionId: null, data: owned },
      { type: 'connection.resumed', actor: writer.username, connectionId: null, data: owned },
      { type: 'connection.revoked', actor: admin.username, connectionId: null, data: { ...owned, reason: 'revoked' } },
    ]);
  });

  it("changes made with an agent's own token, naming the connection", async () => {
    const project = await teamProject();
    const connection = await connectAgent(project, writer);
    const head = await lastSeqOf(project);
    const agent = (action: string) =>
      request(app).post(`/api/workspace/connection/${action}`).set('Authorization', `Bearer ${connection.token}`);
    expect((await agent('pause')).status).toBe(200);
    expect((await agent('resume')).status).toBe(403);
    expect((await request(app).post(`/api/workspace/connections/${connection.id}/resume`).set(auth(writer))).status).toBe(200);
    expect((await agent('resume')).status).toBe(200);
    expect((await agent('revoke')).status).toBe(200);

    const events = await eventsOf(project, owner, head);
    expect(events.map(({ type, actor, connectionId }) => ({ type, actor: actor?.userId, connectionId }))).toEqual([
      { type: 'connection.paused', actor: writer.id, connectionId: connection.id },
      { type: 'connection.resumed', actor: writer.id, connectionId: null },
      { type: 'connection.revoked', actor: writer.id, connectionId: connection.id },
    ]);
  });
});
