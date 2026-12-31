import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { eq, sql } from 'drizzle-orm';
import request from 'supertest';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { db } from '../../src/db/client';
import { hashSecret } from '../../src/modules/workspace/secrets';
import { connectCodes } from '../../src/modules/workspace/schema';
import {
  addMember,
  app,
  auth,
  connectAgent,
  connectCode,
  createProject,
  hook,
  setRole,
  signUp,
  unique,
  type TestProject,
  type TestUser,
} from './support';

let owner: TestUser;
let admin: TestUser;
let maintainer: TestUser;
let writer: TestUser;
let reader: TestUser;
let outsider: TestUser;
let project: TestProject;

beforeAll(async () => {
  owner = await signUp('owner');
  admin = await signUp('admin');
  maintainer = await signUp('maintainer');
  writer = await signUp('writer');
  reader = await signUp('reader');
  outsider = await signUp('outsider');
  project = await createProject(owner);
  await addMember(project, owner, admin, 'admin');
  await addMember(project, owner, maintainer, 'maintain');
  await addMember(project, owner, writer, 'write');
  await addMember(project, owner, reader, 'read');
});

const agentAuth = (token: string) => ({ Authorization: `Bearer ${token}` });
const connection = (token: string) => request(app).get('/api/workspace/connection').set(agentAuth(token));

/** A CLI directory of its own for the test, with a packed CLI in it unless told otherwise. */
function cliDir(packed: string | null): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loxo-cli-'));
  if (packed) fs.writeFileSync(path.join(dir, packed), 'packed cli');
  fs.writeFileSync(path.join(dir, 'loxo.mjs'), 'bundle');
  process.env.LOXO_CLI_DIR = dir;
  return dir;
}

afterEach(() => {
  delete process.env.LOXO_CLI_DIR;
});

describe('the packed CLI', () => {
  it('is served under its own name only, cached for good', async () => {
    cliDir('loxo-0.1.0-0123456789.tgz');
    const res = await request(app).get('/cli/loxo-0.1.0-0123456789.tgz');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('application/gzip');
    expect(res.headers['cache-control']).toBe('public, max-age=31536000, immutable');
    expect(Buffer.from(res.body).toString()).toBe('packed cli');

    for (const other of ['loxo-0.1.0-9999999999.tgz', 'loxo.mjs', '..%2Floxo.mjs']) {
      expect((await request(app).get(`/cli/${other}`)).status).toBe(404);
    }
  });

  it('falls back to the registry name in the command when none was built', async () => {
    cliDir(null);
    const res = await request(app).post(`/api/workspace/projects/${project.id}/connect-codes`).set(auth(writer));
    expect(res.body.command).toMatch(new RegExp(`^npx loxo connect ${res.body.code} --server `));
    expect((await request(app).get('/cli/loxo-0.1.0-0123456789.tgz')).status).toBe(404);
  });
});

