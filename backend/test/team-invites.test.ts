import { createHash, randomUUID } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { db, pool } from '../src/db/client';
import { repositories, repositoryInvites, repositoryMembers, users, type RepositoryRole } from '../src/db/schema';
import { createApp } from '../src/http/app';
import { issueToken } from '../src/modules/auth/tokens';

/**
 * Invite links over HTTP: creating, listing and revoking them, the public
 * preview, joining, the race between joining and revoking, invite-only
 * sign-up and the server settings the sign-up page reads. Jeremy owns the
 * repository, Ada administers it, Mia maintains, Maya writes, Priya reads.
 */

const app = createApp();
const T = 15_000;
const DAY = 86_400_000;

type Who = 'owner' | 'admin' | 'maintainer' | 'writer' | 'reader' | 'outsider';
const NAMES: Record<Who, string> = {
  owner: 'jeremy',
  admin: 'ada',
  maintainer: 'mia',
  writer: 'maya',
  reader: 'priya',
  outsider: 'olly',
};
const ROLES: Record<Exclude<Who, 'outsider'>, RepositoryRole> = {
  owner: 'owner',
  admin: 'admin',
  maintainer: 'maintain',
  writer: 'write',
  reader: 'read',
};
const id = {} as Record<Who, string>;
const token = {} as Record<Who, string>;
let repositoryId = '';
let otherRepositoryId = '';

const SETTINGS = ['LOXO_SIGNUP', 'LOXO_REPOSITORY_SOURCES', 'LOXO_REPOSITORY_CREATORS'] as const;
const saved = Object.fromEntries(SETTINGS.map((key) => [key, process.env[key]]));

const as = (who: Who | { token: string }) => ({
  Authorization: `Bearer ${typeof who === 'string' ? token[who] : who.token}`,
});
const invitesPath = (repository = repositoryId) => `/api/repositories/${repository}/invites`;

function expectError(res: request.Response, status: number, code: string): void {
  expect({ status: res.status, code: res.body.code }).toEqual({ status, code });
}

let people = 0;
/** A fresh account outside the repository. */
async function newcomer(): Promise<{ id: string; token: string }> {
  people += 1;
  const name = `newcomer${people}`;
  const [row] = await db.insert(users).values({ email: `${name}@invites.test`, username: name, passwordHash: 'x' }).returning();
  return { id: row!.id, token: issueToken({ sub: row!.id, email: row!.email }) };
}

async function invite(
  role: string,
  who: Who = 'owner',
  extra: Record<string, unknown> = {}
): Promise<{ id: string; token: string; body: { invite: Record<string, unknown> } }> {
  const res = await request(app).post(invitesPath()).set(as(who)).send({ role, ...extra });
  expect(res.status).toBe(201);
  return { id: res.body.invite.id, token: res.body.token, body: res.body };
}

const accept = (link: string, who: Who | { token: string }) =>
  request(app).post(`/api/invites/${encodeURIComponent(link)}/accept`).set(as(who));

async function expire(inviteId: string): Promise<void> {
  await db.update(repositoryInvites).set({ expiresAt: sql`now() - interval '1 minute'` }).where(eq(repositoryInvites.id, inviteId));
}

async function membership(userId: string): Promise<{ role: RepositoryRole; addedBy: string | null } | null> {
  const [row] = await db
    .select({ role: repositoryMembers.role, addedBy: repositoryMembers.addedBy })
    .from(repositoryMembers)
    .where(and(eq(repositoryMembers.repositoryId, repositoryId), eq(repositoryMembers.userId, userId)));
  return row ?? null;
}

beforeAll(async () => {
  await pool.query('TRUNCATE TABLE users CASCADE');
  for (const who of Object.keys(NAMES) as Who[]) {
    const [row] = await db
      .insert(users)
      .values({ email: `${NAMES[who]}@invites.test`, username: NAMES[who], passwordHash: 'x' })
      .returning();
    id[who] = row!.id;
    token[who] = issueToken({ sub: row!.id, email: row!.email });
  }
  const [created, other] = await db
    .insert(repositories)
    .values([
      { userId: id.owner, name: 'ledger', rootPath: '/nonexistent/invites-ledger', fingerprint: 'f' },
      { userId: id.owner, name: 'atlas', rootPath: '/nonexistent/invites-atlas', fingerprint: 'g' },
    ])
    .returning();
  repositoryId = created!.id;
  otherRepositoryId = other!.id;
  await db.insert(repositoryMembers).values({ repositoryId: otherRepositoryId, userId: id.owner, role: 'owner', addedBy: id.owner });
});

