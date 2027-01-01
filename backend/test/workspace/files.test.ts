import { createHash } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';
import { db } from '../../src/db/client';
import { resourceUses, resourceVersions, sharedResources } from '../../src/modules/workspace/schema';
import {
  addMember,
  app,
  auth,
  connectAgent,
  createProject,
  eventsOf,
  HookClient,
  INITIALIZE_PARAMS,
  mcp,
  setRole,
  signUp,
  unique,
  type TestConnection,
  type TestProject,
  type TestUser,
} from './support';

let owner: TestUser;
let writer: TestUser;
let outsider: TestUser;

beforeAll(async () => {
  [owner, writer, outsider] = await Promise.all([signUp('owner'), signUp('writer'), signUp('outsider')]);
});

async function teamProject(): Promise<{ project: TestProject; ava: TestConnection; mike: TestConnection }> {
  const project = await createProject(owner);
  await addMember(project, owner, writer, 'write');
  const [ava, mike] = await Promise.all([connectAgent(project, owner, 'laptop'), connectAgent(project, writer, 'desk')]);
  return { project, ava, mike };
}

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
const commitFor = (seed: string) => createHash('sha1').update(seed).digest('hex');

function manifest(files: Record<string, string>) {
  return Object.entries(files).map(([path, content]) => ({ path, size: Buffer.byteLength(content), sha256: sha256(content) }));
}

const V1_FILES = { 'columns.json': '["id","total"]\n', 'example.csv': 'id,total\n1,12.50\n' };
const V2_FILES = { 'columns.json': '["id","total","tax"]\n', 'example.csv': 'id,total,tax\n1,12.50,1.00\n' };

function publishBody(overrides: Record<string, unknown> = {}) {
  return {
    name: 'orders/export-example',
    baseVersion: 0,
    commit: commitFor(JSON.stringify(overrides)),
    files: manifest(V1_FILES),
    description: 'Example CSV export for orders',
    branch: 'main',
    requestId: unique('publish'),
    ...overrides,
  };
}

function asAgent(agent: TestConnection) {
  return { Authorization: `Bearer ${agent.token}` };
}

function publish(agent: TestConnection, body: Record<string, unknown>) {
  return request(app).post('/api/workspace/files/publish').set(asAgent(agent)).send(body);
}

async function published(agent: TestConnection, body: Record<string, unknown>) {
  const res = await publish(agent, body);
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body as {
    resource: { id: string; name: string; latestVersion: number };
    version: { number: number; ref: string; commit: string; files: Array<{ path: string }>; inputs: unknown[] };
    recordedUse: { version: number; purposes: string[] } | null;
  };
}

function opened(agent: TestConnection, name: string, version: number, branch = 'main') {
  return request(app).post('/api/workspace/files/uses').set(asAgent(agent)).send({ kind: 'opened', name, version, branch });
}

async function callTool(agent: TestConnection, name: string, args: Record<string, unknown>) {
  await mcp(agent.token, 'initialize', INITIALIZE_PARAMS);
  const res = await mcp(agent.token, 'tools/call', { name, arguments: args });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  const result = res.body.result as { isError?: boolean; content: Array<{ text: string }> };
  return { isError: result.isError === true, text: result.content[0]!.text };
}

