import { createHash } from 'node:crypto';
import { and, asc, eq, gt, isNull, lte, sql } from 'drizzle-orm';
import { db, type Tx } from '../../db/client';
import { users } from '../../db/schema';
import { badRequest, HttpError, notFound } from '../../http/errors';
import { projectEvents, projects, requestRecords, type Project } from './schema';

/**
 * Every change to a project goes through `changeProject`: one transaction that
 * first takes the project's row lock, then makes the change, appends its
 * events, and stores the response of a request that carried an id. Holding the
 * project lock from the start serializes a project's writers, which keeps the
 * event sequence gap-free and in commit order, makes version checks exact, and
 * gives every writer the same lock order.
 */

export const PROJECT_EVENT_TYPES = [
  'project.created',
  'project.renamed',
  'member.joined',
  'member.role_changed',
  'member.removed',
  'member.left',
  'invite.created',
  'invite.revoked',
  'connection.created',
  'connection.paused',
  'connection.resumed',
  'connection.revoked',
  'session.started',
  'session.ended',
  'work.started',
  'work.updated',
  'work.ended',
  'goal.proposed',
  'goal.confirmed',
  'goal.withdrawn',
  'decision.proposed',
  'decision.confirmed',
  'decision.withdrawn',
  'file.published',
  'file.opened',
  'file.used',
] as const;
export type ProjectEventType = (typeof PROJECT_EVENT_TYPES)[number];

const REQUEST_ID = /^[A-Za-z0-9_-]{8,100}$/;
const MAX_EVENTS_PER_PAGE = 500;
const DEFAULT_EVENTS_PER_PAGE = 100;

export const projectNotFound = () => notFound('Project not found');

/** Who makes a change. An agent acts for its connection's owner. */
export interface Actor {
  userId: string;
  connectionId?: string | null;
  sessionId?: string | null;
}

export interface ProjectChange {
  readonly tx: Tx;
  /** The project row as locked at the start of the change. */
  readonly project: Project;
  /** Appends an event in this transaction and returns its sequence number. */
  record(type: ProjectEventType, data?: Record<string, unknown>, options?: { sessionId?: string | null }): Promise<number>;
}

/** Makes a write idempotent: a retry with the same id and input gets the first response. */
export interface RequestKey {
  id: string;
  operation: string;
  input: unknown;
}

/** A 409 whose body also tells the caller the state it conflicted with. */
export class StateConflict extends HttpError {
  constructor(
    code: string,
    message: string,
    readonly details: Record<string, unknown>
  ) {
    super(409, code, message);
  }
}

export function assertVersion(current: number, base: number, what: string): void {
  if (current !== base) {
    throw new StateConflict(
      'version_conflict',
      `The ${what} changed after version ${base} and is now at version ${current}; read it again and redo the change`,
      { currentVersion: current }
    );
  }
}

/** The version a writer read; required by versioned changes. */
export function parseBaseVersion(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw badRequest('invalid_input', 'baseVersion must be the version you read, a whole number from 1');
  }
  return value;
}

/** An optional request id; absent means the write is not deduplicated. */
export function parseRequestId(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !REQUEST_ID.test(value)) {
    throw badRequest('invalid_input', 'requestId must be 8 to 100 letters, digits, dashes or underscores');
  }
  return value;
}

/** JSON with sorted keys and without undefined members, so equal inputs hash equally. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value instanceof Date) return JSON.stringify(value.toISOString());
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, member]) => member !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, member]) => `${JSON.stringify(key)}:${canonicalJson(member)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

function requestHash(request: RequestKey): string {
  return createHash('sha256').update(canonicalJson({ operation: request.operation, input: request.input })).digest('hex');
}

/** Takes the next sequence number and appends the event. The caller's transaction must hold the project lock. */
async function appendEvent(
  tx: Tx,
  projectId: string,
  actor: Actor | null,
  type: ProjectEventType,
  data: Record<string, unknown>,
  sessionId: string | null
): Promise<number> {
  const [row] = await tx
    .update(projects)
    .set({ lastSeq: sql`${projects.lastSeq} + 1` })
    .where(eq(projects.id, projectId))
    .returning({ seq: projects.lastSeq });
  if (!row) throw projectNotFound();
  await tx.insert(projectEvents).values({
    projectId,
    seq: row.seq,
    type,
    actorUserId: actor?.userId ?? null,
    actorConnectionId: actor?.connectionId ?? null,
    sessionId,
    data,
  });
  return row.seq;
}