beforeEach(async () => {
  await db.delete(repositoryInvites);
  await db.delete(repositoryMembers).where(eq(repositoryMembers.repositoryId, repositoryId));
  await db.insert(repositoryMembers).values(
    (Object.keys(ROLES) as (keyof typeof ROLES)[]).map((who) => ({
      repositoryId,
      userId: id[who],
      role: ROLES[who],
      addedBy: id.owner,
    }))
  );
});

afterEach(() => {
  for (const key of SETTINGS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
});

afterAll(async () => {
  await pool.query('TRUNCATE TABLE users CASCADE');
});

describe('creating, listing and revoking links', () => {
  it('returns the token once and keeps only its hash', { timeout: T }, async () => {
    const before = Date.now();
    const created = await invite('write');
    expect(created.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(created.body.invite).toEqual({
      id: created.id,
      role: 'write',
      createdBy: { userId: id.owner, username: 'jeremy' },
      expiresAt: expect.any(String),
      createdAt: expect.any(String),
    });
    const lifetime = new Date(created.body.invite.expiresAt as string).getTime() - before;
    expect(Math.abs(lifetime - 7 * DAY)).toBeLessThan(5 * 60_000);

    const [row] = await db.select().from(repositoryInvites).where(eq(repositoryInvites.id, created.id));
    expect(row!.tokenHash).toBe(createHash('sha256').update(created.token).digest('hex'));
    expect(JSON.stringify(row)).not.toContain(created.token);

    const listed = await request(app).get(invitesPath()).set(as('admin'));
    expect(listed.status).toBe(200);
    expect(listed.body.invites).toEqual([created.body.invite]);
    expect(JSON.stringify(listed.body)).not.toContain(created.token);
    expect(JSON.stringify(listed.body)).not.toContain('tokenHash');
  });

  it('accepts lifetimes of 1, 7 and 30 days and nothing else', { timeout: T }, async () => {
    for (const days of [1, 30]) {
      const created = await invite('read', 'owner', { expiresInDays: days });
      const lifetime = new Date(created.body.invite.expiresAt as string).getTime() - Date.now();
      expect(Math.abs(lifetime - days * DAY)).toBeLessThan(5 * 60_000);
    }
    for (const days of [0, 3, '7', 365]) {
      expectError(await request(app).post(invitesPath()).set(as('owner')).send({ role: 'read', expiresInDays: days }), 400, 'invalid_input');
    }
  });

  it('lists only links that still work, newest first', { timeout: T }, async () => {
    const first = await invite('read');
    const second = await invite('write', 'admin');
    const third = await invite('maintain');
    const expired = await invite('read');
    await expire(expired.id);
    expect((await request(app).delete(`${invitesPath()}/${second.id}`).set(as('owner'))).status).toBe(204);

    const listed = await request(app).get(invitesPath()).set(as('owner'));
    expect(listed.body.invites.map((i: { id: string }) => i.id)).toEqual([third.id, first.id]);
  });

  it('revokes a link once and only within its own repository', { timeout: T }, async () => {
    const created = await invite('read');
    const [foreign] = await db
      .insert(repositoryInvites)
      .values({ repositoryId: otherRepositoryId, tokenHash: 'foreign', role: 'read', createdBy: id.owner, expiresAt: new Date(Date.now() + DAY) })
      .returning();

    expectError(await request(app).delete(`${invitesPath()}/${foreign!.id}`).set(as('owner')), 404, 'invite_not_found');
    expectError(await request(app).delete(`${invitesPath()}/${randomUUID()}`).set(as('owner')), 404, 'invite_not_found');
    expectError(await request(app).delete(`${invitesPath()}/not-a-uuid`).set(as('owner')), 404, 'invite_not_found');

    expect((await request(app).delete(`${invitesPath()}/${created.id}`).set(as('admin'))).status).toBe(204);
    const [row] = await db.select().from(repositoryInvites).where(eq(repositoryInvites.id, created.id));
    expect(row!.revokedAt).toBeInstanceOf(Date);
    expectError(await request(app).delete(`${invitesPath()}/${created.id}`).set(as('owner')), 404, 'invite_not_found');
    const [untouched] = await db.select().from(repositoryInvites).where(eq(repositoryInvites.id, foreign!.id));
    expect(untouched!.revokedAt).toBeNull();
  });

  it('caps the role at the one below the creator: maintain for admins, admin for the owner, never owner', { timeout: T }, async () => {
    expectError(await request(app).post(invitesPath()).set(as('admin')).send({ role: 'admin' }), 403, 'role_too_high');
    expect((await request(app).post(invitesPath()).set(as('admin')).send({ role: 'maintain' })).status).toBe(201);
    expect((await request(app).post(invitesPath()).set(as('owner')).send({ role: 'admin' })).status).toBe(201);
    for (const who of ['owner', 'admin'] as const) {
      expectError(await request(app).post(invitesPath()).set(as(who)).send({ role: 'owner' }), 400, 'invalid_role');
    }
    expectError(await request(app).post(invitesPath()).set(as('owner')).send({ role: 'root' }), 400, 'invalid_role');
    expectError(await request(app).post(invitesPath()).set(as('owner')).send({}), 400, 'invalid_role');
    const roles = await db.select({ role: repositoryInvites.role }).from(repositoryInvites);
    expect(roles.map((r) => r.role).sort()).toEqual(['admin', 'maintain']);
  });

  it('refuses members below admin and hides the links from outsiders', { timeout: T }, async () => {
    const created = await invite('read');
    for (const who of ['maintainer', 'writer', 'reader'] as const) {
      expectError(await request(app).get(invitesPath()).set(as(who)), 403, 'forbidden');
      expectError(await request(app).post(invitesPath()).set(as(who)).send({ role: 'read' }), 403, 'forbidden');
      expectError(await request(app).delete(`${invitesPath()}/${created.id}`).set(as(who)), 403, 'forbidden');
    }
    expectError(await request(app).get(invitesPath()).set(as('outsider')), 404, 'not_found');
    expectError(await request(app).post(invitesPath()).set(as('outsider')).send({ role: 'read' }), 404, 'not_found');
    expectError(await request(app).delete(`${invitesPath()}/${created.id}`).set(as('outsider')), 404, 'not_found');
    expect(await db.select().from(repositoryInvites)).toHaveLength(1);
  });
});

describe('the link preview', () => {
  it('shows the repository, its owner, the role and the expiry without signing in', { timeout: T }, async () => {
    const created = await invite('write', 'admin');
    const res = await request(app).get(`/api/invites/${created.token}`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      repository: { id: repositoryId, name: 'ledger' },
      owner: { username: 'jeremy' },
      role: 'write',
      expiresAt: created.body.invite.expiresAt,
    });
  });

  it('tells unknown, expired and revoked links apart', { timeout: T }, async () => {
    expectError(await request(app).get('/api/invites/no-such-link'), 404, 'invite_not_found');
    expectError(await request(app).get(`/api/invites/${'x'.repeat(500)}`), 404, 'invite_not_found');

    const expired = await invite('read');
    await expire(expired.id);
    expectError(await request(app).get(`/api/invites/${expired.token}`), 410, 'invite_expired');

    const revoked = await invite('read');
    await request(app).delete(`${invitesPath()}/${revoked.id}`).set(as('owner'));
    expectError(await request(app).get(`/api/invites/${revoked.token}`), 410, 'invite_revoked');
  });
});

describe('joining through a link', () => {
  it("adds the newcomer with the link's role, credited to whoever made the link", { timeout: T }, async () => {
    const created = await invite('write', 'admin');
    const person = await newcomer();
    expectError(await request(app).get(`/api/repositories/${repositoryId}`).set(as(person)), 404, 'not_found');

    const res = await accept(created.token, person);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ repositoryId, role: 'write', alreadyMember: false });
    expect(await membership(person.id)).toEqual({ role: 'write', addedBy: id.admin });
    expect((await request(app).get(`/api/repositories/${repositoryId}`).set(as(person))).status).toBe(200);
    const members = await request(app).get(`/api/repositories/${repositoryId}/members`).set(as(person));
    expect(members.body.members.find((m: { userId: string }) => m.userId === person.id).addedBy).toEqual({
      userId: id.admin,
      username: 'ada',
    });
  });

  it('reports a second accept as already a member and leaves the role alone', { timeout: T }, async () => {
    const created = await invite('maintain');
    const person = await newcomer();
    expect((await accept(created.token, person)).body).toEqual({ repositoryId, role: 'maintain', alreadyMember: false });
    expect((await accept(created.token, person)).body).toEqual({ repositoryId, role: 'maintain', alreadyMember: true });
    expect(await membership(person.id)).toEqual({ role: 'maintain', addedBy: id.owner });
  });

  it('keeps an existing member at their role, neither down nor up', { timeout: T }, async () => {
    const low = await invite('read');
    const high = await invite('maintain');
    expect((await accept(low.token, 'admin')).body).toEqual({ repositoryId, role: 'admin', alreadyMember: true });
    expect((await accept(high.token, 'reader')).body).toEqual({ repositoryId, role: 'read', alreadyMember: true });
    expect((await accept(low.token, 'owner')).body).toEqual({ repositoryId, role: 'owner', alreadyMember: true });
    expect(await membership(id.admin)).toEqual({ role: 'admin', addedBy: id.owner });
    expect(await membership(id.reader)).toEqual({ role: 'read', addedBy: id.owner });
  });

  it('lets several people use the same link', { timeout: T }, async () => {
    const created = await invite('read');
    for (let i = 0; i < 3; i += 1) {
      const person = await newcomer();
      expect((await accept(created.token, person)).body).toEqual({ repositoryId, role: 'read', alreadyMember: false });
    }
  });

  it('refuses expired, revoked and unknown links, and needs a signed-in account', { timeout: T }, async () => {
    const person = await newcomer();
    const expired = await invite('write');
    await expire(expired.id);
    expectError(await accept(expired.token, person), 410, 'invite_expired');

    const revoked = await invite('write');
    await request(app).delete(`${invitesPath()}/${revoked.id}`).set(as('owner'));
    expectError(await accept(revoked.token, person), 410, 'invite_revoked');

    expectError(await accept('no-such-link', person), 404, 'invite_not_found');
    const valid = await invite('write');
    expectError(await request(app).post(`/api/invites/${valid.token}/accept`), 401, 'unauthorized');
    expect(await membership(person.id)).toBeNull();
  });
});

