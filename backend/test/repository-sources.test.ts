import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { openSecret, sealSecret } from '../src/crypto/secretbox';
import { db } from '../src/db/client';
import { operatorSetupTokens, repositories, repositoryMembers, users } from '../src/db/schema';
import { createApp } from '../src/http/app';
import { redactToken, remoteGitEnv } from '../src/modules/code-workspaces/git-remote';
import { localGitDriver } from '../src/modules/code-workspaces/local-git-driver';
import { parseRemoteUrl } from '../src/modules/repositories/remote-url';
import { storage } from '../src/storage/layout';
import { git, initFixtureRepo, makeSandbox, removeSandbox } from './fixtures/git-repo';
import { startGitHttpServer, type GitHttpServer } from './support/git-http-server';

const app = createApp();
const T = 60_000;
const run = randomUUID().slice(0, 8);
const PASSWORD = 'a-strong-password';
const TOKEN = `ghp_${randomBytes(18).toString('hex')}`;
const WRONG_TOKEN = `ghp_${randomBytes(18).toString('hex')}`;
const HEADER_VALUE = Buffer.from(`x-access-token:${TOKEN}`).toString('base64');

const SETTINGS = ['LOXO_REPOSITORY_SOURCES', 'LOXO_REPOSITORY_CREATORS', 'HOME', 'USERPROFILE'] as const;
const saved = Object.fromEntries(SETTINGS.map((key) => [key, process.env[key]]));

let sandbox = '';
let remotesRoot = '';
let server: GitHttpServer;
/** A second host the main server redirects one remote to. */
let elsewhere: GitHttpServer;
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

function clone(body: Record<string, unknown>, token = creator.token) {
  return request(app).post('/api/repositories').set(bearer(token)).send({ source: 'github', ...body });
}

/** A bare repository served by the test server, with a README commit on `main` and the given extra branches. */
async function remote(name: string, options: { branches?: string[]; head?: string } = {}): Promise<string> {
  const work = await initFixtureRepo(path.join(sandbox, 'work', name), { 'README.md': `# ${name}\n` });
  for (const branch of options.branches ?? []) await git(work, 'branch', branch);
  const bare = path.join(remotesRoot, name);
  await git(sandbox, 'clone', '--bare', '--quiet', work, bare);
  if (options.head) await git(bare, 'symbolic-ref', 'HEAD', `refs/heads/${options.head}`);
  return `${server.origin}/${name}`;
}

async function emptyRemote(name: string): Promise<string> {
  await git(sandbox, 'init', '--bare', '--quiet', path.join(remotesRoot, name));
  return `${server.origin}/${name}`;
}

function cloneDirectories(): string[] {
  return fs.readdirSync(storage.repositoriesRoot()).sort();
}

async function rowsFor(url: string) {
  return db.select().from(repositories).where(eq(repositories.remoteUrl, url));
}

function samePath(a: string, b: string): boolean {
  const norm = (p: string) => path.resolve(p).replace(/\\/g, '/').toLowerCase();
  return norm(a) === norm(b);
}

/** Every text file under `.git` except object storage. */
function gitMetadata(root: string): string {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== 'objects') walk(full);
      } else if (fs.statSync(full).size < 1_000_000) {
        out.push(fs.readFileSync(full, 'latin1'));
      }
    }
  };
  walk(path.join(root, '.git'));
  return out.join('\n');
}

