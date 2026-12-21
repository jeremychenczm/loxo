import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { assertRequiredEnv } from '../src/config';
import { db } from '../src/db/client';
import { operatorSetupTokens, repositoryMembers, users } from '../src/db/schema';
import { createApp } from '../src/http/app';
import { issueOperatorSetupToken } from '../src/modules/auth/operator.service';
import { initFixtureRepo, makeSandbox, removeSandbox } from './fixtures/git-repo';

const app = createApp();
const run = randomUUID().slice(0, 8);
const PASSWORD = 'a-strong-password';

const SETTINGS = ['LOXO_SIGNUP', 'LOXO_REPOSITORY_SOURCES', 'LOXO_REPOSITORY_CREATORS'] as const;
const saved = Object.fromEntries(SETTINGS.map((key) => [key, process.env[key]]));

let sandbox = '';
let repoCount = 0;

async function clearOperator(): Promise<void> {
  await db.update(users).set({ isOperator: false }).where(eq(users.isOperator, true));
  await db.delete(operatorSetupTokens);
}

async function register(name: string): Promise<{ id: string; token: string }> {
  const res = await request(app)
    .post('/auth/register')
    .send({ email: `${name}-${run}@operator.test`, username: `${name}${run}`, password: PASSWORD });
  expect(res.status).toBe(201);
  return { id: res.body.user.id, token: res.body.token };
}

function setup(body: Record<string, unknown>) {
  return request(app).post('/auth/setup').send(body);
}

async function fixtureRepo(): Promise<string> {
  repoCount += 1;
  return initFixtureRepo(path.join(sandbox, `repo-${repoCount}`), { 'README.md': '# operator\n' });
}

function createRepo(token: string, rootPath: string) {
  return request(app).post('/api/repositories').set('Authorization', `Bearer ${token}`).send({ rootPath });
}

beforeAll(async () => {
  sandbox = makeSandbox('operator');
  await clearOperator();
});

