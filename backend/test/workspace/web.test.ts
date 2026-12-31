import request from 'supertest';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  addMember,
  app,
  auth,
  connectAgent,
  createProject,
  signUp,
  unique,
  type TestConnection,
  type TestProject,
  type TestUser,
} from './support';

/** What the web pages read beyond the agent-facing API: who a decision reaches, changed files, hook health. */

let owner: TestUser;
let writer: TestUser;
let reader: TestUser;

beforeAll(async () => {
  [owner, writer, reader] = await Promise.all([signUp('owner'), signUp('writer'), signUp('reader')]);
});

async function teamProject(): Promise<TestProject> {
  const project = await createProject(owner);
  await addMember(project, owner, writer, 'write');
  await addMember(project, owner, reader, 'read');
  return project;
}

/** Starts a session on `branch` and reports edits to `paths`, as the agent's hooks would. */
async function editFiles(agent: TestConnection, branch: string, paths: string[]): Promise<void> {
  const session = { id: unique('session'), agentId: null };
  for (const body of [
    { event: 'session_start', source: 'startup' },
    { event: 'tool', paths: paths.map((path) => ({ path, action: 'edit' })) },
  ]) {
    const res = await request(app)
      .post('/api/workspace/hook')
      .set('Authorization', `Bearer ${agent.token}`)
      .send({ session, branch, cursor: null, given: [], ...body });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
  }
}

async function propose(project: TestProject, body: Record<string, unknown>): Promise<{ id: string; number: number }> {
  const res = await request(app).post(`/api/workspace/projects/${project.id}/decisions`).set(auth(writer)).send(body);
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.decision;
}

describe('the server info', () => {
  it('gives the sign-up mode and whether the operator exists', async () => {
    const res = await request(app).get('/auth/server');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ signup: 'open', operatorExists: expect.any(Boolean) });
  });
});

describe('sign-up on an invite-only server', () => {
  const saved = process.env.LOXO_SIGNUP;
  afterEach(() => {
    if (saved === undefined) delete process.env.LOXO_SIGNUP;
    else process.env.LOXO_SIGNUP = saved;
  });

  function register(inviteToken?: string) {
    const username = unique('joiner');
    return request(app)
      .post('/auth/register')
      .send({ email: `${username}@example.com`, username, password: 'a-strong-password', inviteToken });
  }

  it('accepts a project invite link that still works, and refuses a revoked one or none', async () => {
    const project = await createProject(owner);
    const invite = await request(app)
      .post(`/api/workspace/projects/${project.id}/invites`)
      .set(auth(owner))
      .send({ role: 'write' });
    expect(invite.status).toBe(201);
    process.env.LOXO_SIGNUP = 'invite';

    expect((await register()).body.code).toBe('signup_closed');
    expect((await register('not-a-real-token')).body.code).toBe('signup_closed');
    const joined = await register(invite.body.token);
    expect(joined.status).toBe(201);

    await request(app).delete(`/api/workspace/projects/${project.id}/invites/${invite.body.invite.id}`).set(auth(owner));
    expect((await register(invite.body.token)).body.code).toBe('signup_closed');
  });
});

describe('decisions on the web', () => {
  it('list the open works that changed files a path-scoped draft or rule covers', async () => {
    const project = await teamProject();
    const ownerAgent = await connectAgent(project, owner, 'laptop');
    const writerAgent = await connectAgent(project, writer);
    await editFiles(ownerAgent, 'jeremy/export', ['backend/src/orders/export.ts', 'README.md']);
    await editFiles(writerAgent, 'mike/preview', ['frontend/src/orders/preview.tsx']);
    await editFiles(writerAgent, 'mike/docs', ['docs/orders.md']);

    const cents = await propose(project, {
      text: 'Store money as integer cents',
      paths: ['backend/src/orders/**', 'frontend/src/orders/**'],
    });
    await propose(project, { text: 'Errors use problem details', team: true });

    const res = await request(app).get(`/api/workspace/projects/${project.id}/decisions`).set(auth(reader));
    expect(res.status).toBe(200);
    const byNumber = new Map(res.body.decisions.map((d: { number: number }) => [d.number, d]));
    const draft = byNumber.get(cents.number) as { affectedWorks: Array<Record<string, unknown>> };
    expect(draft.affectedWorks).toHaveLength(2);
    expect(draft.affectedWorks.map((work) => work.branch).sort()).toEqual(['jeremy/export', 'mike/preview']);
    const jeremy = draft.affectedWorks.find((work) => work.branch === 'jeremy/export')!;
    expect(jeremy).toMatchObject({
      paths: ['backend/src/orders/export.ts'],
      covered: 1,
      owner: { username: owner.username },
      agent: { connectionId: ownerAgent.id, client: 'claude-code', name: 'laptop' },
    });
    expect((byNumber.get(cents.number + 1) as { affectedWorks: unknown }).affectedWorks).toBeNull();
  });

  it('show no reach for withdrawn decisions, and none once the covering work ends', async () => {
    const project = await teamProject();
    const agent = await connectAgent(project, writer);
    await editFiles(agent, 'mike/preview', ['frontend/src/orders/preview.tsx']);
    const kept = await propose(project, { text: 'Use the shared money formatter', paths: ['frontend/src/**'] });
    const dropped = await propose(project, { text: 'Prices show three decimals', paths: ['frontend/src/**'] });
    await request(app)
      .post(`/api/workspace/projects/${project.id}/decisions/${dropped.id}/withdraw`)
      .set(auth(owner))
      .send({ reason: 'Two decimals everywhere' });

    const list = async () =>
      new Map(
        (await request(app).get(`/api/workspace/projects/${project.id}/decisions`).set(auth(owner))).body.decisions.map(
          (d: { number: number; affectedWorks: unknown[] | null }) => [d.number, d.affectedWorks]
        )
      );
    let reach = await list();
    expect(reach.get(kept.number)).toHaveLength(1);
    expect(reach.get(dropped.number)).toBeNull();

    const works = await request(app).get(`/api/workspace/projects/${project.id}/works`).set(auth(writer));
    const work = works.body.works[0];
    await request(app).patch(`/api/workspace/works/${work.id}`).set(auth(writer)).send({ baseVersion: work.version, end: {} });
    reach = await list();
    expect(reach.get(kept.number)).toEqual([]);
  });
});

