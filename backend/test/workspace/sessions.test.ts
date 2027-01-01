import { eq } from 'drizzle-orm';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';
import { db } from '../../src/db/client';
import { authenticateAgent, type AgentContext } from '../../src/modules/workspace/connections.service';
import { agentSessions, projects, projectWorks } from '../../src/modules/workspace/schema';
import {
  endSession,
  noteSessionEvent,
  startSession,
  type SessionEventKind,
  type SessionStartSource,
  type SessionView,
} from '../../src/modules/workspace/sessions.service';
import { SILENT_AFTER_MS } from '../../src/modules/workspace/work-status';
import { updateOwnWork, workView } from '../../src/modules/workspace/works.service';
import {
  addMember,
  app,
  auth,
  connectAgent,
  createProject,
  eventsOf,
  setRole,
  signUp,
  unique,
  type TestConnection,
  type TestProject,
  type TestUser,
} from './support';

let owner: TestUser;
let writer: TestUser;
let project: TestProject;

beforeAll(async () => {
  [owner, writer] = await Promise.all([signUp('owner'), signUp('writer')]);
  project = await createProject(owner);
  await addMember(project, owner, writer, 'write');
});

const contextOf = (connection: TestConnection): Promise<AgentContext> => authenticateAgent(`Bearer ${connection.token}`);

async function freshAgent(): Promise<{ connection: TestConnection; ctx: AgentContext }> {
  const connection = await connectAgent(project, writer);
  return { connection, ctx: await contextOf(connection) };
}

async function lastSeq(): Promise<number> {
  const [row] = await db.select({ lastSeq: projects.lastSeq }).from(projects).where(eq(projects.id, project.id));
  return row!.lastSeq;
}

function web(connection: TestConnection, action: 'pause' | 'resume' | 'revoke') {
  return request(app).post(`/api/workspace/connections/${connection.id}/${action}`).set(auth(writer));
}

