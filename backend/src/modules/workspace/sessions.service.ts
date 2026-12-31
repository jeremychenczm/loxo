import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { db } from '../../db/client';
import { badRequest } from '../../http/errors';
import { actorOfAgent, assertConnectionActive, type AgentContext } from './connections.service';
import { changeProject, type ProjectChange } from './ledger';
import { agentSessions, type AgentSession, type SessionTurnState } from './schema';
import { attachSession, parseBranch } from './works.service';

/**
 * Sessions of connected agents, as their hooks report them. A session is keyed
 * by the client's session id plus, for a subagent, its agent id, and belongs
 * to the work of the branch it last reported. Starting a session that exists
 * is how resume and compaction arrive: an ended session starts again, a
 * running one only counts the compaction. Nothing is recorded for a paused
 * connection.
 *
 * The `...In` variants run inside a project change the caller opened and
 * already checked the connection in; the others are complete changes.
 */

export const SESSION_START_SOURCES = ['startup', 'resume', 'clear', 'compact', 'fork'] as const;
export type SessionStartSource = (typeof SESSION_START_SOURCES)[number];

/** What a running session reports between start and end. */
export const SESSION_EVENT_KINDS = ['prompt', 'tool', 'permission', 'stop'] as const;
export type SessionEventKind = (typeof SESSION_EVENT_KINDS)[number];

const TURN_STATE_AFTER: Readonly<Record<SessionEventKind, SessionTurnState>> = {
  prompt: 'working',
  tool: 'working',
  permission: 'waiting',
  stop: 'idle',
};

const MAX_ID_LENGTH = 200;
const MAX_LABEL_LENGTH = 100;

export interface SessionKey {
  /** The client's own session id. */
  clientSessionId: string;
  /** Set for a subagent, which shares its parent's session id. */
  agentId?: string | null;
}

export interface SessionStart extends SessionKey {
  agentType?: string | null;
  source: SessionStartSource;
  branch: string;
}

export interface SessionEvent extends SessionKey {
  kind: SessionEventKind;
  branch: string;
}

export interface SessionView {
  id: string;
  connectionId: string;
  clientSessionId: string;
  agentId: string | null;
  agentType: string | null;
  workId: string | null;
  branch: string | null;
  turnState: SessionTurnState;
  startedAt: Date;
  lastEventAt: Date;
  endedAt: Date | null;
  endReason: string | null;
  compactions: number;
}

function toView(session: AgentSession): SessionView {
  return {
    id: session.id,
    connectionId: session.connectionId,
    clientSessionId: session.clientSessionId,
    agentId: session.agentId,
    agentType: session.agentType,
    workId: session.workId,
    branch: session.branch,
    turnState: session.turnState,
    startedAt: session.startedAt,
    lastEventAt: session.lastEventAt,
    endedAt: session.endedAt,
    endReason: session.endReason,
    compactions: session.compactions,
  };
}

function textField(value: unknown, field: string, max: number, required: boolean): string | null {
  if (value === undefined || value === null || value === '') {
    if (required) throw badRequest('invalid_input', `${field} is required`);
    return null;
  }
  if (typeof value !== 'string' || value.length > max || /[\u0000-\u001f]/.test(value)) {
    throw badRequest('invalid_input', `${field} must be text of at most ${max} characters`);
  }
  return value;
}

function keyOf(input: SessionKey): { clientSessionId: string; agentId: string | null } {
  return {
    clientSessionId: textField(input.clientSessionId, 'clientSessionId', MAX_ID_LENGTH, true)!,
    agentId: textField(input.agentId, 'agentId', MAX_ID_LENGTH, false),
  };
}

function sameSession(connectionId: string, key: { clientSessionId: string; agentId: string | null }) {
  return and(
    eq(agentSessions.connectionId, connectionId),
    eq(agentSessions.clientSessionId, key.clientSessionId),
    key.agentId === null ? isNull(agentSessions.agentId) : eq(agentSessions.agentId, key.agentId)
  );
}

