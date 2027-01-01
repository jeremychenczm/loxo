import { and, asc, eq, isNull, lt, ne, or, sql } from 'drizzle-orm';
import { db, type Executor, type Tx } from '../../db/client';
import { users, type RepositoryRole } from '../../db/schema';
import { HttpError, unauthorized } from '../../http/errors';
import { atLeast } from '../access/roles';
import { changeProject, type Actor } from './ledger';
import { CONNECTION_MIN_ROLE } from './policy';
import { endOpenWorks } from './work-events';
import { CONNECT_CODE_PREFIX, CONNECTION_TOKEN_PREFIX, hashIfWellFormed, hashSecret, newSecret } from './secrets';
import {
  agentConnections,
  connectCodes,
  projectMembers,
  projects,
  type AgentClient,
  type AgentConnection,
  type ConnectionStatus,
  type Project,
} from './schema';

/**
 * Agent connections. A member asks for a one-time code on the web, and
 * `loxo connect` on their computer trades it for a bearer token; only hashes
 * of codes and tokens are stored. A connection works while it is not revoked
 * and its owner still holds at least write on the project; a paused one is
 * recognized but gets no service.
 */

const CODE_LIFETIME_MINUTES = 15;
/** Activity is recorded at most this often per connection. */
const ACTIVITY_GRANULARITY_SECONDS = 15;

export interface ConnectionView {
  id: string;
  projectId: string;
  client: AgentClient;
  name: string | null;
  status: ConnectionStatus;
  /** When it was last paused or resumed. */
  statusChangedAt: Date | null;
  /** `loxo pause` ran on its computer, which has not resumed since; its hooks stay quiet until it does. */
  pausedOnComputer: boolean;
  owner: { userId: string; username: string };
  lastActivityAt: Date | null;
  createdAt: Date;
  revokedAt: Date | null;
}

export interface ConnectedProject {
  id: string;
  name: string;
  repository: string;
}

/** Who an agent is, resolved from its token on every request. */
export interface AgentContext {
  connection: AgentConnection;
  project: Project;
  owner: { userId: string; username: string; role: RepositoryRole };
}

export const connectionNotFound = () => new HttpError(404, 'connection_not_found', 'Connection not found');
const codeNotFound = () =>
  new HttpError(404, 'code_not_found', 'This connection code does not exist; create a new one in the project');
export const connectionRevoked = () =>
  new HttpError(409, 'connection_revoked', 'This connection was revoked; connect again with a new code');
const tokenRevoked = () =>
  new HttpError(401, 'connection_revoked', 'This Loxo connection was revoked; connect again with a new code');
export const connectionPaused = () =>
  new HttpError(403, 'connection_paused', 'This connection is paused; Loxo records nothing for it until its owner resumes it');

function toView(connection: AgentConnection, username: string): ConnectionView {
  return {
    id: connection.id,
    projectId: connection.projectId,
    client: connection.client,
    name: connection.name,
    status: connection.status,
    statusChangedAt: connection.statusChangedAt,
    pausedOnComputer: connection.pausedOnComputer,
    owner: { userId: connection.userId, username },
    lastActivityAt: connection.lastActivityAt,
    createdAt: connection.createdAt,
    revokedAt: connection.revokedAt,
  };
}

function toConnectedProject(project: Project): ConnectedProject {
  return { id: project.id, name: project.name, repository: project.repository };
}

/** Refuses an owner who left the project or no longer may connect agents. */
function assertMayConnect(role: RepositoryRole | null, subject: 'you' | 'owner'): RepositoryRole {
  const who = subject === 'you' ? 'You are' : 'The owner of this connection is';
  if (!role) throw new HttpError(403, 'not_a_member', `${who} no longer a member of this project`);
  if (!atLeast(role, CONNECTION_MIN_ROLE)) {
    const has = subject === 'you' ? 'You have' : 'The owner of this connection has';
    throw new HttpError(403, 'role_too_low', `${has} ${role} access; connecting an agent needs ${CONNECTION_MIN_ROLE}`);
  }
  return role;
}

async function viewOf(connectionId: string, ex: Executor = db): Promise<ConnectionView> {
  const [row] = await ex
    .select({ connection: agentConnections, username: users.username })
    .from(agentConnections)
    .innerJoin(users, eq(users.id, agentConnections.userId))
    .where(eq(agentConnections.id, connectionId));
  if (!row) throw connectionNotFound();
  return toView(row.connection, row.username);
}