/** For the transaction that creates the project, which already owns its new, unshared row. */
export function recordFirstEvent(
  tx: Tx,
  projectId: string,
  actor: Actor,
  data: Record<string, unknown>
): Promise<number> {
  return appendEvent(tx, projectId, actor, 'project.created', data, null);
}

/**
 * Runs `run` as one change to the project. With `request`, a retry returns the
 * stored response (in its JSON form) without running again, and a reused id
 * with different input is refused. Failed changes store nothing, so a retry
 * after an error runs afresh.
 */
export async function changeProject<T>(
  projectId: string,
  actor: Actor,
  run: (change: ProjectChange) => Promise<T>,
  request?: RequestKey
): Promise<T> {
  return db.transaction(async (tx) => {
    const [project] = await tx.select().from(projects).where(eq(projects.id, projectId)).for('no key update');
    if (!project) throw projectNotFound();

    const hash = request ? requestHash(request) : null;
    if (request) {
      const [previous] = await tx
        .select({ inputHash: requestRecords.inputHash, response: requestRecords.response })
        .from(requestRecords)
        .where(
          and(
            eq(requestRecords.projectId, projectId),
            eq(requestRecords.userId, actor.userId),
            actor.connectionId ? eq(requestRecords.connectionId, actor.connectionId) : isNull(requestRecords.connectionId),
            eq(requestRecords.requestId, request.id)
          )
        );
      if (previous) {
        if (previous.inputHash !== hash) {
          throw new HttpError(409, 'request_id_reused', 'This request id was already used for a different request; use a new id');
        }
        return previous.response as T;
      }
    }

    const result = await run({
      tx,
      project,
      record: (type, data = {}, options = {}) =>
        appendEvent(tx, projectId, actor, type, data, options.sessionId ?? actor.sessionId ?? null),
    });

    if (request) {
      await tx.insert(requestRecords).values({
        projectId,
        userId: actor.userId,
        connectionId: actor.connectionId ?? null,
        requestId: request.id,
        operation: request.operation,
        inputHash: hash!,
        response: JSON.parse(JSON.stringify(result ?? null)),
      });
    }
    return result;
  });
}

/** The project's latest event sequence number. */
export async function lastSeqOf(projectId: string): Promise<number> {
  const [project] = await db.select({ lastSeq: projects.lastSeq }).from(projects).where(eq(projects.id, projectId));
  if (!project) throw projectNotFound();
  return project.lastSeq;
}

export interface EventView {
  seq: number;
  type: ProjectEventType;
  at: Date;
  actor: { userId: string; username: string } | null;
  connectionId: string | null;
  sessionId: string | null;
  data: Record<string, unknown>;
}

export interface EventPage {
  events: EventView[];
  /** The newest sequence number when the page was read. */
  lastSeq: number;
  hasMore: boolean;
}

export function parseEventPage(query: Record<string, unknown>): { after: number; limit: number } {
  const after = query.after === undefined ? 0 : Number(query.after);
  const limit = query.limit === undefined ? DEFAULT_EVENTS_PER_PAGE : Number(query.limit);
  if (!Number.isSafeInteger(after) || after < 0) throw badRequest('invalid_input', 'after must be a sequence number from 0');
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_EVENTS_PER_PAGE) {
    throw badRequest('invalid_input', `limit must be between 1 and ${MAX_EVENTS_PER_PAGE}`);
  }
  return { after, limit };
}

/** Events after `after`, oldest first, read from one snapshot so `lastSeq` matches the page. */
export async function eventsAfter(projectId: string, after: number, limit: number): Promise<EventPage> {
  return db.transaction(
    async (tx) => {
      const [project] = await tx.select({ lastSeq: projects.lastSeq }).from(projects).where(eq(projects.id, projectId));
      if (!project) throw projectNotFound();
      const rows = await tx
        .select({ event: projectEvents, username: users.username })
        .from(projectEvents)
        .leftJoin(users, eq(users.id, projectEvents.actorUserId))
        .where(and(eq(projectEvents.projectId, projectId), gt(projectEvents.seq, after), lte(projectEvents.seq, project.lastSeq)))
        .orderBy(asc(projectEvents.seq))
        .limit(limit);
      const events = rows.map(({ event, username }) => ({
        seq: event.seq,
        type: event.type as ProjectEventType,
        at: event.createdAt,
        actor: event.actorUserId && username ? { userId: event.actorUserId, username } : null,
        connectionId: event.actorConnectionId,
        sessionId: event.sessionId,
        data: event.data,
      }));
      const lastReturned = events.at(-1)?.seq ?? after;
      return { events, lastSeq: project.lastSeq, hasMore: lastReturned < project.lastSeq };
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' }
  );
}