describe('agent sessions', () => {
  it('start once, naming the connection and the session in the log', async () => {
    const { connection, ctx } = await freshAgent();
    const head = await lastSeq();
    const clientSessionId = unique('session');

    const started = await startSession(ctx, { clientSessionId, source: 'startup', branch: 'main' });
    expect(started).toMatchObject({
      connectionId: connection.id,
      clientSessionId,
      agentId: null,
      agentType: null,
      workId: expect.any(String),
      branch: 'main',
      turnState: 'idle',
      endedAt: null,
      compactions: 0,
    });
    const again = await startSession(ctx, { clientSessionId, source: 'startup', branch: 'main' });
    expect(again).toMatchObject({ id: started.id, workId: started.workId });

    const events = await eventsOf(project, owner, head);
    expect(events.map((event) => event.type)).toEqual(['work.started', 'session.started']);
    expect(events[0]).toMatchObject({ connectionId: connection.id, sessionId: started.id, data: { workId: started.workId } });
    expect(events[1]).toMatchObject({
      type: 'session.started',
      actor: { userId: writer.id, username: writer.username },
      connectionId: connection.id,
      sessionId: started.id,
      data: {
        sessionId: started.id,
        connectionId: connection.id,
        agentId: null,
        agentType: null,
        source: 'startup',
        branch: 'main',
        workId: started.workId,
      },
    });
  });

  it('count compactions of a running session without logging them', async () => {
    const { ctx } = await freshAgent();
    const clientSessionId = unique('session');
    const started = await startSession(ctx, { clientSessionId, source: 'startup', branch: 'main' });
    const head = await lastSeq();

    await startSession(ctx, { clientSessionId, source: 'compact', branch: 'main' });
    const twice = await startSession(ctx, { clientSessionId, source: 'compact', branch: 'main' });
    expect(twice).toMatchObject({ id: started.id, compactions: 2, endedAt: null });
    expect(await eventsOf(project, owner, head)).toEqual([]);
  });

  it('count a compaction that is the first report of a session, and log the start', async () => {
    const { ctx } = await freshAgent();
    const head = await lastSeq();
    const started = await startSession(ctx, { clientSessionId: unique('session'), source: 'compact', branch: 'main' });
    expect(started.compactions).toBe(1);
    const events = await eventsOf(project, owner, head);
    expect(events.map((event) => [event.type, event.data.source ?? null])).toEqual([
      ['work.started', null],
      ['session.started', 'compact'],
    ]);
  });

  it('end once, and a resumed session starts again', async () => {
    const { ctx } = await freshAgent();
    const clientSessionId = unique('session');
    const started = await startSession(ctx, { clientSessionId, source: 'startup', branch: 'main' });
    const head = await lastSeq();

    const ended = await endSession(ctx, { clientSessionId, reason: 'logout' });
    expect(ended).toMatchObject({ id: started.id, endReason: 'logout' });
    expect(ended!.endedAt).not.toBeNull();
    const endedAgain = await endSession(ctx, { clientSessionId, reason: 'other' });
    expect(endedAgain).toMatchObject({ endedAt: ended!.endedAt, endReason: 'logout' });

    const resumed = await startSession(ctx, { clientSessionId, source: 'resume', branch: 'main' });
    expect(resumed).toMatchObject({ id: started.id, endedAt: null, endReason: null });

    const events = await eventsOf(project, owner, head);
    expect(events.map(({ type, sessionId, data }) => ({ type, sessionId, data }))).toEqual([
      {
        type: 'session.ended',
        sessionId: started.id,
        data: { sessionId: started.id, connectionId: ctx.connection.id, agentId: null, reason: 'logout' },
      },
      {
        type: 'session.started',
        sessionId: started.id,
        data: {
          sessionId: started.id,
          connectionId: ctx.connection.id,
          agentId: null,
          agentType: null,
          source: 'resume',
          branch: 'main',
          workId: started.workId,
        },
      },
    ]);
  });

  it('keep a subagent apart from the session it runs in', async () => {
    const { ctx } = await freshAgent();
    const clientSessionId = unique('session');
    const parent = await startSession(ctx, { clientSessionId, source: 'startup', branch: 'main' });
    const head = await lastSeq();

    const subagent = await startSession(ctx, { clientSessionId, agentId: 'agent-1', agentType: 'Explore', source: 'startup', branch: 'main' });
    expect(subagent.id).not.toBe(parent.id);
    expect(subagent).toMatchObject({ clientSessionId, agentId: 'agent-1', agentType: 'Explore' });
    await endSession(ctx, { clientSessionId, agentId: 'agent-1', reason: 'done' });

    const parentNow = await startSession(ctx, { clientSessionId, source: 'startup', branch: 'main' });
    expect(parentNow).toMatchObject({ id: parent.id, endedAt: null });
    const events = await eventsOf(project, owner, head);
    expect(events.map((event) => [event.type, event.data.agentId])).toEqual([
      ['session.started', 'agent-1'],
      ['session.ended', 'agent-1'],
    ]);
  });

  it('keep the same client session id on two connections apart', async () => {
    const [first, second] = [await freshAgent(), await freshAgent()];
    const clientSessionId = unique('session');
    const a = await startSession(first.ctx, { clientSessionId, source: 'startup', branch: 'main' });
    const b = await startSession(second.ctx, { clientSessionId, source: 'startup', branch: 'main' });
    expect(a.id).not.toBe(b.id);
  });

  it('start once when the same start arrives several times at once', async () => {
    const { ctx } = await freshAgent();
    const head = await lastSeq();
    const clientSessionId = unique('session');
    const results: SessionView[] = await Promise.all(
      Array.from({ length: 5 }, () => startSession(ctx, { clientSessionId, source: 'startup', branch: 'main' }))
    );
    expect(new Set(results.map((session) => session.id)).size).toBe(1);
    expect((await eventsOf(project, owner, head)).map((event) => event.type)).toEqual(['work.started', 'session.started']);
  });

  it('ignore the end of a session never started', async () => {
    const { ctx } = await freshAgent();
    const head = await lastSeq();
    expect(await endSession(ctx, { clientSessionId: unique('session') })).toBeNull();
    expect(await lastSeq()).toBe(head);
  });

  it('refuse malformed reports', async () => {
    const { ctx } = await freshAgent();
    const head = await lastSeq();
    const invalid = { status: 400, code: 'invalid_input' };
    const start = (input: Partial<Parameters<typeof startSession>[1]>) =>
      startSession(ctx, { clientSessionId: unique('session'), source: 'startup', branch: 'main', ...input });
    for (const input of [
      { clientSessionId: '' },
      { clientSessionId: 'x'.repeat(201) },
      { clientSessionId: 'line\nbreak' },
      { agentType: 'x'.repeat(101) },
      { source: 'reboot' as unknown as SessionStartSource },
      { branch: '' },
      { branch: ' main' },
      { branch: 'x'.repeat(256) },
      { branch: 'tab\there' },
      { branch: undefined as unknown as string },
    ]) {
      await expect(start(input)).rejects.toMatchObject(invalid);
    }
    await expect(endSession(ctx, { clientSessionId: unique('session'), reason: 'x'.repeat(101) })).rejects.toMatchObject(invalid);
    await expect(
      noteSessionEvent(ctx, { clientSessionId: unique('session'), kind: 'nap' as unknown as SessionEventKind, branch: 'main' })
    ).rejects.toMatchObject(invalid);
    expect(await lastSeq()).toBe(head);
  });
});