/** Validates a start before any change is opened. */
export function parseSessionStart(input: SessionStart): SessionStart {
  keyOf(input);
  textField(input.agentType, 'agentType', MAX_LABEL_LENGTH, false);
  if (!SESSION_START_SOURCES.includes(input.source)) {
    throw badRequest('invalid_input', `source must be one of: ${SESSION_START_SOURCES.join(', ')}`);
  }
  parseBranch(input.branch);
  return input;
}

/** A new, resumed, cleared or forked session waits for its owner's prompt; compaction leaves the turn as it was. */
export async function startSessionIn(change: ProjectChange, ctx: AgentContext, input: SessionStart): Promise<SessionView> {
  parseSessionStart(input);
  const key = keyOf(input);
  const agentType = textField(input.agentType, 'agentType', MAX_LABEL_LENGTH, false);
  const branch = parseBranch(input.branch);
  const compacted = input.source === 'compact' ? 1 : 0;
  const { tx, record } = change;

  const [existing] = await tx.select().from(agentSessions).where(sameSession(ctx.connection.id, key)).for('update');
  const session =
    existing ??
    (
      await tx
        .insert(agentSessions)
        .values({ projectId: ctx.project.id, connectionId: ctx.connection.id, ...key, agentType, compactions: compacted })
        .returning()
    )[0]!;
  const work = await attachSession(change, ctx, session, branch, input.source !== 'compact');

  const [updated] = await tx
    .update(agentSessions)
    .set({
      workId: work.id,
      branch,
      ...(existing
        ? {
            lastEventAt: sql`now()`,
            endedAt: null,
            endReason: null,
            compactions: sql`${agentSessions.compactions} + ${compacted}`,
            agentType: existing.agentType ?? agentType,
            ...(input.source === 'compact' ? {} : { turnState: 'idle' as const }),
          }
        : {}),
    })
    .where(eq(agentSessions.id, session.id))
    .returning();
  if (!existing || existing.endedAt) {
    await record(
      'session.started',
      {
        sessionId: session.id,
        connectionId: ctx.connection.id,
        agentId: key.agentId,
        agentType: updated!.agentType,
        source: input.source,
        branch,
        workId: work.id,
      },
      { sessionId: session.id }
    );
  }
  return toView(updated!);
}

/**
 * Records what a running session just did, which is what its work's status is
 * derived from. Moving to another branch moves the session to that branch's
 * work; after its work ended, the next prompt opens a new one. An unknown or
 * ended session is ignored: the client starts it first. Nothing goes into the
 * log unless a work opens.
 */
export async function noteSessionEventIn(
  change: ProjectChange,
  ctx: AgentContext,
  input: SessionEvent
): Promise<SessionView | null> {
  const key = keyOf(input);
  if (!SESSION_EVENT_KINDS.includes(input.kind)) {
    throw badRequest('invalid_input', `kind must be one of: ${SESSION_EVENT_KINDS.join(', ')}`);
  }
  const branch = parseBranch(input.branch);
  const [existing] = await change.tx.select().from(agentSessions).where(sameSession(ctx.connection.id, key)).for('update');
  if (!existing || existing.endedAt) return null;
  const work = await attachSession(change, ctx, existing, branch, input.kind === 'prompt');
  const [updated] = await change.tx
    .update(agentSessions)
    .set({ turnState: TURN_STATE_AFTER[input.kind], lastEventAt: sql`now()`, branch, workId: work.id })
    .where(eq(agentSessions.id, existing.id))
    .returning();
  return toView(updated!);
}

/** Whether the connection has a session under `input` that ended. */
export async function sessionEndedIn(change: ProjectChange, ctx: AgentContext, input: SessionKey): Promise<boolean> {
  const [row] = await change.tx
    .select({ endedAt: agentSessions.endedAt })
    .from(agentSessions)
    .where(sameSession(ctx.connection.id, keyOf(input)));
  return Boolean(row?.endedAt);
}