describe('joining and revoking at the same time', () => {
  it('makes a join wait for a revoke in flight, then refuses it', { timeout: T }, async () => {
    const created = await invite('write');
    const person = await newcomer();
    const revoker = await pool.connect();
    try {
      await revoker.query('BEGIN');
      await revoker.query('SELECT id FROM repository_invites WHERE id = $1 FOR UPDATE', [created.id]);
      await revoker.query('UPDATE repository_invites SET revoked_at = now() WHERE id = $1', [created.id]);

      let settled = false;
      const joining = accept(created.token, person).then((res) => {
        settled = true;
        return res;
      });
      await new Promise((r) => setTimeout(r, 400));
      expect(settled).toBe(false);

      await revoker.query('COMMIT');
      expectError(await joining, 410, 'invite_revoked');
    } finally {
      await revoker.query('ROLLBACK').catch(() => undefined);
      revoker.release();
    }
    expect(await membership(person.id)).toBeNull();
  });

  it('never lets a link join anyone once a racing revoke has committed', { timeout: 60_000 }, async () => {
    const outcomes = { joined: 0, refused: 0 };
    const later = <R>(ms: number, start: () => PromiseLike<R>) =>
      new Promise<R>((resolve, reject) => setTimeout(() => start().then(resolve, reject), ms));
    // Odd rounds hold the join back, even rounds the revoke; the larger skews settle the order outright.
    const SKEWS_MS = [0, 2, 5, 10, 40];
    for (let round = 0; round < 30; round += 1) {
      const created = await invite('write');
      const person = await newcomer();
      const skew = SKEWS_MS[Math.floor(round / 2) % SKEWS_MS.length]!;
      const [joined, revoked] = await Promise.all([
        later(round % 2 === 1 ? skew : 0, () => accept(created.token, person)),
        later(round % 2 === 0 ? skew : 0, () => request(app).delete(`${invitesPath()}/${created.id}`).set(as('owner'))),
      ]);
      expect(revoked.status).toBe(204);
      if (joined.status === 200) {
        outcomes.joined += 1;
        expect(await membership(person.id)).toEqual({ role: 'write', addedBy: id.owner });
      } else {
        outcomes.refused += 1;
        expectError(joined, 410, 'invite_revoked');
        expect(await membership(person.id)).toBeNull();
      }
      const late = await newcomer();
      expectError(await accept(created.token, late), 410, 'invite_revoked');
      expect(await membership(late.id)).toBeNull();
    }
    expect(outcomes.joined).toBeGreaterThan(0);
    expect(outcomes.refused).toBeGreaterThan(0);
  });
});