describe('sessions on works', () => {
  const statusOf = async (session: SessionView) => (await workView(session.workId!)).status;

  it('follow the turn the session reports, logging none of it', async () => {
    const { ctx } = await freshAgent();
    const clientSessionId = unique('session');
    const note = (kind: SessionEventKind) => noteSessionEvent(ctx, { clientSessionId, kind, branch: 'main' });
    const started = await startSession(ctx, { clientSessionId, source: 'startup', branch: 'main' });
    const head = await lastSeq();
    expect(await statusOf(started)).toBe('turn_done');

    expect(await note('prompt')).toMatchObject({ id: started.id, workId: started.workId, turnState: 'working' });
    expect(await statusOf(started)).toBe('working');
    expect(await note('permission')).toMatchObject({ turnState: 'waiting' });
    expect(await statusOf(started)).toBe('waiting');
    expect(await note('tool')).toMatchObject({ turnState: 'working' });
    expect(await startSession(ctx, { clientSessionId, source: 'compact', branch: 'main' })).toMatchObject({
      turnState: 'working',
    });
    expect(await note('stop')).toMatchObject({ turnState: 'idle' });
    expect(await statusOf(started)).toBe('turn_done');

    await note('prompt');
    expect(await startSession(ctx, { clientSessionId, source: 'clear', branch: 'main' })).toMatchObject({ turnState: 'idle' });
    expect(await eventsOf(project, owner, head)).toEqual([]);
  });

  it('go silent after half an hour without events in a turn, and come back with the next event', async () => {
    const { ctx } = await freshAgent();
    const clientSessionId = unique('session');
    const started = await startSession(ctx, { clientSessionId, source: 'startup', branch: 'main' });
    await noteSessionEvent(ctx, { clientSessionId, kind: 'tool', branch: 'main' });
    const longAgo = new Date(Date.now() - SILENT_AFTER_MS - 60_000);
    await db.update(agentSessions).set({ lastEventAt: longAgo }).where(eq(agentSessions.id, started.id));
    expect(await statusOf(started)).toBe('silent');

    await noteSessionEvent(ctx, { clientSessionId, kind: 'tool', branch: 'main' });
    expect(await statusOf(started)).toBe('working');
  });

  it('put two windows on the same branch under one work', async () => {
    const { ctx } = await freshAgent();
    const [first, second] = [unique('session'), unique('session')];
    const a = await startSession(ctx, { clientSessionId: first, source: 'startup', branch: 'main' });
    const head = await lastSeq();
    const b = await startSession(ctx, { clientSessionId: second, source: 'startup', branch: 'main' });
    expect(b.workId).toBe(a.workId);
    expect((await eventsOf(project, owner, head)).map((event) => event.type)).toEqual(['session.started']);

    await noteSessionEvent(ctx, { clientSessionId: first, kind: 'prompt', branch: 'main' });
    expect(await statusOf(a)).toBe('working');
    await noteSessionEvent(ctx, { clientSessionId: second, kind: 'permission', branch: 'main' });
    expect(await statusOf(a)).toBe('waiting');
    await endSession(ctx, { clientSessionId: second });
    expect(await statusOf(a)).toBe('working');
  });

  it('move a session to the work of the branch it switched to', async () => {
    const { ctx } = await freshAgent();
    const clientSessionId = unique('session');
    const started = await startSession(ctx, { clientSessionId, source: 'startup', branch: 'main' });
    const head = await lastSeq();

    const moved = await noteSessionEvent(ctx, { clientSessionId, kind: 'tool', branch: 'feature/export' });
    expect(moved).toMatchObject({ id: started.id, branch: 'feature/export', turnState: 'working' });
    expect(moved!.workId).not.toBe(started.workId);
    const events = await eventsOf(project, owner, head);
    expect(events.map((event) => [event.type, event.sessionId, event.data.branch])).toEqual([
      ['work.started', started.id, 'feature/export'],
    ]);
    expect(await statusOf(moved!)).toBe('working');
    expect(await statusOf(started)).toBe('turn_done');

    const back = await noteSessionEvent(ctx, { clientSessionId, kind: 'tool', branch: 'main' });
    expect(back!.workId).toBe(started.workId);
    expect(await lastSeq()).toBe(head + 1);
  });

  it('stay on a work that ended for the rest of the turn, and start a new one with the next prompt', async () => {
    const { ctx } = await freshAgent();
    const clientSessionId = unique('session');
    const started = await startSession(ctx, { clientSessionId, source: 'startup', branch: 'main' });
    await noteSessionEvent(ctx, { clientSessionId, kind: 'prompt', branch: 'main' });
    await updateOwnWork(ctx, { branch: 'main', baseVersion: 1, changes: { end: { result: 'Exported' } } });
    const head = await lastSeq();

    for (const kind of ['tool', 'permission', 'stop'] as const) {
      expect(await noteSessionEvent(ctx, { clientSessionId, kind, branch: 'main' })).toMatchObject({ workId: started.workId });
    }
    expect(await startSession(ctx, { clientSessionId, source: 'compact', branch: 'main' })).toMatchObject({
      workId: started.workId,
    });
    expect(await lastSeq()).toBe(head);
    expect(await statusOf(started)).toBe('ended');

    const next = await noteSessionEvent(ctx, { clientSessionId, kind: 'prompt', branch: 'main' });
    expect(next!.workId).not.toBe(started.workId);
    expect(await statusOf(next!)).toBe('working');
    expect((await eventsOf(project, owner, head)).map((event) => event.type)).toEqual(['work.started']);
  });

  it('start a new work when a session whose work ended starts again or moves branch', async () => {
    const { ctx } = await freshAgent();
    const ended = async () => {
      const clientSessionId = unique('session');
      const session = await startSession(ctx, { clientSessionId, source: 'startup', branch: 'main' });
      const [work] = await db.select().from(projectWorks).where(eq(projectWorks.id, session.workId!));
      await updateOwnWork(ctx, { branch: 'main', baseVersion: work!.version, changes: { end: { result: 'Done' } } });
      return { clientSessionId, session };
    };

    const cleared = await ended();
    const afterClear = await startSession(ctx, { clientSessionId: cleared.clientSessionId, source: 'clear', branch: 'main' });
    expect(afterClear.workId).not.toBe(cleared.session.workId);

    const moved = await ended();
    const afterMove = await noteSessionEvent(ctx, { clientSessionId: moved.clientSessionId, kind: 'tool', branch: 'other' });
    expect(afterMove).toMatchObject({ branch: 'other' });
    expect(afterMove!.workId).not.toBe(moved.session.workId);
  });

  it('ignore events of a session that is unknown or has ended', async () => {
    const { ctx } = await freshAgent();
    const clientSessionId = unique('session');
    await startSession(ctx, { clientSessionId, source: 'startup', branch: 'main' });
    await endSession(ctx, { clientSessionId });
    const head = await lastSeq();
    expect(await noteSessionEvent(ctx, { clientSessionId, kind: 'prompt', branch: 'main' })).toBeNull();
    expect(
      await noteSessionEvent(ctx, { clientSessionId: unique('session'), kind: 'prompt', branch: 'other' })
    ).toBeNull();
    expect(await lastSeq()).toBe(head);
  });
});