describe('connection codes', () => {
  it('are for members who may connect agents, and come with the command to run', async () => {
    cliDir('loxo-0.1.0-0123456789.tgz');
    const res = await request(app).post(`/api/workspace/projects/${project.id}/connect-codes`).set(auth(writer));
    expect(res.status).toBe(201);
    expect(res.body.code).toMatch(/^lxc_[A-Za-z0-9_-]{20,}$/);
    const server = res.body.command.split(' --server ')[1];
    expect(res.body.command).toBe(`npx --yes ${server}/cli/loxo-0.1.0-0123456789.tgz connect ${res.body.code} --server ${server}`);
    expect(new Date(res.body.expiresAt).getTime()).toBeGreaterThan(Date.now());

    const readOnly = await request(app).post(`/api/workspace/projects/${project.id}/connect-codes`).set(auth(reader));
    expect(readOnly.status).toBe(403);
    const stranger = await request(app).post(`/api/workspace/projects/${project.id}/connect-codes`).set(auth(outsider));
    expect(stranger.status).toBe(404);
  });

  it('can be previewed without being used up', async () => {
    const code = await connectCode(project, writer);
    for (let i = 0; i < 2; i += 1) {
      const preview = await request(app).post('/api/workspace/connect/preview').send({ code });
      expect(preview.status).toBe(200);
      expect(preview.body).toMatchObject({
        project: { id: project.id, name: project.name, repository: project.repository },
        member: { username: writer.username, role: 'write' },
      });
    }
    expect((await request(app).post('/api/workspace/connect').send({ code, client: 'claude-code' })).status).toBe(201);
  });

  it('work once', async () => {
    const code = await connectCode(project, writer);
    const first = await request(app).post('/api/workspace/connect').send({ code, client: 'claude-code', name: 'laptop' });
    expect(first.status).toBe(201);
    expect(first.body).toMatchObject({
      token: expect.stringMatching(/^lxt_/),
      connection: { client: 'claude-code', name: 'laptop', status: 'active', owner: { userId: writer.id } },
      project: { id: project.id, repository: project.repository },
      member: { username: writer.username, role: 'write' },
      mcpPath: '/api/workspace/mcp',
    });

    const second = await request(app).post('/api/workspace/connect').send({ code, client: 'claude-code' });
    expect(second.status).toBe(410);
    expect(second.body.code).toBe('code_used');
    expect((await request(app).post('/api/workspace/connect/preview').send({ code })).body.code).toBe('code_used');
  });

  it('expire', async () => {
    const code = await connectCode(project, writer);
    await db
      .update(connectCodes)
      .set({ expiresAt: sql`now() - interval '1 second'` })
      .where(eq(connectCodes.codeHash, hashSecret(code)));
    const res = await request(app).post('/api/workspace/connect').send({ code, client: 'claude-code' });
    expect(res.status).toBe(410);
    expect(res.body.code).toBe('code_expired');
  });

  it('are refused when unknown, malformed, or for an unknown client', async () => {
    for (const code of ['lxc_unknown', 'not-a-code', '', 'x'.repeat(500)]) {
      const res = await request(app).post('/api/workspace/connect/preview').send({ code });
      expect({ code: code.slice(0, 12), status: res.status }).toEqual({ code: code.slice(0, 12), status: 404 });
    }
    const valid = await connectCode(project, writer);
    const res = await request(app).post('/api/workspace/connect').send({ code: valid, client: 'vim' });
    expect(res.status).toBe(400);
  });

  it('stop working for someone who lost write access before using one', async () => {
    const demoted = await signUp('demoted');
    await addMember(project, owner, demoted, 'write');
    const code = await connectCode(project, demoted);
    await setRole(project, owner, demoted, 'read');
    const res = await request(app).post('/api/workspace/connect').send({ code, client: 'claude-code' });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('role_too_low');
  });
});