describe('invite-only sign-up', () => {
  const signUp = (name: string, inviteToken?: string) =>
    request(app)
      .post('/auth/register')
      .send({ email: `${name}@signup.test`, username: name, password: 'a-strong-password', ...(inviteToken === undefined ? {} : { inviteToken }) });

  it('opens an account only for someone holding a link that still works, without joining', { timeout: T }, async () => {
    process.env.LOXO_SIGNUP = 'invite';
    expectError(await signUp('nolink'), 403, 'signup_closed');
    expectError(await signUp('badlink', 'not-a-real-link'), 403, 'signup_closed');

    const expired = await invite('write');
    await expire(expired.id);
    expectError(await signUp('latelink', expired.token), 403, 'signup_closed');

    const revoked = await invite('write');
    await request(app).delete(`${invitesPath()}/${revoked.id}`).set(as('owner'));
    expectError(await signUp('revokedlink', revoked.token), 403, 'signup_closed');
    expect(await db.select().from(users).where(eq(users.username, 'latelink'))).toEqual([]);

    const valid = await invite('write');
    const res = await signUp('withlink', valid.token);
    expect(res.status).toBe(201);
    expect(await membership(res.body.user.id)).toBeNull();
    const joined = await accept(valid.token, { token: res.body.token });
    expect(joined.body).toEqual({ repositoryId, role: 'write', alreadyMember: false });
  });

  it('ignores the link when sign-up is open', { timeout: T }, async () => {
    process.env.LOXO_SIGNUP = 'open';
    const res = await signUp('openlink', 'not-a-real-link');
    expect(res.status).toBe(201);
    expect(await membership(res.body.user.id)).toBeNull();
  });
});

