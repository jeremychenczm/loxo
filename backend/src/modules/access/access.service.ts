import { and, eq, inArray, isNull, or, type SQL } from 'drizzle-orm';
import { db, type Executor } from '../../db/client';
import {
  agents,
  humanRequests,
  repositories,
  repositoryMembers,
  runs,
  tasks,
  type HumanRequest,
  type Repository,
  type RepositoryRole,
  type Run,
  type Task,
  type WorkshopPhase,
} from '../../db/schema';
import { badRequest, forbidden, HttpError, notFound } from '../../http/errors';
import { toolsForRun, type ControlPlaneTool } from '../control-plane/names';
import {
  CONTROL_PLANE_TOOL_RULES,
  FRAME_RULES,
  REPOSITORY_ACTIONS,
  requirementForChoice,
  type RepositoryAction,
  type Requirement,
} from './policy';
import { atLeast } from './roles';

/**
 * Access checks. A person who is not a member gets "not found", exactly as if
 * the repository or task did not exist; a member whose role falls short gets
 * "forbidden".
 */

interface Standing {
  role: RepositoryRole;
  repository: Repository | null;
  isCreator: boolean;
  agentOwnerId?: string | null;
}

function meets(requirement: Requirement, standing: Standing, actorId: string): boolean {
  const { role, repository, isCreator } = standing;
  if ('role' in requirement) return atLeast(role, requirement.role);
  if ('roleOrCreator' in requirement) {
    return atLeast(role, requirement.roleOrCreator) || (isCreator && atLeast(role, 'write'));
  }
  if ('mergeThreshold' in requirement) {
    return role === 'owner' || (repository !== null && atLeast(role, repository.mergeMinRole));
  }
  return standing.agentOwnerId !== undefined && standing.agentOwnerId === actorId;
}

let membershipVersion = 0;

/**
 * Bumped after anything that can take a person out of a repository: removing
 * a member, deleting the repository. Cached view checks on this instance
 * start over; other instances notice when their cache entries expire.
 */
export function noteMembershipChanged(): void {
  membershipVersion += 1;
}

export function currentMembershipVersion(): number {
  return membershipVersion;
}

export async function memberRole(actorId: string, repositoryId: string, ex: Executor = db): Promise<RepositoryRole | null> {
  const [row] = await ex
    .select({ role: repositoryMembers.role })
    .from(repositoryMembers)
    .where(and(eq(repositoryMembers.repositoryId, repositoryId), eq(repositoryMembers.userId, actorId)))
    .limit(1);
  return row?.role ?? null;
}

/** A task with no repository belongs to its scope owner alone, who holds every right on it. */
async function standingOnTask(actorId: string, task: Task, ex: Executor): Promise<Standing | null> {
  const isCreator = task.createdBy === actorId;
  if (!task.repositoryId) return task.userId === actorId ? { role: 'owner', repository: null, isCreator } : null;
  const [row] = await ex
    .select({ repository: repositories, role: repositoryMembers.role })
    .from(repositories)
    .innerJoin(
      repositoryMembers,
      and(eq(repositoryMembers.repositoryId, repositories.id), eq(repositoryMembers.userId, actorId))
    )
    .where(eq(repositories.id, task.repositoryId))
    .limit(1);
  return row ? { role: row.role, repository: row.repository, isCreator } : null;
}

function refuse(action: string, role: RepositoryRole): never {
  throw forbidden(`A ${role} member cannot ${action.replace(/_/g, ' ')} here`);
}

export async function authorizeRepository(
  actorId: string,
  repositoryId: string,
  action: RepositoryAction,
  ex: Executor = db
): Promise<{ repository: Repository; role: RepositoryRole }> {
  const [row] = await ex
    .select({ repository: repositories, role: repositoryMembers.role })
    .from(repositories)
    .innerJoin(
      repositoryMembers,
      and(eq(repositoryMembers.repositoryId, repositories.id), eq(repositoryMembers.userId, actorId))
    )
    .where(eq(repositories.id, repositoryId))
    .limit(1);
  if (!row) throw notFound('Repository not found');
  const standing: Standing = { role: row.role, repository: row.repository, isCreator: false };
  if (!meets(REPOSITORY_ACTIONS[action], standing, actorId)) refuse(action, row.role);
  return row;
}

export interface TaskAccess {
  task: Task;
  role: RepositoryRole;
  repository: Repository | null;
}