describe('a connection token', () => {
  it("identifies the agent on the CLI's own routes and nothing else", async () => {
    const agent = await connectAgent(project, writer);
    const res = await connection(agent.token);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      connection: { id: agent.id, status: 'active' },
      project: { id: project.id },
      member: { username: writer.username, role: 'write' },
    });

    expect((await request(app).get('/api/workspace/connection')).status).toBe(401);
    expect((await request(app).get('/api/workspace/connection').set(auth(writer))).status).toBe(401);
    expect((await request(app).get('/api/workspace/projects').set(agentAuth(agent.token))).status).toBe(401);
  });

  it('pauses from its computer, but only its owner resumes it, on the web', async () => {
    const agent = await connectAgent(project, writer);
    const paused = await request(app).post('/api/workspace/connection/pause').set(agentAuth(agent.token));
    expect(paused.body.connection).toMatchObject({ status: 'paused', pausedOnComputer: true, statusChangedAt: expect.any(String) });
    expect((await connection(agent.token)).body.connection.status).toBe('paused');

    const refused = await request(app).post('/api/workspace/connection/resume').set(agentAuth(agent.token));
    expect(refused.status).toBe(403);
    expect(refused.body.code).toBe('resume_on_web');
    expect(refused.body.url).toMatch(new RegExp(`^https?://[^/]+/projects/${project.id}/connections\\?connection=${agent.id}$`));
    expect((await connection(agent.token)).body.connection.status).toBe('paused');

    const byOthers = await request(app).post(`/api/workspace/connections/${agent.id}/resume`).set(auth(owner));
    expect(byOthers.status).toBe(403);
    const onWeb = await request(app).post(`/api/workspace/connections/${agent.id}/resume`).set(auth(writer));
    expect(onWeb.body.connection).toMatchObject({ status: 'active', pausedOnComputer: true });

    // The computer turns its own switch back on once the owner has resumed.
    const followed = await request(app).post('/api/workspace/connection/resume').set(agentAuth(agent.token));
    expect(followed.status).toBe(200);
    expect(followed.body.connection).toMatchObject({ status: 'active', pausedOnComputer: false });
  });

  it('forgets the pause on its computer once that computer reports again', async () => {
    const agent = await connectAgent(project, writer);
    await request(app).post('/api/workspace/connection/pause').set(agentAuth(agent.token));
    await request(app).post(`/api/workspace/connections/${agent.id}/resume`).set(auth(writer));
    const hooked = await hook(agent.token, { event: 'session_start', session: { id: unique('session') }, branch: 'main' });
    expect(hooked.status).toBe(200);
    expect((await connection(agent.token)).body.connection.pausedOnComputer).toBe(false);

    const onWeb = await request(app).post(`/api/workspace/connections/${agent.id}/pause`).set(auth(writer));
    expect(onWeb.body.connection).toMatchObject({ status: 'paused', pausedOnComputer: false });
  });

  it('stops working once revoked, and revoking again changes nothing', async () => {
    const agent = await connectAgent(project, writer);
    const revoked = await request(app).post('/api/workspace/connection/revoke').set(agentAuth(agent.token));
    expect(revoked.body.connection).toMatchObject({ status: 'revoked', revokedAt: expect.any(String) });

    const after = await connection(agent.token);
    expect(after.status).toBe(401);
    expect(after.body.code).toBe('connection_revoked');

    const again = await request(app).post(`/api/workspace/connections/${agent.id}/revoke`).set(auth(writer));
    expect(again.status).toBe(200);
    expect(again.body.connection.revokedAt).toBe(revoked.body.connection.revokedAt);
    const resume = await request(app).post(`/api/workspace/connections/${agent.id}/resume`).set(auth(writer));
    expect(resume.status).toBe(409);
    expect(resume.body.code).toBe('connection_revoked');
  });

  it('works only while its owner may connect agents', async () => {
    const member = await signUp('member');
    await addMember(project, owner, member, 'write');
    const agent = await connectAgent(project, member);

    await setRole(project, owner, member, 'read');
    const demoted = await connection(agent.token);
    expect(demoted.status).toBe(403);
    expect(demoted.body.code).toBe('role_too_low');

    await setRole(project, owner, member, 'write');
    expect((await connection(agent.token)).status).toBe(200);

    await request(app).delete(`/api/workspace/projects/${project.id}/members/${member.id}`).set(auth(owner));
    const removed = await connection(agent.token);
    expect(removed.status).toBe(401);
    expect(removed.body.code).toBe('connection_revoked');
  });

  it('is refused when unknown', async () => {
    const res = await connection('lxt_never-issued');
    expect(res.status).toBe(401);
    expect(res.body.code).toBe('invalid_token');
  });
});

describe('connections on the web', () => {
  it('are listed to every member, without revoked ones and without tokens', async () => {
    const kept = await connectAgent(project, writer, 'kept');
    const dropped = await connectAgent(project, writer, 'dropped');
    await request(app).post(`/api/workspace/connections/${dropped.id}/revoke`).set(auth(writer));

    const res = await request(app).get(`/api/workspace/projects/${project.id}/connections`).set(auth(reader));
    expect(res.status).toBe(200);
    const ids = res.body.connections.map((c: { id: string }) => c.id);
    expect(ids).toContain(kept.id);
    expect(ids).not.toContain(dropped.id);
    expect(JSON.stringify(res.body)).not.toMatch(/lxt_|tokenHash|token_hash/);
  });

  it("are paused and resumed by their owner only; admins and up may also revoke other people's", async () => {
    const agent = await connectAgent(project, writer);
    const path = (action: string) => `/api/workspace/connections/${agent.id}/${action}`;

    expect((await request(app).post(path('pause')).set(auth(maintainer))).status).toBe(403);
    expect((await request(app).post(path('pause')).set(auth(admin))).status).toBe(403);
    expect((await request(app).post(path('pause')).set(auth(outsider))).status).toBe(404);
    expect((await request(app).post(path('pause')).set(auth(writer))).body.connection.status).toBe('paused');
    expect((await request(app).post(path('resume')).set(auth(writer))).body.connection.status).toBe('active');

    const byMaintainer = await request(app).post(path('revoke')).set(auth(maintainer));
    expect(byMaintainer.status).toBe(403);
    const byAdmin = await request(app).post(path('revoke')).set(auth(admin));
    expect(byAdmin.status).toBe(200);
    expect(byAdmin.body.connection.status).toBe('revoked');
  });
});
