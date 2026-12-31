import type { NextFunction, Request, Response } from 'express';
import { and, eq } from 'drizzle-orm';
import { db } from '../../db/client';
import type { RepositoryRole } from '../../db/schema';
import { forbidden, unauthorized } from '../../http/errors';
import { atLeast } from '../access/roles';
import { verifyToken } from '../auth/tokens';
import { authenticateAgent, connectionNotFound, connectionWithActorRole, type AgentContext } from './connections.service';
import { projectNotFound } from './ledger';
import { PROJECT_ACTIONS, WORKSPACE_ROUTE_RULES, type ProjectAction, type WorkspaceRouteRule } from './policy';
import { projectMembers, projects, type AgentConnection, type Project, type ProjectWork } from './schema';
import { workNotFound, workWithActorRole } from './works.service';

/** What the guard established about the request. */
export interface WorkspaceAccess {
  /** The signed-in person; null on public and agent routes. */
  actorId: string | null;
  /** The project named in `:id`, with the actor's role in it. */
  project: Project | null;
  role: RepositoryRole | null;
  /** The connection named in `:connectionId`. */
  connection: AgentConnection | null;
  /** The work named in `:workId`. */
  work: ProjectWork | null;
  /** The agent behind a connection token. */
  agent: AgentContext | null;
}

export interface WorkspaceRequest extends Request {
  workspace?: WorkspaceAccess;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: string): boolean {
  return UUID.test(value);
}

/**
 * The policy key of the matched route: method and full path pattern. A
 * request that only an `.all()` handler matched gets `ALL`; HEAD is served by
 * GET handlers.
 */
export function routeKey(req: Request): string {
  const methods: Record<string, boolean> = req.route?.methods ?? {};
  const own = req.method === 'HEAD' && !methods.head ? 'get' : req.method.toLowerCase();
  const method = methods[own] ? own.toUpperCase() : methods._all ? 'ALL' : req.method;
  const pattern = String(req.route?.path ?? '');
  return `${method} ${req.baseUrl}${pattern === '/' && req.baseUrl ? '' : pattern}`;
}

function signedInActor(req: Request): string {
  const header = req.headers.authorization ?? '';
  const claims = header.startsWith('Bearer ') ? verifyToken(header.slice('Bearer '.length).trim()) : null;
  if (!claims) throw unauthorized('Invalid or missing token');
  return claims.sub;
}

const ACTION_WORDS: Readonly<Record<ProjectAction, string>> = {
  view: 'view this project',
  connect_agent: 'connect agents',
  propose: 'propose goals or decisions',
  decide: 'confirm or withdraw goals and decisions',
  manage_members: 'manage members',
  revoke_others: "revoke other people's connections",
  manage_project: "change this project's settings",
  delete_project: 'delete this project',
};

async function projectAccess(actorId: string, projectId: string, action: ProjectAction): Promise<WorkspaceAccess> {
  if (!isUuid(projectId)) throw projectNotFound();
  const [row] = await db
    .select({ project: projects, role: projectMembers.role })
    .from(projects)
    .innerJoin(projectMembers, and(eq(projectMembers.projectId, projects.id), eq(projectMembers.userId, actorId)))
    .where(eq(projects.id, projectId))
    .limit(1);
  // Someone outside the project gets the same answer as for a project that does not exist.
  if (!row) throw projectNotFound();
  if (!atLeast(row.role, PROJECT_ACTIONS[action])) throw forbidden(`A ${row.role} member cannot ${ACTION_WORDS[action]}`);
  return { actorId, project: row.project, role: row.role, connection: null, work: null, agent: null };
}

async function workAccess(actorId: string, workId: string, othersNeed: ProjectAction | undefined): Promise<WorkspaceAccess> {
  const found = isUuid(workId) ? await workWithActorRole(workId, actorId) : null;
  if (!found || !found.actorRole) throw workNotFound();
  const { work, ownerId, actorRole } = found;
  if (ownerId !== actorId && !(othersNeed && atLeast(actorRole, PROJECT_ACTIONS[othersNeed]))) {
    throw forbidden('Only the owner of this work can change it');
  }
  return { actorId, project: null, role: actorRole, connection: null, work, agent: null };
}

async function connectionAccess(
  actorId: string,
  connectionId: string,
  othersNeed: ProjectAction | undefined
): Promise<WorkspaceAccess> {
  const found = isUuid(connectionId) ? await connectionWithActorRole(connectionId, actorId) : null;
  if (!found || !found.actorRole) throw connectionNotFound();
  const { connection, actorRole } = found;
  const isOwner = connection.userId === actorId;
  if (!isOwner && !(othersNeed && atLeast(actorRole, PROJECT_ACTIONS[othersNeed]))) {
    throw forbidden(
      othersNeed ? `A ${actorRole} member cannot ${ACTION_WORDS[othersNeed]}` : 'Only the owner of this connection can do this'
    );
  }
  return { actorId, project: null, role: actorRole, connection, work: null, agent: null };
}

async function resolve(rule: WorkspaceRouteRule, req: Request): Promise<WorkspaceAccess> {
  const none: WorkspaceAccess = { actorId: null, project: null, role: null, connection: null, work: null, agent: null };
  switch (rule.access) {
    case 'public':
      return none;
    case 'agent':
      return { ...none, agent: await authenticateAgent(req.headers.authorization) };
    case 'signed_in':
      return { ...none, actorId: signedInActor(req) };
    case 'project':
      return projectAccess(signedInActor(req), String(req.params.id ?? ''), rule.action);
    case 'connection':
      return connectionAccess(signedInActor(req), String(req.params.connectionId ?? ''), rule.othersNeed);
    case 'work':
      return workAccess(signedInActor(req), String(req.params.workId ?? ''), rule.othersNeed);
  }
}

/** Checks the request against its route's rule; a route without a rule is refused. */
export function workspaceGuard(req: WorkspaceRequest, _res: Response, next: NextFunction): void {
  const key = routeKey(req);
  const rule = Object.hasOwn(WORKSPACE_ROUTE_RULES, key) ? WORKSPACE_ROUTE_RULES[key] : undefined;
  if (!rule) {
    next(forbidden('No access rule covers this route'));
    return;
  }
  resolve(rule, req).then((access) => {
    req.workspace = access;
    next();
  }, next);
}

/** The guard's outcome; a handler behind the guard always has one. */
export function accessOf(req: WorkspaceRequest): WorkspaceAccess {
  if (!req.workspace) throw new Error(`${routeKey(req)} is not behind the workspace guard`);
  return req.workspace;
}