/** Ends a running session; an unknown session is ignored and an ended one stays as it was. */
export async function endSessionIn(
  change: ProjectChange,
  ctx: AgentContext,
  input: SessionKey & { reason?: string | null }
): Promise<SessionView | null> {
  const key = keyOf(input);
  const reason = textField(input.reason, 'reason', MAX_LABEL_LENGTH, false);
  const { tx, record } = change;
  const [existing] = await tx.select().from(agentSessions).where(sameSession(ctx.connection.id, key)).for('update');
  if (!existing) return null;
  if (existing.endedAt) return toView(existing);
  const [ended] = await tx
    .update(agentSessions)
    .set({ endedAt: sql`now()`, endReason: reason, lastEventAt: sql`now()` })
    .where(eq(agentSessions.id, existing.id))
    .returning();
  await record(
    'session.ended',
    { sessionId: existing.id, connectionId: ctx.connection.id, agentId: key.agentId, reason },
    { sessionId: existing.id }
  );
  return toView(ended!);
}

export async function startSession(ctx: AgentContext, input: SessionStart): Promise<SessionView> {
  parseSessionStart(input);
  return changeProject(ctx.project.id, actorOfAgent(ctx), async (change) => {
    await assertConnectionActive(change.tx, ctx.connection.id);
    return startSessionIn(change, ctx, input);
  });
}

export async function noteSessionEvent(ctx: AgentContext, input: SessionEvent): Promise<SessionView | null> {
  keyOf(input);
  if (!SESSION_EVENT_KINDS.includes(input.kind)) {
    throw badRequest('invalid_input', `kind must be one of: ${SESSION_EVENT_KINDS.join(', ')}`);
  }
  parseBranch(input.branch);
  return changeProject(ctx.project.id, actorOfAgent(ctx), async (change) => {
    await assertConnectionActive(change.tx, ctx.connection.id);
    return noteSessionEventIn(change, ctx, input);
  });
}

export async function endSession(ctx: AgentContext, input: SessionKey & { reason?: string | null }): Promise<SessionView | null> {
  keyOf(input);
  textField(input.reason, 'reason', MAX_LABEL_LENGTH, false);
  return changeProject(ctx.project.id, actorOfAgent(ctx), async (change) => {
    await assertConnectionActive(change.tx, ctx.connection.id);
    return endSessionIn(change, ctx, input);
  });
}

export interface SessionActivity {
  /** Client sessions; subagents are not counted. */
  sessions: number;
  /** Sessions that have not ended. */
  open: number;
  lastStartedAt: Date | null;
  lastEventAt: Date | null;
}

/** Session activity per connection, for the web; a connection whose hooks never reported is absent. */
export async function sessionActivityOfConnections(connectionIds: readonly string[]): Promise<Map<string, SessionActivity>> {
  const byConnection = new Map<string, SessionActivity>();
  if (connectionIds.length === 0) return byConnection;
  const rows = await db
    .select({
      connectionId: agentSessions.connectionId,
      sessions: sql<number>`count(*) filter (where ${agentSessions.agentId} is null)::int`,
      open: sql<number>`count(*) filter (where ${agentSessions.agentId} is null and ${agentSessions.endedAt} is null)::int`,
      lastStartedAt: sql<Date | null>`max(${agentSessions.startedAt})`,
      lastEventAt: sql<Date | null>`max(${agentSessions.lastEventAt})`,
    })
    .from(agentSessions)
    .where(inArray(agentSessions.connectionId, [...connectionIds]))
    .groupBy(agentSessions.connectionId);
  for (const row of rows) {
    byConnection.set(row.connectionId, {
      sessions: Number(row.sessions),
      open: Number(row.open),
      lastStartedAt: row.lastStartedAt ? new Date(row.lastStartedAt) : null,
      lastEventAt: row.lastEventAt ? new Date(row.lastEventAt) : null,
    });
  }
  return byConnection;
}

/** Whether this connection's hooks ever reported, for `loxo status` to spot hooks the client skips. */
export async function sessionActivityOf(connectionId: string): Promise<{ sessions: number; lastEventAt: Date | null }> {
  const [row] = await db
    .select({ sessions: sql<number>`count(*)::int`, lastEventAt: sql<Date | null>`max(${agentSessions.lastEventAt})` })
    .from(agentSessions)
    .where(eq(agentSessions.connectionId, connectionId));
  return { sessions: Number(row?.sessions ?? 0), lastEventAt: row?.lastEventAt ? new Date(row.lastEventAt) : null };
}