export async function createConnectCode(projectId: string, userId: string): Promise<{ code: string; expiresAt: Date }> {
  const code = newSecret(CONNECT_CODE_PREFIX, 20);
  const [row] = await db
    .insert(connectCodes)
    .values({
      projectId,
      userId,
      codeHash: hashSecret(code),
      expiresAt: sql`now() + make_interval(mins => ${CODE_LIFETIME_MINUTES}::int)`,
    })
    .returning({ expiresAt: connectCodes.expiresAt });
  return { code, expiresAt: row!.expiresAt };
}

const codeExpired = sql<boolean>`${connectCodes.expiresAt} <= now()`;

/** A used code says so even after it would have expired. */
function assertCodeUsable(code: { usedAt: Date | null }, expired: boolean): void {
  if (code.usedAt) throw new HttpError(410, 'code_used', 'This connection code was already used; create a new one');
  if (expired) throw new HttpError(410, 'code_expired', 'This connection code has expired; create a new one');
}

async function lockedRole(ex: Executor, projectId: string, userId: string): Promise<RepositoryRole | null> {
  const [row] = await ex
    .select({ role: projectMembers.role })
    .from(projectMembers)
    .where(and(eq(projectMembers.projectId, projectId), eq(projectMembers.userId, userId)))
    .for('share');
  return row?.role ?? null;
}

/** What `loxo connect` shows and checks before using a code; does not use it up. */
export async function previewConnectCode(code: unknown): Promise<{
  project: ConnectedProject;
  member: { username: string; role: RepositoryRole };
  expiresAt: Date;
}> {
  const codeHash = hashIfWellFormed(code, CONNECT_CODE_PREFIX);
  if (!codeHash) throw codeNotFound();
  const [row] = await db
    .select({ code: connectCodes, expired: codeExpired, project: projects, username: users.username, role: projectMembers.role })
    .from(connectCodes)
    .innerJoin(projects, eq(projects.id, connectCodes.projectId))
    .innerJoin(users, eq(users.id, connectCodes.userId))
    .leftJoin(
      projectMembers,
      and(eq(projectMembers.projectId, connectCodes.projectId), eq(projectMembers.userId, connectCodes.userId))
    )
    .where(eq(connectCodes.codeHash, codeHash))
    .limit(1);
  if (!row) throw codeNotFound();
  assertCodeUsable(row.code, row.expired);
  const role = assertMayConnect(row.role, 'you');
  return { project: toConnectedProject(row.project), member: { username: row.username, role }, expiresAt: row.code.expiresAt };
}

/** Uses up the code and creates the connection; the plaintext token is returned only here. */
export async function redeemConnectCode(
  code: unknown,
  input: { client: AgentClient; name: string | null }
): Promise<{
  token: string;
  connection: ConnectionView;
  project: ConnectedProject;
  member: { username: string; role: RepositoryRole };
}> {
  const codeHash = hashIfWellFormed(code, CONNECT_CODE_PREFIX);
  if (!codeHash) throw codeNotFound();
  // The project lock comes before the code's, as in every project change.
  const [located] = await db
    .select({ projectId: connectCodes.projectId, userId: connectCodes.userId })
    .from(connectCodes)
    .where(eq(connectCodes.codeHash, codeHash));
  if (!located) throw codeNotFound();

  return changeProject(located.projectId, { userId: located.userId }, async ({ tx, project, record }) => {
    const [row] = await tx
      .select({ code: connectCodes, expired: codeExpired })
      .from(connectCodes)
      .where(eq(connectCodes.codeHash, codeHash))
      .for('update');
    if (!row) throw codeNotFound();
    assertCodeUsable(row.code, row.expired);
    const { userId } = row.code;
    const role = assertMayConnect(await lockedRole(tx, project.id, userId), 'you');

    const token = newSecret(CONNECTION_TOKEN_PREFIX, 32);
    const [connection] = await tx
      .insert(agentConnections)
      .values({
        projectId: project.id,
        userId,
        client: input.client,
        name: input.name,
        tokenHash: hashSecret(token),
        lastActivityAt: sql`now()`,
      })
      .returning();
    await tx
      .update(connectCodes)
      .set({ usedAt: sql`now()`, connectionId: connection!.id })
      .where(eq(connectCodes.id, row.code.id));

    const view = await viewOf(connection!.id, tx);
    await record('connection.created', eventDataOf(view));
    return { token, connection: view, project: toConnectedProject(project), member: { username: view.owner.username, role } };
  });
}