describe('publishing shared files', () => {
  it('creates the resource with its first version, its use by the work, and one event', async () => {
    const { project, ava } = await teamProject();
    const body = publishBody({ note: 'First cut' });
    const result = await published(ava, body);
    expect(result.resource).toMatchObject({ name: 'orders/export-example', latestVersion: 1, description: 'Example CSV export for orders' });
    expect(result.version).toMatchObject({
      number: 1,
      commit: body.commit,
      ref: `refs/loxo/files/orders/export-example/${body.commit}`,
      totalSize: Buffer.byteLength(V1_FILES['columns.json']) + Buffer.byteLength(V1_FILES['example.csv']),
      note: 'First cut',
      publishedInWork: { branch: 'main' },
    });
    expect(result.version.files.map((file: { path: string }) => file.path)).toEqual(['columns.json', 'example.csv']);
    const events = await eventsOf(project, owner);
    expect(events.filter((event) => event.type === 'file.published')).toHaveLength(1);
    expect(events.map((event) => event.type)).toContain('work.started');
    const uses = await db.select().from(resourceUses).where(eq(resourceUses.resourceId, result.resource.id));
    expect(uses).toMatchObject([{ version: 1, kind: 'published', purpose: null }]);
  });

  it('needs a description for new shared files, and keeps names from nesting inside each other', async () => {
    const { ava } = await teamProject();
    const bare = await publish(ava, publishBody({ description: undefined }));
    expect(bare.status).toBe(400);
    expect(bare.body.message).toMatch(/description/);
    await published(ava, publishBody());
    for (const name of ['orders', 'orders/export-example/extra']) {
      const nested = await publish(ava, publishBody({ name }));
      expect(nested.status, name).toBe(409);
      expect(nested.body.code).toBe('name_taken');
    }
    expect((await publish(ava, publishBody({ name: 'orders/import-rules' }))).status).toBe(201);
  });

  it('publishes a new version only from the latest one, and keeps everything as it was otherwise', async () => {
    const { project, ava, mike } = await teamProject();
    const v1 = await published(ava, publishBody());
    const v2 = await published(mike, publishBody({ baseVersion: 1, files: manifest(V2_FILES), note: 'Adds a tax column' }));
    expect(v2.version.number).toBe(2);

    const stale = await publish(ava, publishBody({ baseVersion: 1, commit: commitFor('stale'), note: 'Semicolons' }));
    expect(stale.status).toBe(409);
    expect(stale.body).toMatchObject({ code: 'version_conflict', currentVersion: 2 });
    expect(stale.body.message).toMatch(/at v2 now, but these files were made from v1/);
    const again = await publish(ava, publishBody({ baseVersion: 0, commit: commitFor('again') }));
    expect(again.body).toMatchObject({ code: 'version_conflict', currentVersion: 2 });
    const ahead = await publish(ava, publishBody({ baseVersion: 5, commit: commitFor('ahead') }));
    expect(ahead.body).toMatchObject({ code: 'version_conflict', currentVersion: 2 });

    const versions = await db.select().from(resourceVersions).where(eq(resourceVersions.resourceId, v1.resource.id));
    expect(versions.map((version) => version.number).sort()).toEqual([1, 2]);
    const [resource] = await db.select().from(sharedResources).where(eq(sharedResources.id, v1.resource.id));
    expect(resource!.latestVersion).toBe(2);
    expect((await eventsOf(project, owner)).filter((event) => event.type === 'file.published')).toHaveLength(2);
  });

  it('answers a retried publish with the first result and refuses a reused id with other content', async () => {
    const { project, ava } = await teamProject();
    const body = publishBody();
    const first = await published(ava, body);
    const retry = await publish(ava, body);
    expect(retry.status).toBe(201);
    expect(retry.body).toEqual(JSON.parse(JSON.stringify(first)));
    // From another branch after a checkout, it is still the same version.
    expect((await publish(ava, { ...body, branch: 'other' })).body.version.number).toBe(1);

    const reused = await publish(ava, { ...body, commit: commitFor('different') });
    expect(reused.status).toBe(409);
    expect(reused.body.code).toBe('request_id_reused');
    expect((await eventsOf(project, owner)).filter((event) => event.type === 'file.published')).toHaveLength(1);
  });

  it('lets exactly one of two publishes from the same version through', async () => {
    const { ava, mike } = await teamProject();
    await published(ava, publishBody());
    const results = await Promise.all([
      publish(ava, publishBody({ baseVersion: 1, commit: commitFor('ava'), files: manifest(V2_FILES) })),
      publish(mike, publishBody({ baseVersion: 1, commit: commitFor('mike'), files: manifest(V2_FILES) })),
    ]);
    expect(results.map((res) => res.status).sort()).toEqual([201, 409]);
    expect(results.find((res) => res.status === 409)!.body).toMatchObject({ code: 'version_conflict', currentVersion: 2 });
  });

  it('refuses malformed versions before anything is stored', async () => {
    const { ava } = await teamProject();
    const many = Object.fromEntries(Array.from({ length: 51 }, (_, i) => [`f${i}.txt`, 'x']));
    const cases: Array<[Record<string, unknown>, RegExp]> = [
      [{ name: 'Orders/Export' }, /lowercase/],
      [{ name: 'orders/../secrets' }, /lowercase/],
      [{ name: 'orders/con' }, /lowercase/],
      [{ name: 'orders/v2' }, /looks like a version number/],
      [{ commit: 'abc123' }, /full id of the commit/],
      [{ files: [] }, /list the files/],
      [{ files: manifest(many) }, /at most 50 files/],
      [{ files: [{ path: 'big.bin', size: 10 * 1024 * 1024 + 1, sha256: sha256('') }] }, /at most 10 MB/],
      [{ files: manifest({ 'a.csv': 'x', 'A.csv': 'y' }) }, /listed twice/],
      [{ files: manifest({ data: 'x', 'data/more.csv': 'y' }) }, /also a file/],
      [{ files: manifest({ '../escape.txt': 'x' }) }, /"\.\."/],
      [{ files: manifest({ '.git/config': 'x' }) }, /\.git/],
      [{ files: manifest({ 'nul.txt': 'x' }) }, /reserves/],
      [{ files: [{ path: 'a.csv', size: 1, sha256: 'XYZ' }] }, /sha256/],
      [{ requestId: undefined }, /requestId is required/],
      [{ inputs: [{ name: 'orders/export-example', version: 1 }] }, /themselves/],
    ];
    for (const [overrides, message] of cases) {
      const res = await publish(ava, publishBody(overrides));
      expect(res.status, JSON.stringify(overrides).slice(0, 80)).toBe(400);
      expect(res.body.message).toMatch(message);
    }
  });

  it('tells the publisher which older version its work still records relying on', async () => {
    const { ava, mike } = await teamProject();
    expect((await published(ava, publishBody())).recordedUse).toBeNull();
    for (const purpose of ['import preview', 'parser tests']) {
      await callTool(mike, 'loxo_record_use', { name: 'orders/export-example', version: 1, purpose, branch: 'import-preview' });
    }
    const v2 = await published(mike, publishBody({ baseVersion: 1, files: manifest(V2_FILES), branch: 'import-preview' }));
    expect(v2.recordedUse).toEqual({ version: 1, purposes: ['import preview', 'parser tests'] });

    await callTool(mike, 'loxo_record_use', { name: 'orders/export-example', version: 2, purpose: 'import preview', branch: 'import-preview' });
    const v3 = await published(mike, publishBody({ baseVersion: 2, files: manifest({ 'example.csv': 'id;total\n1;12.50\n' }), branch: 'import-preview' }));
    expect(v3.recordedUse).toEqual({ version: 2, purposes: ['import preview'] });
    // Another work's records are not this one's.
    expect((await published(ava, publishBody({ baseVersion: 3, files: manifest(V1_FILES) }))).recordedUse).toBeNull();
  });

  it('records the versions a new version was made from as used by the work', async () => {
    const { ava, mike } = await teamProject();
    const source = await published(ava, publishBody());
    const missing = await publish(mike, publishBody({ name: 'orders/import-rules', inputs: [{ name: 'orders/nothing', version: 1 }] }));
    expect(missing.status).toBe(404);
    expect(missing.body.code).toBe('file_not_found');
    const tooNew = await publish(mike, publishBody({ name: 'orders/import-rules', inputs: [{ name: 'orders/export-example', version: 3 }] }));
    expect(tooNew.body.code).toBe('version_not_found');

    const rules = await published(mike, publishBody({ name: 'orders/import-rules', inputs: [{ name: 'orders/export-example', version: 1 }] }));
    expect(rules.version.inputs).toEqual([{ name: 'orders/export-example', version: 1 }]);
    const uses = await db.select().from(resourceUses).where(eq(resourceUses.resourceId, source.resource.id));
    expect(uses.map((use) => [use.kind, use.purpose])).toEqual(
      expect.arrayContaining([
        ['published', null],
        ['used', 'orders/import-rules v1'],
      ])
    );
  });
});