describe('server settings', () => {
  it('reports sign-up, operator, repository sources and creators as configured', { timeout: T }, async () => {
    await db.update(users).set({ isOperator: false }).where(eq(users.isOperator, true));
    process.env.LOXO_SIGNUP = 'open';
    process.env.LOXO_REPOSITORY_SOURCES = 'directory,github';
    process.env.LOXO_REPOSITORY_CREATORS = 'all';
    const first = await request(app).get('/auth/server');
    expect(first.status).toBe(200);
    expect(first.body).toEqual({
      signup: 'open',
      operatorExists: false,
      repositorySources: ['github', 'directory'],
      repositoryCreators: 'all',
    });

    process.env.LOXO_SIGNUP = 'invite';
    delete process.env.LOXO_REPOSITORY_SOURCES;
    delete process.env.LOXO_REPOSITORY_CREATORS;
    await db.update(users).set({ isOperator: true }).where(eq(users.id, id.owner));
    try {
      const second = await request(app).get('/auth/server');
      expect(second.body).toEqual({
        signup: 'invite',
        operatorExists: true,
        repositorySources: ['github'],
        repositoryCreators: 'operator',
      });
    } finally {
      await db.update(users).set({ isOperator: false }).where(eq(users.id, id.owner));
    }
  });
});