/** Resolves an agent's bearer token; refused when revoked, unknown, or the owner may no longer connect. */
export async function authenticateAgent(authorization: string | undefined): Promise<AgentContext> {
  const bearer = authorization?.startsWith('Bearer ') ? authorization.slice('Bearer '.length) : '';
  const tokenHash = hashIfWellFormed(bearer, CONNECTION_TOKEN_PREFIX);
  if (!tokenHash) {
    // MCP clients reach here when their header helper did not run, as in a folder Claude Code has not trusted.
    throw unauthorized(
      'A Loxo connection token is required. Clients add it through the helper loxo connect set up, and Claude Code runs that helper only in a folder it trusts; run loxo status in the checkout to see what is missing.'
    );
  }
  const [row] = await db
    .select({ connection: agentConnections, project: projects, username: users.username, role: projectMembers.role })
    .from(agentConnections)
    .innerJoin(projects, eq(projects.id, agentConnections.projectId))
    .innerJoin(users, eq(users.id, agentConnections.userId))
    .leftJoin(
      projectMembers,
      and(eq(projectMembers.projectId, agentConnections.projectId), eq(projectMembers.userId, agentConnections.userId))
    )
    .where(eq(agentConnections.tokenHash, tokenHash))
    .limit(1);
  if (!row) throw new HttpError(401, 'invalid_token', 'This Loxo token is not recognized; connect again with a new code');
  if (row.connection.status === 'revoked') throw tokenRevoked();
  const role = assertMayConnect(row.role, 'owner');
  return {
    connection: row.connection,
    project: row.project,
    owner: { userId: row.connection.userId, username: row.username, role },
  };
}

/** An agent's changes are its owner's, done through its connection. */
export function actorOfAgent(ctx: AgentContext): Actor {
  return { userId: ctx.owner.userId, connectionId: ctx.connection.id };
}

/**
 * Checks an agent's connection again inside a project change. The request was
 * authenticated before the project lock was taken; a pause, revocation or
 * demotion that committed in between is seen here, since all of them hold that
 * lock too.
 */
export async function assertConnectionActive(tx: Tx, connectionId: string): Promise<void> {
  const [row] = await tx
    .select({ status: agentConnections.status, role: projectMembers.role })
    .from(agentConnections)
    .leftJoin(
      projectMembers,
      and(eq(projectMembers.projectId, agentConnections.projectId), eq(projectMembers.userId, agentConnections.userId))
    )
    .where(eq(agentConnections.id, connectionId));
  if (!row || row.status === 'revoked') throw tokenRevoked();
  assertMayConnect(row.role, 'owner');
  if (row.status === 'paused') throw connectionPaused();
}

/** Records activity for an active connection, at most once per granularity window. */
export async function touchActivity(connectionId: string): Promise<void> {
  await db
    .update(agentConnections)
    .set({ lastActivityAt: sql`now()` })
    .where(
      and(
        eq(agentConnections.id, connectionId),
        eq(agentConnections.status, 'active'),
        or(
          isNull(agentConnections.lastActivityAt),
          lt(agentConnections.lastActivityAt, sql`now() - make_interval(secs => ${ACTIVITY_GRANULARITY_SECONDS})`)
        )
      )
    );
}

/** How long revoked connections stay listed on the web, so a member can still tell what one was. */
const REVOKED_LISTED_DAYS = 30;

/** Connections that have not been revoked, oldest first; with `includeRevoked`, also those revoked recently. */
export async function listConnections(projectId: string, options: { includeRevoked?: boolean } = {}): Promise<ConnectionView[]> {
  const kept = options.includeRevoked
    ? or(
        ne(agentConnections.status, 'revoked'),
        sql`${agentConnections.revokedAt} > now() - make_interval(days => ${REVOKED_LISTED_DAYS})`
      )
    : ne(agentConnections.status, 'revoked');
  const rows = await db
    .select({ connection: agentConnections, username: users.username })
    .from(agentConnections)
    .innerJoin(users, eq(users.id, agentConnections.userId))
    .where(and(eq(agentConnections.projectId, projectId), kept))
    .orderBy(asc(agentConnections.createdAt), asc(agentConnections.id));
  return rows.map((row) => toView(row.connection, row.username));
}

export function connectionViewOf(connectionId: string): Promise<ConnectionView> {
  return viewOf(connectionId);
}