describe('opening and using shared files', () => {
  it('resolves the latest or a named version for loxo open', async () => {
    const { ava, mike } = await teamProject();
    await published(ava, publishBody());
    await published(ava, publishBody({ baseVersion: 1, files: manifest(V2_FILES), note: 'Adds a tax column' }));
    const latest = await request(app).get('/api/workspace/files/version').query({ name: 'orders/export-example' }).set(asAgent(mike));
    expect(latest.status).toBe(200);
    expect(latest.body).toMatchObject({ resource: { latestVersion: 2 }, version: { number: 2, note: 'Adds a tax column' } });
    const first = await request(app)
      .get('/api/workspace/files/version')
      .query({ name: 'orders/export-example', version: '1' })
      .set(asAgent(mike));
    expect(first.body.version.files).toEqual(manifest(V1_FILES));
    const none = await request(app).get('/api/workspace/files/version').query({ name: 'orders/nothing' }).set(asAgent(mike));
    expect(none.body.code).toBe('file_not_found');
    const later = await request(app)
      .get('/api/workspace/files/version')
      .query({ name: 'orders/export-example', version: 3 })
      .set(asAgent(mike));
    expect(later.status).toBe(404);
    expect(later.body).toMatchObject({ code: 'version_not_found', message: 'orders/export-example has no version 3; the latest is v2' });
  });

  it('records an open once per work and version, opening the work when the branch has none', async () => {
    const { project, ava, mike } = await teamProject();
    await published(ava, publishBody());
    const first = await opened(mike, 'orders/export-example', 1, 'import-preview');
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    expect(first.body.use).toMatchObject({ version: 1, latestVersion: 1, kind: 'opened', work: { branch: 'import-preview' } });
    expect((await opened(mike, 'orders/export-example', 1, 'import-preview')).status).toBe(201);
    const types = (await eventsOf(project, owner)).map((event) => event.type);
    expect(types.filter((type) => type === 'file.opened')).toHaveLength(1);
    expect((await opened(mike, 'orders/export-example', 2)).body.code).toBe('version_not_found');
    const used = await request(app)
      .post('/api/workspace/files/uses')
      .set(asAgent(mike))
      .send({ kind: 'used', name: 'orders/export-example', version: 1, branch: 'main' });
    expect(used.status).toBe(400);
  });

  it('refuses a paused connection and anyone without a connection token', async () => {
    const { project, ava } = await teamProject();
    await published(ava, publishBody());
    expect((await request(app).get('/api/workspace/files').set(auth(owner))).status).toBe(401);
    const paused = await request(app).post(`/api/workspace/connections/${ava.id}/pause`).set(auth(owner));
    expect(paused.status).toBe(200);
    for (const res of [
      await request(app).get('/api/workspace/files').set(asAgent(ava)),
      await request(app).get('/api/workspace/files/version').query({ name: 'orders/export-example' }).set(asAgent(ava)),
      await publish(ava, publishBody({ baseVersion: 1, commit: commitFor('paused') })),
      await opened(ava, 'orders/export-example', 1),
    ]) {
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('connection_paused');
    }
    expect((await request(app).get(`/api/workspace/projects/${project.id}/files`).set(auth(owner))).status).toBe(200);
  });

  it('lists shared files for agents with what their work took, and records uses through MCP', async () => {
    const { ava, mike } = await teamProject();
    await published(ava, publishBody());
    await published(ava, publishBody({ baseVersion: 1, files: manifest(V2_FILES), note: 'Adds a tax column' }));
    await opened(mike, 'orders/export-example', 1, 'import-preview');

    const recorded = await callTool(mike, 'loxo_record_use', {
      name: 'orders/export-example',
      version: 1,
      purpose: 'import preview',
      branch: 'import-preview',
    });
    expect(recorded.isError).toBe(false);
    expect(JSON.parse(recorded.text).next).toBe(
      'Recorded: your work on import-preview relies on orders/export-example v1 for import preview. v2 is the latest; switching is your call.'
    );
    const listed = JSON.parse((await callTool(mike, 'loxo_list_files', { branch: 'import-preview' })).text);
    expect(listed.sharedFiles).toEqual([
      expect.objectContaining({
        name: 'orders/export-example',
        latestVersion: 2,
        files: 2,
        note: 'Adds a tax column',
        yours: { opened: [1], used: [{ version: 1, purpose: 'import preview' }], published: [] },
      }),
    ]);
    const http = await request(app).get('/api/workspace/files').query({ branch: 'nowhere' }).set(asAgent(mike));
    expect(http.body.resources[0].yours).toBeNull();

    const missing = await callTool(mike, 'loxo_record_use', { name: 'orders/export-example', version: 1, purpose: ' ', branch: 'main' });
    expect(missing).toMatchObject({ isError: true });
    expect(missing.text).toMatch(/what you used the version for/);

    const work = JSON.parse((await callTool(mike, 'loxo_get_work', { branch: 'import-preview' })).text);
    expect(work.work.sharedFiles).toEqual([
      { name: 'orders/export-example', latestVersion: 2, opened: [1], used: [{ version: 1, purpose: 'import preview' }], published: [] },
    ]);
  });
});