describe('a connection that stops serving', () => {
  it('records nothing while paused, even when the pause lands after the request was authenticated', async () => {
    const { connection, ctx } = await freshAgent();
    const clientSessionId = unique('session');
    await startSession(ctx, { clientSessionId, source: 'startup', branch: 'main' });

    expect((await web(connection, 'pause')).status).toBe(200);
    const head = await lastSeq();
    await expect(startSession(ctx, { clientSessionId: unique('session'), source: 'startup', branch: 'main' })).rejects.toMatchObject({
      status: 403,
      code: 'connection_paused',
    });
    await expect(endSession(ctx, { clientSessionId })).rejects.toMatchObject({ status: 403, code: 'connection_paused' });
    await expect(noteSessionEvent(ctx, { clientSessionId, kind: 'tool', branch: 'other' })).rejects.toMatchObject({
      status: 403,
      code: 'connection_paused',
    });
    expect(await lastSeq()).toBe(head);

    expect((await web(connection, 'resume')).status).toBe(200);
    expect(await endSession(await contextOf(connection), { clientSessionId })).toMatchObject({ endedAt: expect.any(Date) });
  });

  it('records nothing once revoked, with the context from before the revocation', async () => {
    const { connection, ctx } = await freshAgent();
    expect((await web(connection, 'revoke')).status).toBe(200);
    const head = await lastSeq();
    await expect(startSession(ctx, { clientSessionId: unique('session'), source: 'startup', branch: 'main' })).rejects.toMatchObject({
      status: 401,
      code: 'connection_revoked',
    });
    expect(await lastSeq()).toBe(head);
  });

  it("records nothing once its owner's role is too low to connect agents", async () => {
    const { ctx } = await freshAgent();
    await setRole(project, owner, writer, 'read');
    try {
      const head = await lastSeq();
      await expect(startSession(ctx, { clientSessionId: unique('session'), source: 'startup', branch: 'main' })).rejects.toMatchObject({
        status: 403,
        code: 'role_too_low',
      });
      expect(await lastSeq()).toBe(head);
    } finally {
      await setRole(project, owner, writer, 'write');
    }
    await expect(startSession(ctx, { clientSessionId: unique('session'), source: 'startup', branch: 'main' })).resolves.toMatchObject({
      endedAt: null,
    });
  });
});