/** What connection events carry, so the log reads on its own after the connection is gone from lists. */
function eventDataOf(view: ConnectionView): Record<string, unknown> {
  return { connectionId: view.id, client: view.client, name: view.name, owner: view.owner };
}

async function projectOfConnection(connectionId: string): Promise<string> {
  const [row] = await db
    .select({ projectId: agentConnections.projectId })
    .from(agentConnections)
    .where(eq(agentConnections.id, connectionId));
  if (!row) throw connectionNotFound();
  return row.projectId;
}

/**
 * Pausing or resuming twice is harmless and records nothing new; a revoked
 * connection stays revoked. A pause from the agent's computer also notes that
 * the computer's own switch is off. Resuming is for the owner on the web; an
 * agent's token only narrows what it may do, so text the agent reads cannot
 * talk it into sharing again.
 */
export async function setConnectionPaused(
  connectionId: string,
  paused: boolean,
  actor: Actor,
  options: { fromComputer?: boolean } = {}
): Promise<ConnectionView> {
  const projectId = await projectOfConnection(connectionId);
  return changeProject(projectId, actor, async ({ tx, record }) => {
    const status: ConnectionStatus = paused ? 'paused' : 'active';
    const [current] = await tx
      .select({ status: agentConnections.status, pausedOnComputer: agentConnections.pausedOnComputer })
      .from(agentConnections)
      .where(eq(agentConnections.id, connectionId))
      .for('update');
    if (!current) throw connectionNotFound();
    if (current.status === 'revoked') throw connectionRevoked();
    const changed = current.status !== status;
    const notesComputer = paused && options.fromComputer === true && !current.pausedOnComputer;
    if (changed || notesComputer) {
      await tx
        .update(agentConnections)
        .set({
          ...(changed ? { status, statusChangedAt: sql`now()` } : {}),
          ...(notesComputer ? { pausedOnComputer: true } : {}),
          updatedAt: sql`now()`,
        })
        .where(eq(agentConnections.id, connectionId));
    }
    const view = await viewOf(connectionId, tx);
    if (changed) await record(paused ? 'connection.paused' : 'connection.resumed', eventDataOf(view));
    return view;
  });
}

/**
 * `loxo resume` on the agent's computer: once the owner has resumed the
 * connection on the web, the computer may turn its own switch back on. The
 * returned view still says paused when the owner has not.
 */
export async function resumeOnComputer(connectionId: string): Promise<ConnectionView> {
  await clearPausedOnComputer(connectionId);
  return viewOf(connectionId);
}

/** The computer's switch is on again: it ran `loxo resume`, or its hooks reported. */
export async function clearPausedOnComputer(connectionId: string): Promise<void> {
  await db
    .update(agentConnections)
    .set({ pausedOnComputer: false, updatedAt: sql`now()` })
    .where(
      and(
        eq(agentConnections.id, connectionId),
        eq(agentConnections.status, 'active'),
        eq(agentConnections.pausedOnComputer, true)
      )
    );
}

/** Revoking twice is harmless and keeps the first revocation's time, author and event. Open works end with it. */
export async function revokeConnection(connectionId: string, actor: Actor): Promise<ConnectionView> {
  const projectId = await projectOfConnection(connectionId);
  return changeProject(projectId, actor, async (change) => {
    const [revoked] = await change.tx
      .update(agentConnections)
      .set({ status: 'revoked', revokedAt: sql`now()`, revokedBy: actor.userId, updatedAt: sql`now()` })
      .where(and(eq(agentConnections.id, connectionId), ne(agentConnections.status, 'revoked')))
      .returning({ id: agentConnections.id });
    const view = await viewOf(connectionId, change.tx);
    if (revoked) {
      await change.record('connection.revoked', { ...eventDataOf(view), reason: 'revoked' });
      await endOpenWorks(change, [connectionId], view.owner, actor.userId, 'connection_revoked');
    }
    return view;
  });
}

/** For the access guard: the connection and the actor's role in its project. */
export async function connectionWithActorRole(
  connectionId: string,
  actorId: string
): Promise<{ connection: AgentConnection; actorRole: RepositoryRole | null } | null> {
  const [row] = await db
    .select({ connection: agentConnections, actorRole: projectMembers.role })
    .from(agentConnections)
    .leftJoin(
      projectMembers,
      and(eq(projectMembers.projectId, agentConnections.projectId), eq(projectMembers.userId, actorId))
    )
    .where(eq(agentConnections.id, connectionId))
    .limit(1);
  return row ?? null;
}