async function closedPort(): Promise<number> {
  const probe = http.createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address() as AddressInfo;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

beforeAll(async () => {
  sandbox = makeSandbox('clone');
  remotesRoot = path.join(sandbox, 'remotes');
  fs.mkdirSync(remotesRoot, { recursive: true });
  elsewhere = await startGitHttpServer({ projectRoot: remotesRoot });
  server = await startGitHttpServer({
    projectRoot: remotesRoot,
    protectedRepos: { 'private.git': TOKEN, 'private-home.git': TOKEN },
    redirects: {
      'moved.git': `${elsewhere.origin}/moved-target.git`,
      'moved-public.git': `${elsewhere.origin}/moved-target.git`,
    },
  });
  creator = await register('creator');
  maya = await register('maya');
}, T);

afterEach(() => {
  for (const key of SETTINGS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
});

afterAll(async () => {
  await server?.close();
  await elsewhere?.close();
  removeSandbox(sandbox);
});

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

describe('cloning a GitHub repository', () => {
  it('clones into platform storage and records a credential-free remote', { timeout: T }, async () => {
    const url = await remote('public.git');
    const res = await clone({ url });
    expect(res.status).toBe(201);
    const repo = res.body.repository;
    expect(repo).toMatchObject({
      name: 'public',
      source: 'github',
      remoteUrl: url,
      defaultBranch: 'main',
      hasRemoteToken: false,
      role: 'owner',
      userId: creator.id,
    });
    expect(repo).not.toHaveProperty('remoteTokenEncrypted');
    expect(samePath(repo.rootPath, storage.repositoryClone(repo.id))).toBe(true);

    const root = repo.rootPath as string;
    expect(await git(root, 'rev-parse', 'HEAD')).toBe(await git(path.join(remotesRoot, 'public.git'), 'rev-parse', 'main'));
    expect(await git(root, 'symbolic-ref', '--short', 'HEAD')).toBe('main');
    expect(await git(root, 'config', '--get', 'remote.origin.url')).toBe(url);
    expect(await git(root, 'status', '--porcelain')).toBe('');
    const info = await localGitDriver.inspectRepository({ rootPath: root, baseRef: 'main' });
    expect(repo.fingerprint).toBe(info.fingerprint);

    const [row] = await rowsFor(url);
    expect(row).toMatchObject({ source: 'github', remoteTokenEncrypted: null, userId: creator.id });
    const members = await db
      .select({ userId: repositoryMembers.userId, role: repositoryMembers.role })
      .from(repositoryMembers)
      .where(eq(repositoryMembers.repositoryId, repo.id));
    expect(members).toEqual([{ userId: creator.id, role: 'owner' }]);
    expect(cloneDirectories().filter((name) => name.startsWith('.'))).toEqual([]);
  });

  it('opens a private repository with its token, which never lands on disk or in a response', { timeout: T }, async () => {
    const url = await remote('private.git');
    const before = cloneDirectories();

    const anonymous = await clone({ url });
    expect(anonymous.status).toBe(422);
    expect(anonymous.body.code).toBe('clone_failed');

    const wrong = await clone({ url, token: WRONG_TOKEN });
    expect(wrong.status).toBe(422);
    expect(wrong.body.code).toBe('clone_failed');
    expect(wrong.body.message).toMatch(/access was denied/);
    expect(JSON.stringify(wrong.body)).not.toContain(WRONG_TOKEN);
    expect(cloneDirectories()).toEqual(before);
    expect(await rowsFor(url)).toEqual([]);

    const res = await clone({ url, token: TOKEN });
    expect(res.status).toBe(201);
    expect(res.body.repository).toMatchObject({ hasRemoteToken: true, remoteUrl: url });
    expect(res.body.repository).not.toHaveProperty('remoteTokenEncrypted');
    expect(server.authorizations).toContain(`Basic ${HEADER_VALUE}`);

    const root = res.body.repository.rootPath as string;
    const config = fs.readFileSync(path.join(root, '.git', 'config'), 'utf8');
    expect(config).not.toContain(TOKEN);
    expect(config).not.toMatch(/extraheader/i);
    expect(config).not.toMatch(/authorization/i);
    expect(gitMetadata(root)).not.toContain(TOKEN);
    expect(gitMetadata(root)).not.toContain(HEADER_VALUE);

    const [row] = await rowsFor(url);
    expect(row!.remoteTokenEncrypted).not.toContain(TOKEN);
    expect(openSecret(row!.remoteTokenEncrypted!)).toBe(TOKEN);

    const id = res.body.repository.id as string;
    const responses = [
      res,
      await request(app).get('/api/repositories').set(bearer(creator.token)),
      await request(app).get(`/api/repositories/${id}`).set(bearer(creator.token)),
      await request(app).patch(`/api/repositories/${id}`).set(bearer(creator.token)).send({ name: 'Private' }),
    ];
    for (const response of responses) {
      expect(response.status).toBeLessThan(300);
      expect(JSON.stringify(response.body)).not.toContain(TOKEN);
      expect(JSON.stringify(response.body)).not.toContain('remoteTokenEncrypted');
      expect(JSON.stringify(response.body)).not.toContain(row!.remoteTokenEncrypted!);
    }
    const listed = responses[1]!.body.repositories.find((r: { id: string }) => r.id === id);
    expect(listed).toMatchObject({ hasRemoteToken: true, role: 'owner', source: 'github' });
    expect(responses[2]!.body.repository).toMatchObject({ hasRemoteToken: true, role: 'owner' });
    expect(responses[3]!.body.repository).toMatchObject({ name: 'Private', hasRemoteToken: true, role: 'owner' });
  });

  it('never carries the token through a redirect, while a public clone may follow one', { timeout: T }, async () => {
    await remote('moved-target.git');
    const seenBefore = elsewhere.authorizations.length;
    const withToken = await clone({ url: `${server.origin}/moved.git`, token: TOKEN });
    expect(withToken.status).toBe(422);
    expect(withToken.body.code).toBe('clone_failed');
    expect(withToken.body.message).toMatch(/not found at this address/);
    expect(elsewhere.authorizations.slice(seenBefore).join('\n')).not.toContain(HEADER_VALUE);
    expect(await rowsFor(`${server.origin}/moved.git`)).toEqual([]);

    const followed = await clone({ url: `${server.origin}/moved-public.git` });
    expect(followed.status).toBe(201);
    expect(followed.body.repository.remoteUrl).toBe(`${server.origin}/moved-public.git`);
    expect(elsewhere.authorizations.length).toBeGreaterThan(seenBefore);
  });

  it('gives an empty remote its default branch with one empty commit, not pushed', { timeout: T }, async () => {
    const url = await emptyRemote('empty.git');
    const res = await clone({ url });
    expect(res.status).toBe(201);
    expect(res.body.repository.defaultBranch).toBe('main');
    const root = res.body.repository.rootPath as string;
    expect(await git(root, 'rev-list', '--count', 'main')).toBe('1');
    expect(await git(root, 'symbolic-ref', '--short', 'HEAD')).toBe('main');
    expect(await git(root, 'ls-tree', '-r', 'HEAD')).toBe('');
    expect(await git(root, 'log', '-1', '--format=%an <%ae>|%cn <%ce>')).toBe(
      'Loxo <platform@loxo.local>|Loxo <platform@loxo.local>'
    );
    expect(await git(root, 'status', '--porcelain')).toBe('');
    expect(await git(path.join(remotesRoot, 'empty.git'), 'for-each-ref')).toBe('');

    const named = await clone({ url: await emptyRemote('empty-named.git'), defaultBranch: 'develop' });
    expect(named.status).toBe(201);
    expect(named.body.repository.defaultBranch).toBe('develop');
    expect(await git(named.body.repository.rootPath, 'rev-list', '--count', 'develop')).toBe('1');
  });

  it('follows the remote HEAD unless a branch is named, and refuses a branch the remote lacks', { timeout: T }, async () => {
    const trunk = await clone({ url: await remote('trunk.git', { branches: ['trunk'], head: 'trunk' }) });
    expect(trunk.status).toBe(201);
    expect(trunk.body.repository.defaultBranch).toBe('trunk');
    expect(await git(trunk.body.repository.rootPath, 'symbolic-ref', '--short', 'HEAD')).toBe('trunk');

    const release = await clone({ url: await remote('release.git', { branches: ['release'] }), defaultBranch: 'release' });
    expect(release.status).toBe(201);
    expect(release.body.repository.defaultBranch).toBe('release');
    expect(await git(release.body.repository.rootPath, 'symbolic-ref', '--short', 'HEAD')).toBe('release');

    const url = await remote('nobranch.git');
    const before = cloneDirectories();
    const missing = await clone({ url, defaultBranch: 'develop' });
    expect(missing.status).toBe(400);
    expect(missing.body.code).toBe('branch_not_found');
    expect(missing.body.message).toMatch(/develop/);
    expect(cloneDirectories()).toEqual(before);
    expect(await rowsFor(url)).toEqual([]);
  });

  it('makes the named account the owner and leaves the creator out', { timeout: T }, async () => {
    const url = await remote('owned.git');
    const res = await clone({ url, ownerEmail: maya.email });
    expect(res.status).toBe(201);
    expect(res.body.repository).toMatchObject({ userId: maya.id, role: null });
    const id = res.body.repository.id as string;
    const members = await db
      .select({ userId: repositoryMembers.userId, role: repositoryMembers.role, addedBy: repositoryMembers.addedBy })
      .from(repositoryMembers)
      .where(eq(repositoryMembers.repositoryId, id));
    expect(members).toEqual([{ userId: maya.id, role: 'owner', addedBy: creator.id }]);

    expect((await request(app).get(`/api/repositories/${id}`).set(bearer(creator.token))).status).toBe(404);
    const listed = await request(app).get('/api/repositories').set(bearer(maya.token));
    expect(listed.body.repositories.find((r: { id: string }) => r.id === id)).toMatchObject({ role: 'owner' });

    const before = cloneDirectories();
    const unknown = await clone({ url: await remote('unowned.git'), ownerEmail: `nobody-${run}@clone.test` });
    expect(unknown.status).toBe(400);
    expect(unknown.body.code).toBe('owner_not_found');
    expect(cloneDirectories()).toEqual(before);
  });

  it('refuses a remote already on the server, also when two clones race', { timeout: T }, async () => {
    const url = await remote('dup.git');
    expect((await clone({ url })).status).toBe(201);
    const requestsBefore = server.authorizations.length;
    const again = await clone({ url: `${url}/`, token: TOKEN });
    expect(again.status).toBe(409);
    expect(again.body.code).toBe('repository_exists');
    // Refused before any clone work: the remote is never contacted.
    expect(server.authorizations.length).toBe(requestsBefore);

    const raced = await remote('race.git');
    const before = cloneDirectories();
    const results = await Promise.all([clone({ url: raced }), clone({ url: raced, ownerEmail: maya.email })]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    const loser = results.find((r) => r.status === 409)!;
    expect(loser.body.code).toBe('repository_exists');
    const rows = await rowsFor(raced);
    expect(rows).toHaveLength(1);
    expect(cloneDirectories()).toEqual([...before, rows[0]!.id].sort());
  });

  it('leaves no directory and no row when the remote cannot be read', { timeout: T }, async () => {
    const before = cloneDirectories();

    const missing = await clone({ url: `${server.origin}/missing.git` });
    expect(missing.status).toBe(422);
    expect(missing.body.code).toBe('clone_failed');
    expect(missing.body.message).toMatch(/not found/);

    const unreachable = `http://127.0.0.1:${await closedPort()}/gone.git`;
    const offline = await clone({ url: unreachable, token: TOKEN });
    expect(offline.status).toBe(422);
    expect(offline.body.code).toBe('clone_failed');
    expect(offline.body.message).toMatch(/could not reach/);
    expect(JSON.stringify(offline.body)).not.toContain(TOKEN);

    expect(cloneDirectories()).toEqual(before);
    expect(await rowsFor(`${server.origin}/missing.git`)).toEqual([]);
    expect(await rowsFor(unreachable)).toEqual([]);
  });

  it("ignores the host's stored git credentials and URL rewrites", { timeout: T }, async () => {
    const url = await remote('private-home.git');
    const rewritten = await emptyRemote('rewritten.git');
    const home = path.join(sandbox, 'home');
    fs.mkdirSync(home, { recursive: true });
    const store = path.join(home, 'stored-credentials');
    const stored = `${server.origin.replace('http://', `http://x-access-token:${TOKEN}@`)}\n`;
    fs.writeFileSync(store, stored);
    const publicBare = path.join(remotesRoot, 'public.git').replace(/\\/g, '/');
    // The empty helper entry drops any system-wide helper, so only the store below could answer.
    fs.writeFileSync(
      path.join(home, '.gitconfig'),
      [
        '[credential]',
        '\thelper =',
        `\thelper = store --file=${store.replace(/\\/g, '/')}`,
        `[url "file:///${publicBare.replace(/^\//, '')}"]`,
        `\tinsteadOf = ${rewritten}`,
        '',
      ].join('\n')
    );
    process.env.HOME = home;
    process.env.USERPROFILE = home;

    const withoutToken = await clone({ url });
    expect(withoutToken.status).toBe(422);
    expect(withoutToken.body.code).toBe('clone_failed');

    // Unrewritten, this address is a readable empty remote; rewritten to file:// it must not be fetched.
    const rewrite = await clone({ url: rewritten });
    expect(rewrite.status).toBe(422);
    expect(rewrite.body.code).toBe('clone_failed');
    expect(await rowsFor(rewritten)).toEqual([]);

    const withToken = await clone({ url, token: TOKEN });
    expect(withToken.status).toBe(201);
    expect(fs.readFileSync(store, 'utf8')).toBe(stored);
  });
});

describe('remote address rules', () => {
  it('accepts only https GitHub addresses', { timeout: T }, async () => {
    const refused = [
      'file:///srv/repos/app.git',
      'ssh://git@github.com/acme/app.git',
      'git@github.com:acme/app.git',
      'http://github.com/acme/app',
      'https://gitlab.com/acme/app',
      'https://user:secret@github.com/acme/app',
      'https://ghp_abc@github.com/acme/app.git',
      'https://github.com/acme/app?ref=main',
      'https://github.com/acme/app#readme',
      'C:\\repos\\app',
      '/srv/repos/app',
      'https://github.com/acme',
      'https://github.com/acme/app/tree/main',
      'https:\\\\github.com\\acme\\app',
      'http://localhost/app.git',
      'http://10.0.0.5:8080/app.git',
    ];
    const before = cloneDirectories();
    for (const url of refused) {
      const res = await clone({ url });
      expect({ url, status: res.status, code: res.body.code }).toEqual({ url, status: 400, code: 'invalid_url' });
      expect(res.body.message).toBeTruthy();
    }
    const credentials = await clone({ url: 'https://user:secret@github.com/acme/app' });
    expect(credentials.body.message).toMatch(/credentials/);
    expect(JSON.stringify(credentials.body)).not.toContain('secret');
    expect((await clone({ url: 'https://github.com/acme/app?ref=main' })).body.message).toMatch(/query or fragment/);
    expect((await clone({ url: 'ssh://git@github.com/acme/app.git' })).body.message).toMatch(/ssh:\/\/ addresses are not supported/);
    expect(cloneDirectories()).toEqual(before);
  });

  it('normalizes GitHub addresses and allows local remotes only behind the test switch', () => {
    expect(parseRemoteUrl(' https://GitHub.com/Acme/App.git/ ')).toEqual({
      url: 'https://github.com/Acme/App',
      key: 'https://github.com/acme/app',
      name: 'App',
    });
    expect(parseRemoteUrl('https://github.com/acme/site.github.io').name).toBe('site.github.io');
    expect(parseRemoteUrl('http://127.0.0.1:8123/team/app.git').url).toBe('http://127.0.0.1:8123/team/app.git');
    const previous = process.env.LOXO_ALLOW_LOCAL_REMOTES;
    process.env.LOXO_ALLOW_LOCAL_REMOTES = 'off';
    try {
      expect(() => parseRemoteUrl('http://127.0.0.1:8123/team/app.git')).toThrow(/https/);
    } finally {
      process.env.LOXO_ALLOW_LOCAL_REMOTES = previous;
    }
  });
});

describe('remote git environment', () => {
  function withEnv(values: Record<string, string>, body: () => void): void {
    const previous = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
    Object.assign(process.env, values);
    try {
      body();
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  }

  it('drops inherited git variables and carries the token only as a header scoped to the host', () => {
    withEnv({ GIT_TRACE_CURL: '1', GIT_CONFIG_PARAMETERS: "'credential.helper'='store'" }, () => {
      const env = remoteGitEnv({ url: 'https://github.com/acme/app', token: TOKEN });
      const own = /^GIT_(TERMINAL_PROMPT|ASKPASS|CONFIG_COUNT|CONFIG_KEY_\d+|CONFIG_VALUE_\d+)$/;
      expect(Object.keys(env).filter((key) => /^GIT_/i.test(key) && !own.test(key))).toEqual([]);
      expect(env.GIT_TERMINAL_PROMPT).toBe('0');
      const pairs = Array.from({ length: Number(env.GIT_CONFIG_COUNT) }, (_, i) => [
        env[`GIT_CONFIG_KEY_${i}`],
        env[`GIT_CONFIG_VALUE_${i}`],
      ]);
      expect(pairs).toContainEqual(['http.https://github.com/.extraHeader', `Authorization: Basic ${HEADER_VALUE}`]);
      expect(pairs).toContainEqual(['credential.helper', '']);
      expect(Object.keys(env).join('\n')).not.toContain(TOKEN);
      expect(JSON.stringify(remoteGitEnv({ url: 'https://github.com/acme/app' }))).not.toMatch(/extraheader/i);
    });
  });

  it('redacts the token and its header value from git output', () => {
    const output = `fatal: ${TOKEN} rejected (Basic ${HEADER_VALUE})`;
    const redacted = redactToken(output, TOKEN);
    expect(redacted).not.toContain(TOKEN);
    expect(redacted).not.toContain(HEADER_VALUE);
    expect(redactToken(output, null)).toBe(output);
  });
});

describe('who may clone', () => {
  it('refuses when GitHub is not an enabled source', { timeout: T }, async () => {
    process.env.LOXO_REPOSITORY_SOURCES = 'directory';
    const res = await clone({ url: `${server.origin}/public.git` });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('source_not_enabled');
  });

  it('lets only the operator clone under the default creators setting', { timeout: T }, async () => {
    delete process.env.LOXO_REPOSITORY_CREATORS;
    const url = await remote('operator-only.git');
    await db.update(users).set({ isOperator: false }).where(eq(users.isOperator, true));
    await db.delete(operatorSetupTokens);
    try {
      const refused = await clone({ url }, maya.token);
      expect(refused.status).toBe(403);
      expect(await rowsFor(url)).toEqual([]);

      await db.update(users).set({ isOperator: true }).where(eq(users.id, creator.id));
      const created = await clone({ url, ownerEmail: maya.email });
      expect(created.status).toBe(201);
      expect(created.body.repository).toMatchObject({ userId: maya.id, role: null });
    } finally {
      await db.update(users).set({ isOperator: false }).where(eq(users.id, creator.id));
    }
  });
});

describe('deleting a repository', () => {
  it('removes the clone of a GitHub repository and leaves a registered folder alone', { timeout: T }, async () => {
    const created = await clone({ url: await remote('delete-me.git') });
    expect(created.status).toBe(201);
    const root = created.body.repository.rootPath as string;
    expect(fs.existsSync(root)).toBe(true);
    const removed = await request(app).delete(`/api/repositories/${created.body.repository.id}`).set(bearer(creator.token));
    expect(removed.status).toBe(200);
    expect(fs.existsSync(root)).toBe(false);
    expect(fs.existsSync(storage.repositoryClone(created.body.repository.id))).toBe(false);

    const folder = await initFixtureRepo(path.join(sandbox, 'kept-folder'));
    const registered = await request(app).post('/api/repositories').set(bearer(creator.token)).send({ rootPath: folder });
    expect(registered.status).toBe(201);
    await request(app).delete(`/api/repositories/${registered.body.repository.id}`).set(bearer(creator.token)).expect(200);
    expect(fs.existsSync(path.join(folder, 'README.md'))).toBe(true);
  });
});
