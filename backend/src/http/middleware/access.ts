import type { NextFunction, Request, Response } from 'express';
import type { Repository, RepositoryRole, Task } from '../../db/schema';
import {
  authorizeRepository,
  authorizeRequest,
  authorizeRun,
  authorizeTask,
} from '../../modules/access/access.service';
import { isOperator } from '../../modules/auth/operator.service';
import { config } from '../../config';
import { actionsForRoute, ROUTE_RULES, type RouteRule } from '../../modules/access/policy';
import { badRequest, forbidden, HttpError, notFound, unauthorized } from '../errors';
import type { AuthedRequest } from './auth';

/** Who is acting, and whose space the request works in. */
export interface Access {
  /** The signed-in person making the request. */
  actorId: string;
  /**
   * The scope owner: the repository owner for repository work, otherwise the
   * person themselves. Services file runs, numbers and storage under this id.
   */
  ownerId: string;
  /** The actor's role on the repository, when the route names one. */
  role: RepositoryRole | null;
  task: Task | null;
  repository: Repository | null;
}

export interface GuardedRequest extends AuthedRequest {
  access?: Access;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: string): boolean {
  return UUID.test(value);
}

/** The access policy key of the matched route: method and full path pattern. */
export function routeKey(req: Request): string {
  const method = req.method === 'HEAD' ? 'GET' : req.method;
  const pattern = String(req.route?.path ?? '');
  return `${method} ${req.baseUrl}${pattern === '/' && req.baseUrl ? '' : pattern}`;
}

/**
 * Checks the request against the route's rule in the access policy and
 * records the outcome on `req.access`. A route without a rule is refused.
 */
export function guard(req: GuardedRequest, _res: Response, next: NextFunction): void {
  const key = routeKey(req);
  const rule = Object.hasOwn(ROUTE_RULES, key) ? ROUTE_RULES[key] : undefined;
  if (!rule) {
    next(forbidden('No access rule covers this route'));
    return;
  }
  if (rule.access === 'public') {
    next();
    return;
  }
  if (!req.auth) {
    next(unauthorized('Invalid or missing token'));
    return;
  }
  resolveAccess(rule, req.auth.userId, req).then((access) => {
    req.access = access;
    next();
  }, next);
}

/** The guard's outcome; a handler behind `guard` always has one. */
export function accessOf(req: GuardedRequest): Access {
  if (!req.access) throw new Error(`${routeKey(req)} is not behind the access guard`);
  return req.access;
}

function idParam(req: Request, missing: string): string {
  const id = String(req.params.id ?? '');
  if (!UUID.test(id)) throw notFound(missing);
  return id;
}

async function resolveAccess(rule: RouteRule, actorId: string, req: Request): Promise<Access> {
  const personal: Access = { actorId, ownerId: actorId, role: null, task: null, repository: null };
  const body: Record<string, unknown> =
    req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};

  switch (rule.access) {
    case 'self':
    case 'listing':
    case 'invite_link':
      return personal;
    case 'repository_create':
      if (config.repositoryCreators() === 'all' || (await isOperator(actorId))) return personal;
      throw forbidden('Only the server operator can create repositories');

    case 'repository': {
      const id = idParam(req, 'Repository not found');
      let granted: Awaited<ReturnType<typeof authorizeRepository>> | undefined;
      for (const action of actionsForRoute(rule, body)) granted = await authorizeRepository(actorId, id, action);
      const { repository, role } = granted!;
      return { actorId, ownerId: repository.userId, role, task: null, repository };
    }

    case 'task': {
      const id = idParam(req, 'Task not found');
      const [action] = actionsForRoute(rule, body);
      const { task, role, repository } = await authorizeTask(actorId, id, action!);
      return { actorId, ownerId: task.userId, role, task, repository };
    }

    case 'task_create': {
      const repositoryId = body.repositoryId;
      // A malformed id is left to the handler's validation.
      if (typeof repositoryId !== 'string' || !UUID.test(repositoryId)) return personal;
      try {
        const { repository, role } = await authorizeRepository(actorId, repositoryId, 'create_task');
        return { actorId, ownerId: repository.userId, role, task: null, repository };
      } catch (error) {
        // Same answer whether the repository is missing or merely not the actor's.
        if (error instanceof HttpError && error.status === 404) {
          throw badRequest('invalid_repository', 'Repository does not exist');
        }
        throw error;
      }
    }

    case 'run': {
      const run = await authorizeRun(actorId, idParam(req, 'Run not found'));
      return { ...personal, ownerId: run.userId };
    }

    case 'request': {
      const id = idParam(req, 'Request not found');
      const choice = typeof body.choice === 'string' ? body.choice.trim() : '';
      if (!choice) throw badRequest('invalid_input', 'An answer needs a choice');
      const { task, role, repository } = await authorizeRequest(actorId, id, choice);
      return { actorId, ownerId: task.userId, role, task, repository };
    }

    case 'public':
    case 'run_token':
      throw forbidden('This route is not served behind the person guard');
  }
}
