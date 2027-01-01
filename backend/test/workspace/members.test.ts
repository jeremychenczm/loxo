import { eq, sql } from 'drizzle-orm';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';
import { db } from '../../src/db/client';
import { hashSecret } from '../../src/modules/workspace/secrets';
import { agentConnections, projectInvites } from '../../src/modules/workspace/schema';
import { addMember, app, auth, connectAgent, createProject, signUp, type TestProject, type TestUser } from './support';

let owner: TestUser;
let admin: TestUser;
let maintainer: TestUser;
let writer: TestUser;
let project: TestProject;

beforeAll(async () => {
  owner = await signUp('owner');
  admin = await signUp('admin');
  maintainer = await signUp('maintainer');
  writer = await signUp('writer');
  project = await createProject(owner);
  await addMember(project, owner, admin, 'admin');
  await addMember(project, owner, maintainer, 'maintain');
  await addMember(project, owner, writer, 'write');
});

const members = (id: string, user: TestUser) => request(app).get(`/api/workspace/projects/${id}/members`).set(auth(user));

describe('invite links', () => {
  it('show the project before sign-in and add whoever accepts with the link role', async () => {
    const created = await request(app)
      .post(`/api/workspace/projects/${project.id}/invites`)
      .set(auth(admin))
      .send({ role: 'write', expiresInDays: 1 });
    expect(created.status).toBe(201);

    const preview = await request(app).get(`/api/workspace/invites/${created.body.token}`);
    expect(preview.status).toBe(200);
    expect(preview.body).toMatchObject({
      project: { id: project.id, repository: project.repository },
      invitedBy: { username: admin.username },
      role: 'write',
    });

    const newcomer = await signUp('newcomer');
    const accepted = await request(app).post(`/api/workspace/invites/${created.body.token}/accept`).set(auth(newcomer));
    expect(accepted.body).toEqual({ projectId: project.id, role: 'write', alreadyMember: false });

    const again = await request(app).post(`/api/workspace/invites/${created.body.token}/accept`).set(auth(owner));
    expect(again.body).toEqual({ projectId: project.id, role: 'owner', alreadyMember: true });
  });

  it('stop working once revoked or expired', async () => {
    const revoked = await request(app).post(`/api/workspace/projects/${project.id}/invites`).set(auth(owner)).send({ role: 'read' });
    const gone = await request(app)
      .delete(`/api/workspace/projects/${project.id}/invites/${revoked.body.invite.id}`)
      .set(auth(owner));
    expect(gone.status).toBe(204);
    expect((await request(app).get(`/api/workspace/invites/${revoked.body.token}`)).body.code).toBe('invite_revoked');

    const expired = await request(app).post(`/api/workspace/projects/${project.id}/invites`).set(auth(owner)).send({ role: 'read' });
    await db
      .update(projectInvites)
      .set({ expiresAt: sql`now() - interval '1 minute'` })
      .where(eq(projectInvites.tokenHash, hashSecret(expired.body.token)));
    const late = await signUp('late');
    const res = await request(app).post(`/api/workspace/invites/${expired.body.token}/accept`).set(auth(late));
    expect(res.status).toBe(410);
    expect(res.body.code).toBe('invite_expired');

    expect((await request(app).get('/api/workspace/invites/no-such-token')).status).toBe(404);
  });

  it('grant only roles below the inviter: an admin up to maintain, the owner up to admin', async () => {
    const tooHigh = await request(app).post(`/api/workspace/projects/${project.id}/invites`).set(auth(admin)).send({ role: 'admin' });
    expect(tooHigh.status).toBe(403);
    expect(tooHigh.body.code).toBe('role_too_high');
    const fine = await request(app).post(`/api/workspace/projects/${project.id}/invites`).set(auth(owner)).send({ role: 'admin' });
    expect(fine.status).toBe(201);
    const maintain = await request(app).post(`/api/workspace/projects/${project.id}/invites`).set(auth(maintainer)).send({ role: 'read' });
    expect(maintain.status).toBe(403);
  });
});

describe('managing members', () => {
  it('lists everyone, owner first', async () => {
    const res = await members(project.id, writer);
    expect(res.status).toBe(200);
    expect(res.body.members[0]).toMatchObject({ userId: owner.id, role: 'owner' });
  });

  it('changes roles only below the manager, never their own', async () => {
    const person = await signUp('person');
    await addMember(project, owner, person, 'read');

    const promote = await request(app)
      .patch(`/api/workspace/projects/${project.id}/members/${person.id}`)
      .set(auth(admin))
      .send({ role: 'maintain' });
    expect(promote.body.member).toMatchObject({ userId: person.id, role: 'maintain' });

    const self = await request(app)
      .patch(`/api/workspace/projects/${project.id}/members/${admin.id}`)
      .set(auth(admin))
      .send({ role: 'maintain' });
    expect(self.body.code).toBe('cannot_change_self');

    const peer = await request(app)
      .patch(`/api/workspace/projects/${project.id}/members/${owner.id}`)
      .set(auth(admin))
      .send({ role: 'read' });
    expect(peer.body.code).toBe('role_too_high');
  });

  it("revokes a removed member's agent connections", async () => {
    const leaving = await signUp('leaving');
    await addMember(project, owner, leaving, 'write');
    const connection = await connectAgent(project, leaving);

    const removed = await request(app).delete(`/api/workspace/projects/${project.id}/members/${leaving.id}`).set(auth(admin));
    expect(removed.status).toBe(204);
    const [row] = await db.select().from(agentConnections).where(eq(agentConnections.id, connection.id));
    expect(row).toMatchObject({ status: 'revoked', revokedBy: admin.id });
    expect((await members(project.id, leaving)).status).toBe(404);
  });

  it('lets anyone but the owner leave, taking their connections with them', async () => {
    const quitter = await signUp('quitter');
    await addMember(project, owner, quitter, 'write');
    const connection = await connectAgent(project, quitter);

    expect((await request(app).post(`/api/workspace/projects/${project.id}/leave`).set(auth(quitter))).status).toBe(204);
    const [row] = await db.select().from(agentConnections).where(eq(agentConnections.id, connection.id));
    expect(row!.status).toBe('revoked');

    const ownerLeaves = await request(app).post(`/api/workspace/projects/${project.id}/leave`).set(auth(owner));
    expect(ownerLeaves.status).toBe(409);
    expect(ownerLeaves.body.code).toBe('owner_cannot_leave');
  });
});