describe('works on the web', () => {
  it('carry how many files each changed and the most recent ones', async () => {
    const project = await teamProject();
    const agent = await connectAgent(project, writer);
    await editFiles(agent, 'mike/preview', ['frontend/src/a.ts', 'frontend/src/b.ts']);
    await editFiles(agent, 'mike/preview', ['frontend/src/c.ts', 'frontend/src/a.ts']);

    const res = await request(app).get(`/api/workspace/projects/${project.id}/works`).set(auth(reader));
    expect(res.status).toBe(200);
    const [work] = res.body.works;
    // One report is one transaction, so its files share a time and sort by path.
    expect(work.changedPaths).toEqual({ total: 3, recent: ['frontend/src/a.ts', 'frontend/src/c.ts', 'frontend/src/b.ts'] });
  });
});

describe('connections on the web', () => {
  it('tell whether hooks ever reported, and list recently revoked ones only when asked', async () => {
    const project = await teamProject();
    const reporting = await connectAgent(project, writer, 'reporting');
    const silent = await connectAgent(project, writer, 'silent');
    const gone = await connectAgent(project, writer, 'gone');
    await editFiles(reporting, 'main', ['src/a.ts']);
    await request(app).post(`/api/workspace/connections/${gone.id}/revoke`).set(auth(writer));

    const plain = await request(app).get(`/api/workspace/projects/${project.id}/connections`).set(auth(reader));
    const byId = new Map(plain.body.connections.map((c: { id: string }) => [c.id, c]));
    expect(byId.has(gone.id)).toBe(false);
    expect(byId.get(reporting.id)).toMatchObject({ hooks: { sessions: 1, open: 1, lastEventAt: expect.any(String) } });
    expect(byId.get(silent.id)).toMatchObject({ hooks: { sessions: 0, open: 0, lastEventAt: null } });

    const all = await request(app)
      .get(`/api/workspace/projects/${project.id}/connections`)
      .query({ include: 'revoked' })
      .set(auth(reader));
    const revoked = all.body.connections.find((c: { id: string }) => c.id === gone.id);
    expect(revoked).toMatchObject({ status: 'revoked', revokedAt: expect.any(String) });
  });

  it("gather what Loxo keeps about one agent, for its owner and the project's members", async () => {
    const project = await teamProject();
    const agent = await connectAgent(project, writer, 'desk');
    await editFiles(agent, 'mike/preview', ['frontend/src/a.ts', 'frontend/src/b.ts']);
    await editFiles(agent, 'mike/other', ['frontend/src/a.ts', 'docs/x.md']);
    await propose(project, { text: 'Say amounts in cents', team: true });

    const path = `/api/workspace/connections/${agent.id}/record`;
    const res = await request(app).get(path).set(auth(writer));
    expect(res.status).toBe(200);
    expect(res.body.connection).toMatchObject({ id: agent.id, name: 'desk' });
    expect(res.body.sessions).toMatchObject({ sessions: 2, open: 2 });
    expect(res.body.works.map((work: { branch: string }) => work.branch).sort()).toEqual(['mike/other', 'mike/preview']);
    expect(res.body.changedFiles.total).toBe(3);
    expect(res.body.events.total).toBeGreaterThanOrEqual(2);
    expect(res.body.events.recent.map((event: { type: string }) => event.type)).toContain('work.started');
    expect(JSON.stringify(res.body)).not.toMatch(/lxt_|tokenHash|token_hash/);

    expect((await request(app).get(path).set(auth(reader))).status).toBe(200);
    const outsider = await signUp('outsider');
    expect((await request(app).get(path).set(auth(outsider))).status).toBe(404);
  });
});

describe('projects on the web', () => {
  it('count open works per project for the sidebar', async () => {
    const project = await teamProject();
    const agent = await connectAgent(project, writer);
    await editFiles(agent, 'a', ['x.ts']);
    await editFiles(agent, 'b', ['y.ts']);
    const res = await request(app).get('/api/workspace/projects').set(auth(reader));
    expect(res.status).toBe(200);
    expect(res.body.projects.find((p: { id: string }) => p.id === project.id)).toMatchObject({ openWorks: 2, role: 'read' });
  });
});