describe('shared files on the web', () => {
  it('shows every version and which work took which, to members only', async () => {
    const { project, ava, mike } = await teamProject();
    await published(ava, publishBody({ note: 'First cut' }));
    await published(ava, publishBody({ baseVersion: 1, files: manifest(V2_FILES), note: 'Adds a tax column' }));
    await opened(mike, 'orders/export-example', 1, 'import-preview');

    expect((await request(app).get(`/api/workspace/projects/${project.id}/files`).set(auth(outsider))).status).toBe(404);
    const res = await request(app).get(`/api/workspace/projects/${project.id}/files`).set(auth(writer));
    expect(res.status).toBe(200);
    const [resource] = res.body.resources;
    expect(resource).toMatchObject({ name: 'orders/export-example', latestVersion: 2, createdBy: { username: owner.username } });
    expect(resource.versions.map((version: { number: number; note: string }) => [version.number, version.note])).toEqual([
      [2, 'Adds a tax column'],
      [1, 'First cut'],
    ]);
    expect(resource.versions[0]).toMatchObject({ publishedBy: { username: owner.username }, publishedByAgent: { name: 'laptop' } });
    type Use = { owner: { username: string }; newest: number; reliesOn: number; opened: number[]; published: number[] };
    const byOwner = (uses: Use[]) =>
      Object.fromEntries(
        uses.map((use) => [use.owner.username, { newest: use.newest, reliesOn: use.reliesOn, opened: use.opened, published: use.published }])
      );
    expect(byOwner(resource.uses)).toEqual({
      [owner.username]: { newest: 2, reliesOn: 2, opened: [], published: [2, 1] },
      [writer.username]: { newest: 1, reliesOn: 1, opened: [1], published: [] },
    });

    // Opening a newer version to look at it does not change what the work relies on.
    await callTool(mike, 'loxo_record_use', { name: 'orders/export-example', version: 1, purpose: 'import preview', branch: 'import-preview' });
    await opened(mike, 'orders/export-example', 2, 'import-preview');
    const after = await request(app).get(`/api/workspace/projects/${project.id}/files`).set(auth(writer));
    expect(byOwner(after.body.resources[0].uses)[writer.username]).toEqual({ newest: 2, reliesOn: 1, opened: [2, 1], published: [] });
  });
});