export async function authorizeTask(
  actorId: string,
  taskId: string,
  action: RepositoryAction,
  ex: Executor = db
): Promise<TaskAccess> {
  const [task] = await ex.select().from(tasks).where(eq(tasks.id, taskId)).limit(1);
  const standing = task ? await standingOnTask(actorId, task, ex) : null;
  if (!task || !standing) throw notFound('Task not found');
  if (!meets(REPOSITORY_ACTIONS[action], standing, actorId)) refuse(action, standing.role);
  return { task, role: standing.role, repository: standing.repository };
}

/**
 * Answering a request: the choice must be one the request offers, and the
 * person must meet what the kind and choice table asks for it.
 */
export async function authorizeRequest(
  actorId: string,
  requestId: string,
  choice: string,
  ex: Executor = db
): Promise<TaskAccess & { request: HumanRequest }> {
  const [row] = await ex
    .select({ request: humanRequests, task: tasks })
    .from(humanRequests)
    .innerJoin(tasks, eq(tasks.id, humanRequests.taskId))
    .where(eq(humanRequests.id, requestId))
    .limit(1);
  const standing = row ? await standingOnTask(actorId, row.task, ex) : null;
  if (!row || !standing) throw notFound('Request not found');
  const { request, task } = row;
  if (request.choices.length > 0 && !request.choices.includes(choice)) {
    throw badRequest('invalid_choice', `Choose one of: ${request.choices.join(', ')}`);
  }
  const requirement = requirementForChoice(request.kind, choice);
  if (!requirement) refuse(`answer ${request.kind} requests`, standing.role);
  if ('agentOwner' in requirement) standing.agentOwnerId = await agentOwnerOf(request.runId, ex);
  if (!meets(requirement, standing, actorId)) refuse(`answer ${choice} on this request`, standing.role);
  return { request, task, role: standing.role, repository: standing.repository };
}

/** A run is visible to anyone who can view its task, and always to the owner of its agent. */
export async function authorizeRun(actorId: string, runId: string, ex: Executor = db): Promise<Run> {
  const [row] = await ex
    .select({ run: runs, agentOwnerId: agents.userId })
    .from(runs)
    .leftJoin(agents, eq(agents.id, runs.agentId))
    .where(eq(runs.id, runId))
    .limit(1);
  if (!row) throw notFound('Run not found');
  if (row.agentOwnerId === actorId) return row.run;
  if (!row.run.taskId) {
    if (row.run.userId === actorId) return row.run;
    throw notFound('Run not found');
  }
  try {
    await authorizeTask(actorId, row.run.taskId, 'view', ex);
  } catch (error) {
    if (error instanceof HttpError && error.status === 404) throw notFound('Run not found');
    throw error;
  }
  return row.run;
}

/** Repositories the person belongs to, in any role. */
export function memberRepositoryIds(actorId: string, ex: Executor = db) {
  return ex
    .select({ id: repositoryMembers.repositoryId })
    .from(repositoryMembers)
    .where(eq(repositoryMembers.userId, actorId));
}

/** Tasks the person may view: those on repositories they belong to, and their own tasks outside any repository. */
export function viewableTask(actorId: string, ex: Executor = db): SQL {
  return or(
    inArray(tasks.repositoryId, memberRepositoryIds(actorId, ex)),
    and(isNull(tasks.repositoryId), eq(tasks.userId, actorId))
  )!;
}

async function agentOwnerOf(runId: string | null, ex: Executor): Promise<string | null> {
  if (!runId) return null;
  const [row] = await ex
    .select({ userId: agents.userId })
    .from(runs)
    .innerJoin(agents, eq(agents.id, runs.agentId))
    .where(eq(runs.id, runId))
    .limit(1);
  return row?.userId ?? null;
}

/** A control plane tool is allowed only when the run's phase offers it. */
export function authorizeTool(
  run: Pick<Run, 'trigger' | 'dispatchId'>,
  phase: WorkshopPhase | null,
  tool: ControlPlaneTool
): void {
  if (!Object.hasOwn(CONTROL_PLANE_TOOL_RULES, tool)) throw forbidden(`Unknown tool: ${tool}`);
  if (!toolsForRun(run, phase).includes(tool)) throw forbidden(`${tool} is not available in this phase`);
}

export async function authorizeFrame(
  actorId: string,
  frame: { type: string; taskId?: string },
  ex: Executor = db
): Promise<void> {
  const rule = Object.hasOwn(FRAME_RULES, frame.type) ? FRAME_RULES[frame.type] : undefined;
  if (!rule) throw new HttpError(403, 'unknown_frame', `Unknown frame: ${frame.type}`);
  if (rule === 'any') return;
  if (!frame.taskId) throw badRequest('invalid_frame', 'taskId is required');
  await authorizeTask(actorId, frame.taskId, rule.task, ex);
}
