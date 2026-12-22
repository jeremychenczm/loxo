import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sealSecret } from '../src/crypto/secretbox';
import { db } from '../src/db/client';
import { repositories, repositoryMembers } from '../src/db/schema';
import { createApp } from '../src/http/app';
import { git, initFixtureRepo, makeSandbox, removeSandbox } from './fixtures/git-repo';

const app = createApp();
const T = 60_000;
const run = randomUUID().slice(0, 8);
const PASSWORD = 'a-strong-password';
const TOKEN = `ghp_${randomBytes(18).toString('hex')}`;

let sandbox = '';
let creator: { id: string; token: string };
let maya: { id: string; token: string; email: string };

async function register(name: string): Promise<{ id: string; token: string; email: string }> {
  const email = `${name}-${run}@clone.test`;
  const res = await request(app).post('/auth/register').send({ email, username: `${name}${run}`, password: PASSWORD });
  expect(res.status).toBe(201);
  return { id: res.body.user.id, token: res.body.token, email };
}

function bearer(token: string) {
  return { Authorization: `Bearer ${token}` };
}

beforeAll(async () => {
  sandbox = makeSandbox('sources');
  creator = await register('creator');
  maya = await register('maya');
}, T);

afterAll(() => removeSandbox(sandbox));

describe('registering a directory', () => {
  it('refuses a folder that is not a Git repository or has no commits, with a hint', { timeout: T }, async () => {
    const plain = path.join(sandbox, 'plain-folder');
    fs.mkdirSync(plain, { recursive: true });
    fs.writeFileSync(path.join(plain, 'notes.txt'), 'hello\n');
    const notGit = await request(app).post('/api/repositories').set(bearer(creator.token)).send({ rootPath: plain });
    expect(notGit.status).toBe(400);
    expect(notGit.body.code).toBe('not_a_repository');
    expect(notGit.body.message).toMatch(/git init/);
    expect(notGit.body.message).toMatch(/first commit/);
    expect(fs.readdirSync(plain)).toEqual(['notes.txt']);

    const unborn = path.join(sandbox, 'unborn-repo');
    fs.mkdirSync(unborn, { recursive: true });
    await git(unborn, 'init', '-b', 'main');
    const noCommits = await request(app).post('/api/repositories').set(bearer(creator.token)).send({ rootPath: unborn });
    expect(noCommits.status).toBe(400);
    expect(noCommits.body.code).toBe('no_commits');
    expect(noCommits.body.message).toMatch(/git init/);
    expect(noCommits.body.message).toMatch(/first commit/);
    expect(await git(unborn, 'rev-list', '-n', '1', '--all')).toBe('');
  });
});

describe('repository responses', () => {
  it('never carry the token and give each viewer their own role', { timeout: T }, async () => {
    const folder = await initFixtureRepo(path.join(sandbox, 'serialized'));
    const created = await request(app).post('/api/repositories').set(bearer(creator.token)).send({ rootPath: folder });
    expect(created.status).toBe(201);
    expect(created.body.repository).toMatchObject({ source: 'directory', remoteUrl: null, hasRemoteToken: false, role: 'owner' });
    const id = created.body.repository.id as string;
    const envelope = sealSecret(TOKEN);
    await db.update(repositories).set({ remoteTokenEncrypted: envelope }).where(eq(repositories.id, id));
    await db.insert(repositoryMembers).values({ repositoryId: id, userId: maya.id, role: 'read', addedBy: creator.id });

    const asOwner = [
      await request(app).get('/api/repositories').set(bearer(creator.token)),
      await request(app).get(`/api/repositories/${id}`).set(bearer(creator.token)),
      await request(app).patch(`/api/repositories/${id}`).set(bearer(creator.token)).send({ name: 'Serialized' }),
    ];
    const asReader = [
      await request(app).get('/api/repositories').set(bearer(maya.token)),
      await request(app).get(`/api/repositories/${id}`).set(bearer(maya.token)),
    ];
    for (const response of [...asOwner, ...asReader]) {
      expect(response.status).toBe(200);
      const text = JSON.stringify(response.body);
      expect(text).not.toContain('remoteTokenEncrypted');
      expect(text).not.toContain(envelope);
      expect(text).not.toContain(TOKEN);
    }
    const pick = (res: request.Response) =>
      res.body.repository ?? res.body.repositories.find((r: { id: string }) => r.id === id);
    for (const res of asOwner) expect(pick(res)).toMatchObject({ hasRemoteToken: true, role: 'owner' });
    for (const res of asReader) expect(pick(res)).toMatchObject({ hasRemoteToken: true, role: 'read' });
  });
});