describe('shared files in sessions', () => {
  it('lists shared files in the briefing with the version the work uses', async () => {
    const { ava, mike } = await teamProject();
    await published(ava, publishBody());
    await published(ava, publishBody({ baseVersion: 1, files: manifest(V2_FILES) }));
    await opened(mike, 'orders/export-example', 1);
    const session = new HookClient(mike);
    const brief = await session.send('session_start', { source: 'startup' });
    expect(brief.context).toContain('Shared files, latest versions:');
    expect(brief.context).toContain('> orders/export-example v2, 2 files. Your work uses v1. Example CSV export for orders');
    expect(brief.context).toContain('{loxo} open <name> [version]');

    await callTool(mike, 'loxo_record_use', { name: 'orders/export-example', version: 1, purpose: 'import preview', branch: 'main' });
    await opened(mike, 'orders/export-example', 2);
    const later = await new HookClient(mike).send('session_start', { source: 'startup' });
    expect(later.context).toContain('> orders/export-example v2, 2 files. Your work uses v1. Example CSV export for orders');
  });

  it('reminds a work that uses an older version once a newer one is out, and not the publisher', async () => {
    const { ava, mike } = await teamProject();
    await published(ava, publishBody());
    await opened(mike, 'orders/export-example', 1, 'import-preview');
    await callTool(mike, 'loxo_record_use', { name: 'orders/export-example', version: 1, purpose: 'import preview', branch: 'import-preview' });
    const reader = new HookClient(mike, 'import-preview');
    await reader.send('session_start', { source: 'startup' });
    const publisher = new HookClient(ava);
    await publisher.send('session_start', { source: 'startup' });

    await published(ava, publishBody({ baseVersion: 1, files: manifest(V2_FILES), note: 'Adds a tax column' }));
    const reminder = await reader.changes();
    expect(reminder.reminder).toBe(true);
    expect(reminder.context).toContain(
      `> Shared files orders/export-example: v2 is out, published by ${owner.username}'s Claude Code "laptop". Your work uses v1 (for import preview). Keep it or switch when you and your user choose; {loxo} open orders/export-example fetches v2. Note from the publisher: Adds a tax column`
    );
    expect((await reader.changes()).context).toBeNull();
    expect((await publisher.changes()).context).toBeNull();

    // Agents without hooks get the same line through MCP, naming the command instead of the hook's token.
    const updates = JSON.parse((await callTool(mike, 'loxo_updates', { after: 0, branch: 'import-preview' })).text);
    expect(updates.changes).toContainEqual(expect.stringContaining('Keep it or switch when you and your user choose; loxo open orders/export-example fetches v2.'));
    expect(JSON.stringify(updates)).not.toContain('{loxo}');

    // Looking at v2 without switching leaves the work on v1, and the next reminder says so.
    await opened(mike, 'orders/export-example', 2, 'import-preview');
    await published(ava, publishBody({ baseVersion: 2, commit: commitFor('v3'), files: manifest(V1_FILES) }));
    expect((await reader.changes()).context).toContain(
      `orders/export-example: v3 is out, published by ${owner.username}'s Claude Code "laptop". Your work uses v1 (for import preview).`
    );
    expect((await reader.changes()).context).toBeNull();

    // A work that already took the newest version hears nothing.
    await published(ava, publishBody({ baseVersion: 3, commit: commitFor('v4'), files: manifest(V2_FILES) }));
    await opened(mike, 'orders/export-example', 4, 'import-preview');
    expect((await reader.changes()).context).toBeNull();
  });

  it('holds the end of a turn once while a newer version has not reached the agent', async () => {
    const { ava, mike } = await teamProject();
    await published(ava, publishBody());
    await opened(mike, 'orders/export-example', 1);
    const session = new HookClient(mike);
    await session.send('session_start', { source: 'startup' });
    await session.send('prompt', { wants: { changes: true } });
    await published(ava, publishBody({ baseVersion: 1, files: manifest(V2_FILES) }));

    const held = await session.stop();
    expect(held.block).toBe(
      'Loxo: shared files your work uses have a newer version that you have not seen yet. Before you finish, call loxo_list_files with your branch to see which, and tell your user whether to switch.'
    );
    expect((await session.stop({ stopHookActive: true })).block).toBeNull();
    // The next prompt delivers the change in full, and later turns end without being held.
    const prompt = await session.send('prompt', { wants: { changes: true } });
    expect(prompt.context).toContain('orders/export-example: v2 is out');
    expect((await session.stop()).block).toBeNull();
  });
});

describe('shared files data', () => {
  it('keeps one row per resource name in a project', async () => {
    const { project, ava } = await teamProject();
    await published(ava, publishBody());
    const rows = await db
      .select()
      .from(sharedResources)
      .where(and(eq(sharedResources.projectId, project.id), eq(sharedResources.name, 'orders/export-example')));
    expect(rows).toHaveLength(1);
  });
});

describe('shared files after a change of role', () => {
  it("refuse a publish once the agent's owner no longer has write", async () => {
    const { project, mike } = await teamProject();
    await setRole(project, owner, writer, 'read');
    const refused = await publish(mike, publishBody());
    expect(refused.status).toBe(403);
    expect(refused.body.code).toBe('role_too_low');
    expect(await db.select().from(sharedResources).where(eq(sharedResources.projectId, project.id))).toEqual([]);

    await setRole(project, owner, writer, 'write');
    expect((await publish(mike, publishBody())).status).toBe(201);
  });
});