afterEach(() => {
  for (const key of SETTINGS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
});

afterAll(async () => {
  await clearOperator();
  removeSandbox(sandbox);
});

describe('operator setup', () => {
  it('issues tokens only while no operator exists and accepts one of them once', async () => {
    await clearOperator();
    const first = await issueOperatorSetupToken();
    const second = await issueOperatorSetupToken();
    expect(first).toBeTruthy();
    expect(second).toBeTruthy();
    expect(second).not.toBe(first);

    const wrong = await setup({ token: 'not-a-token', email: `op-${run}@operator.test`, password: PASSWORD, username: `op${run}` });
    expect(wrong.status).toBe(403);
    expect(wrong.body.code).toBe('invalid_setup_token');

    const made = await setup({ token: second, email: `op-${run}@operator.test`, password: PASSWORD, username: `op${run}` });
    expect(made.status).toBe(201);
    expect(made.body.user).toMatchObject({ email: `op-${run}@operator.test`, isOperator: true });
    expect(await db.select().from(operatorSetupTokens)).toEqual([]);

    const me = await request(app).get('/auth/me').set('Authorization', `Bearer ${made.body.token}`);
    expect(me.body.user.isOperator).toBe(true);

    const again = await setup({ token: first, email: `op2-${run}@operator.test`, password: PASSWORD, username: `optwo${run}` });
    expect(again.status).toBe(409);
    expect(again.body.code).toBe('operator_exists');
    expect(await issueOperatorSetupToken()).toBeNull();
  });

  it('refuses an expired token and promotes an existing account only with its password', async () => {
    await clearOperator();
    const stale = await issueOperatorSetupToken();
    await db.update(operatorSetupTokens).set({ expiresAt: new Date(Date.now() - 1000) });
    const expired = await setup({ token: stale, email: `late-${run}@operator.test`, password: PASSWORD, username: `late${run}` });
    expect(expired.status).toBe(403);
    expect(expired.body.code).toBe('invalid_setup_token');

    const person = await register('promoted');
    const token = await issueOperatorSetupToken();
    const badPassword = await setup({ token, email: `promoted-${run}@operator.test`, password: 'not-the-password' });
    expect(badPassword.status).toBe(401);

    const promoted = await setup({ token, email: `promoted-${run}@operator.test`, password: PASSWORD });
    expect(promoted.status).toBe(200);
    expect(promoted.body.user).toMatchObject({ id: person.id, isOperator: true });
  });

  it('asks for a username only when the account is new', async () => {
    await clearOperator();
    const token = await issueOperatorSetupToken();
    const res = await setup({ token, email: `nameless-${run}@operator.test`, password: PASSWORD });
    expect(res.status).toBe(400);
    expect(await db.select().from(users).where(eq(users.isOperator, true))).toEqual([]);
  });

  it('makes exactly one operator when two setups race', async () => {
    await clearOperator();
    const token = await issueOperatorSetupToken();
    const results = await Promise.all(
      ['racea', 'raceb'].map((name) =>
        setup({ token, email: `${name}-${run}@operator.test`, password: PASSWORD, username: `${name}${run}` })
      )
    );
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(await db.select({ id: users.id }).from(users).where(eq(users.isOperator, true))).toHaveLength(1);
  });
});

describe('sign-up mode', () => {
  it('turns registration off without an invitation when set to invite', async () => {
    process.env.LOXO_SIGNUP = 'invite';
    const res = await request(app)
      .post('/auth/register')
      .send({ email: `closed-${run}@operator.test`, username: `closed${run}`, password: PASSWORD });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('signup_closed');

    process.env.LOXO_SIGNUP = 'open';
    await register('opened');
  });

  it('refuses to start with a setting it does not know', () => {
    process.env.LOXO_SIGNUP = 'closed';
    expect(() => assertRequiredEnv()).toThrow(/LOXO_SIGNUP/);
    process.env.LOXO_SIGNUP = 'open';
    process.env.LOXO_REPOSITORY_SOURCES = 'github,svn';
    expect(() => assertRequiredEnv()).toThrow(/svn/);
    process.env.LOXO_REPOSITORY_SOURCES = 'github';
    process.env.LOXO_REPOSITORY_CREATORS = 'everyone';
    expect(() => assertRequiredEnv()).toThrow(/LOXO_REPOSITORY_CREATORS/);
  });
});

describe('repository creation', () => {
  let operator: { id: string; token: string };
  let person: { id: string; token: string };

  beforeAll(async () => {
    await clearOperator();
    const token = await issueOperatorSetupToken();
    const made = await setup({ token, email: `owner-${run}@operator.test`, password: PASSWORD, username: `owner${run}` });
    operator = { id: made.body.user.id, token: made.body.token };
    person = await register('plain');
  });

  it('lets only the operator create a repository by default', async () => {
    process.env.LOXO_REPOSITORY_SOURCES = 'github,directory';
    delete process.env.LOXO_REPOSITORY_CREATORS;
    const refused = await createRepo(person.token, await fixtureRepo());
    expect(refused.status).toBe(403);

    const created = await createRepo(operator.token, await fixtureRepo());
    expect(created.status).toBe(201);
    const members = await db
      .select({ userId: repositoryMembers.userId, role: repositoryMembers.role })
      .from(repositoryMembers)
      .where(eq(repositoryMembers.repositoryId, created.body.repository.id));
    expect(members).toEqual([{ userId: operator.id, role: 'owner' }]);
  });

  it('registers a path once on the server, whoever registers it', async () => {
    process.env.LOXO_REPOSITORY_SOURCES = 'github,directory';
    process.env.LOXO_REPOSITORY_CREATORS = 'all';
    const repo = await fixtureRepo();
    expect((await createRepo(operator.token, repo)).status).toBe(201);
    const twice = await createRepo(person.token, repo);
    expect(twice.status).toBe(409);
    expect(twice.body.code).toBe('repository_exists');
  });

  it('refuses a directory when only GitHub is enabled, even for the operator', async () => {
    delete process.env.LOXO_REPOSITORY_SOURCES;
    const res = await createRepo(operator.token, await fixtureRepo());
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('source_not_enabled');
  });
});
