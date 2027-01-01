import { and, asc, desc, eq, gte, inArray, isNotNull, isNull, sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import { db, type Executor, type Tx } from '../../db/client';
import { users, type RepositoryRole } from '../../db/schema';
import { badRequest, forbidden, HttpError } from '../../http/errors';
import { actorOfAgent, assertConnectionActive, type AgentContext } from './connections.service';
import { assertVersion, changeProject, StateConflict, type ProjectChange } from './ledger';
import {
  agentConnections,
  agentSessions,
  PLAN_STEP_STATUSES,
  projectMembers,
  projectWorks,
  type AgentClient,
  type ConnectionStatus,
  type PlanStep,
  type ProjectWork,
  workPaths,
} from './schema';
import { workEventData, type WorkOwner } from './work-events';
import { deriveWorkStatus, type SessionSignal, type WorkStatus } from './work-status';

/**
 * Works: what each agent connection is doing on each branch. The agent keeps
 * its summary and plan current through MCP; its owner may also edit them on
 * the web. Every write names the version it read.
 */

const MAX_BRANCH_LENGTH = 255;
const MAX_SUMMARY_LENGTH = 100;
const MAX_WAITING_LENGTH = 100;
const MAX_RESULT_LENGTH = 300;
export const MAX_PLAN_STEPS = 10;
const MAX_STEP_LENGTH = 100;
/** Ended works listed at most, newest first. */
const MAX_ENDED_LISTED = 100;
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;

export interface WorkView {
  id: string;
  projectId: string;
  branch: string;
  owner: WorkOwner;
  agent: { connectionId: string; client: AgentClient; name: string | null; status: ConnectionStatus };
  summary: string | null;
  plan: PlanStep[];
  waitingFor: string | null;
  result: string | null;
  status: WorkStatus;
  /** Name it as baseVersion when changing the work. */
  version: number;
  /** The newest commit a hook read on the branch. */
  lastCommit: string | null;
  /** The newest project event the work's sessions reported having been given. */
  seenSeq: number;
  lastActivityAt: Date;
  createdAt: Date;
  endedAt: Date | null;
}

/** Fields to change; absent ones stay as they are, null clears. */
export interface WorkChanges {
  summary?: string | null;
  /** Replaces the whole plan. */
  plan?: PlanStep[];
  waitingFor?: string | null;
  /** Ends the work; the result says what came of it. */
  end?: { result: string | null };
}

export type WorkListState = 'open' | 'ended' | 'all';

export const workNotFound = () => new HttpError(404, 'work_not_found', 'Work not found');
const workEnded = () =>
  new HttpError(409, 'work_ended', 'This work has ended; later activity on its branch starts a new one');

function oneLine(field: string, max: number) {
  return z
    .string({ invalid_type_error: `${field} must be text` })
    .trim()
    .min(1, `${field} must not be empty`)
    .max(max, `${field} can be at most ${max} characters`)
    .refine((value) => !CONTROL_CHARACTERS.test(value), `${field} must be one line of text`);
}

const planSchema = z
  .array(
    z
      .object({
        text: oneLine('A plan step', MAX_STEP_LENGTH),
        status: z.enum(PLAN_STEP_STATUSES, {
          errorMap: () => ({ message: `A plan step's status is one of: ${PLAN_STEP_STATUSES.join(', ')}` }),
        }),
      })
      .strict(),
    { invalid_type_error: 'plan must be a list of steps' }
  )
  .max(MAX_PLAN_STEPS, `A plan has at most ${MAX_PLAN_STEPS} steps`)
  .refine((steps) => steps.filter((step) => step.status === 'in_progress').length <= 1, {
    message: 'At most one plan step can be in progress',
  });

const changesSchema = z.object({
  summary: oneLine('summary', MAX_SUMMARY_LENGTH).nullable().optional(),
  plan: planSchema.optional(),
  waitingFor: oneLine('waitingFor', MAX_WAITING_LENGTH).nullable().optional(),
  end: z
    .object(
      { result: oneLine('result', MAX_RESULT_LENGTH).nullable().optional() },
      { invalid_type_error: 'end must be an object such as {"result": "..."}' }
    )
    .strict()
    .optional(),
});

function firstIssue(error: z.ZodError): string {
  const issue = error.issues[0];
  if (!issue) return 'Invalid input';
  const [field, index] = issue.path;
  return field === 'plan' && typeof index === 'number' ? `${issue.message} (step ${index + 1})` : issue.message;
}

/** Validates the changes in a request body; at least one is required. */
export function parseWorkChanges(body: Record<string, unknown>): WorkChanges {
  const parsed = changesSchema.safeParse({
    summary: body.summary,
    plan: body.plan,
    waitingFor: body.waitingFor,
    end: body.end,
  });
  if (!parsed.success) throw badRequest('invalid_input', firstIssue(parsed.error));
  const { summary, plan, waitingFor, end } = parsed.data;
  const changes: WorkChanges = {};
  if (summary !== undefined) changes.summary = summary;
  if (plan !== undefined) changes.plan = plan;
  if (waitingFor !== undefined) changes.waitingFor = waitingFor;
  if (end !== undefined) changes.end = { result: end.result ?? null };
  if (Object.keys(changes).length === 0) {
    throw badRequest('invalid_input', 'Say what to change: summary, plan, waitingFor or end');
  }
  return changes;
}

export function parseBranch(value: unknown): string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > MAX_BRANCH_LENGTH ||
    value.trim() !== value ||
    CONTROL_CHARACTERS.test(value)
  ) {
    throw badRequest('invalid_input', 'branch must be your git branch, as `git branch --show-current` prints it');
  }
  return value;
}

/** For an agent's write: the work's version, or 0 when the branch has no open work yet. */
export function parseWorkBaseVersion(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw badRequest(
      'invalid_input',
      'baseVersion must be the version of the work you read, or 0 when your branch has no open work yet'
    );
  }
  return value;
}

export function parseWorkListState(value: unknown): WorkListState {
  if (value === undefined) return 'open';
  if (value === 'open' || value === 'ended' || value === 'all') return value;
  throw badRequest('invalid_input', 'state must be open, ended or all');
}

const viewColumns = {
  work: projectWorks,
  client: agentConnections.client,
  agentName: agentConnections.name,
  connectionStatus: agentConnections.status,
  ownerId: agentConnections.userId,
  ownerName: users.username,
};

type ViewRow = {
  work: ProjectWork;
  client: AgentClient;
  agentName: string | null;
  connectionStatus: ConnectionStatus;
  ownerId: string;
  ownerName: string;
};

function toView(row: ViewRow, sessions: SessionSignal[], now: Date): WorkView {
  const { work } = row;
  return {
    id: work.id,
    projectId: work.projectId,
    branch: work.branch,
    owner: { userId: row.ownerId, username: row.ownerName },
    agent: { connectionId: work.connectionId, client: row.client, name: row.agentName, status: row.connectionStatus },
    summary: work.summary,
    plan: work.plan,
    waitingFor: work.waitingFor,
    result: work.result,
    status: deriveWorkStatus({ ...work, sessions }, now),
    version: work.version,
    lastCommit: work.lastCommit,
    seenSeq: work.seenSeq,
    lastActivityAt: work.lastActivityAt,
    createdAt: work.createdAt,
    endedAt: work.endedAt,
  };
}

async function viewsWhere(ex: Executor, where: SQL | undefined, limit?: number): Promise<WorkView[]> {
  const query = ex
    .select(viewColumns)
    .from(projectWorks)
    .innerJoin(agentConnections, eq(agentConnections.id, projectWorks.connectionId))
    .innerJoin(users, eq(users.id, agentConnections.userId))
    .where(where)
    .orderBy(desc(projectWorks.lastActivityAt), asc(projectWorks.id));
  const rows = limit ? await query.limit(limit) : await query;
  if (rows.length === 0) return [];

  const sessions = await ex
    .select({
      workId: agentSessions.workId,
      turnState: agentSessions.turnState,
      lastEventAt: agentSessions.lastEventAt,
      endedAt: agentSessions.endedAt,
    })
    .from(agentSessions)
    .where(inArray(agentSessions.workId, rows.map((row) => row.work.id)));
  const byWork = new Map<string, SessionSignal[]>();
  for (const { workId, ...signal } of sessions) {
    if (!workId) continue;
    byWork.set(workId, [...(byWork.get(workId) ?? []), signal]);
  }
  const now = new Date();
  return rows.map((row) => toView(row, byWork.get(row.work.id) ?? [], now));
}

export async function workView(workId: string, ex: Executor = db): Promise<WorkView> {
  const [view] = await viewsWhere(ex, eq(projectWorks.id, workId));
  if (!view) throw workNotFound();
  return view;
}

/** Open works first, by latest activity; ended ones only up to a limit. */
export async function listWorks(projectId: string, state: WorkListState): Promise<WorkView[]> {
  const inProject = eq(projectWorks.projectId, projectId);
  const open = state === 'ended' ? [] : await viewsWhere(db, and(inProject, isNull(projectWorks.endedAt)));
  const ended =
    state === 'open'
      ? []
      : await viewsWhere(db, and(inProject, isNotNull(projectWorks.endedAt)), MAX_ENDED_LISTED);
  return [...open, ...ended];
}

/** The project's works that ended at or after `since`. */
export function worksEndedSince(projectId: string, since: Date): Promise<WorkView[]> {
  return viewsWhere(db, and(eq(projectWorks.projectId, projectId), gte(projectWorks.endedAt, since)), MAX_ENDED_LISTED);
}

export function openWorksOfConnection(connectionId: string): Promise<WorkView[]> {
  return viewsWhere(db, and(eq(projectWorks.connectionId, connectionId), isNull(projectWorks.endedAt)));
}

/** For the access guard: the work, whose it is, and the actor's role in its project. */
export async function workWithActorRole(
  workId: string,
  actorId: string
): Promise<{ work: ProjectWork; ownerId: string; actorRole: RepositoryRole | null } | null> {
  const [row] = await db
    .select({ work: projectWorks, ownerId: agentConnections.userId, actorRole: projectMembers.role })
    .from(projectWorks)
    .innerJoin(agentConnections, eq(agentConnections.id, projectWorks.connectionId))
    .leftJoin(
      projectMembers,
      and(eq(projectMembers.projectId, projectWorks.projectId), eq(projectMembers.userId, actorId))
    )
    .where(eq(projectWorks.id, workId))
    .limit(1);
  return row ?? null;
}

/** The open work of a connection on a branch, locked when `lock` is set. */
export async function openWorkOn(ex: Executor, connectionId: string, branch: string, lock = false): Promise<ProjectWork | null> {
  const query = ex
    .select()
    .from(projectWorks)
    .where(
      and(eq(projectWorks.connectionId, connectionId), eq(projectWorks.branch, branch), isNull(projectWorks.endedAt))
    );
  const [row] = lock ? await query.for('update') : await query;
  return row ?? null;
}

function ownerOf(ctx: AgentContext): WorkOwner {
  return { userId: ctx.owner.userId, username: ctx.owner.username };
}

function progressOf(plan: PlanStep[]): { steps: number; done: number; now: string | null } {
  return {
    steps: plan.length,
    done: plan.filter((step) => step.status === 'done').length,
    now: plan.find((step) => step.status === 'in_progress')?.text ?? null,
  };
}

/** Opens a work for the agent on `branch`. The caller holds the project lock and found none open. */
async function openWork(
  change: ProjectChange,
  ctx: AgentContext,
  branch: string,
  fields: Omit<WorkChanges, 'end'> & { hasSessions: boolean },
  sessionId: string | null
): Promise<ProjectWork> {
  // The agent's next work on a branch reads the log from where its last one
  // stopped, so what happened in between still reaches it.
  const [previous] = await change.tx
    .select({ seenSeq: projectWorks.seenSeq })
    .from(projectWorks)
    .where(and(eq(projectWorks.connectionId, ctx.connection.id), eq(projectWorks.branch, branch)))
    .orderBy(desc(projectWorks.seenSeq))
    .limit(1);
  const [work] = await change.tx
    .insert(projectWorks)
    .values({
      projectId: ctx.project.id,
      connectionId: ctx.connection.id,
      branch,
      summary: fields.summary ?? null,
      plan: fields.plan ?? [],
      waitingFor: fields.waitingFor ?? null,
      hasSessions: fields.hasSessions,
      seenSeq: previous?.seenSeq ?? change.project.lastSeq,
    })
    .returning();
  await change.record(
    'work.started',
    {
      ...workEventData(work!, ownerOf(ctx)),
      connectionId: ctx.connection.id,
      client: ctx.connection.client,
      summary: work!.summary,
      plan: progressOf(work!.plan),
      version: work!.version,
    },
    { sessionId }
  );
  return work!;
}

function samePlan(a: PlanStep[], b: PlanStep[]): boolean {
  return a.length === b.length && a.every((step, i) => step.text === b[i]!.text && step.status === b[i]!.status);
}

/**
 * Writes the changes that differ from the work, bumping its version once, and
 * records them. Nothing differing means no new version and no event; an
 * agent's call still counts as activity.
 */
async function applyChanges(
  change: ProjectChange,
  work: ProjectWork,
  owner: WorkOwner,
  changes: WorkChanges,
  by: { userId: string; agent: boolean }
): Promise<void> {
  const { tx, record } = change;
  const changed: string[] = [];
  const set: Partial<typeof projectWorks.$inferInsert> = {};
  if (changes.summary !== undefined && changes.summary !== work.summary) {
    set.summary = changes.summary;
    changed.push('summary');
  }
  if (changes.plan !== undefined && !samePlan(changes.plan, work.plan)) {
    set.plan = changes.plan;
    changed.push('plan');
  }
  if (changes.waitingFor !== undefined && changes.waitingFor !== work.waitingFor) {
    set.waitingFor = changes.waitingFor;
    changed.push('waitingFor');
  }
  const activity = by.agent ? { lastActivityAt: sql`now()` } : {};
  if (changed.length === 0 && !changes.end) {
    if (by.agent) await tx.update(projectWorks).set(activity).where(eq(projectWorks.id, work.id));
    return;
  }

  const ending = changes.end ? { endedAt: sql`now()`, endedBy: by.userId, result: changes.end.result } : {};
  const [updated] = await tx
    .update(projectWorks)
    .set({ ...set, ...ending, ...activity, version: sql`${projectWorks.version} + 1`, updatedAt: sql`now()` })
    .where(eq(projectWorks.id, work.id))
    .returning();
  if (changed.length > 0) {
    await record('work.updated', {
      ...workEventData(work, owner),
      changed,
      summary: updated!.summary,
      waitingFor: updated!.waitingFor,
      plan: progressOf(updated!.plan),
      version: updated!.version,
    });
  }
  if (changes.end) {
    await record('work.ended', {
      ...workEventData(work, owner),
      result: updated!.result,
      version: updated!.version,
      reason: 'ended',
    });
  }
}

/**
 * An agent's write to its own work on `branch`. With baseVersion 0 and no open
 * work there, the write opens one; otherwise it must name the open work's
 * current version.
 */
export async function updateOwnWork(
  ctx: AgentContext,
  input: { branch: string; baseVersion: number; changes: WorkChanges },
  requestId?: string
): Promise<WorkView> {
  const { branch, baseVersion, changes } = input;
  return changeProject(
    ctx.project.id,
    actorOfAgent(ctx),
    async (change) => {
      await assertConnectionActive(change.tx, ctx.connection.id);
      const current = await openWorkOn(change.tx, ctx.connection.id, branch, true);
      if (!current) {
        if (baseVersion !== 0) {
          throw new StateConflict(
            'version_conflict',
            `There is no open work on ${branch} any more; send baseVersion 0 to start a new one`,
            { currentVersion: 0 }
          );
        }
        if (changes.end) throw badRequest('invalid_input', `There is no open work on ${branch} to end`);
        const opened = await openWork(change, ctx, branch, { ...changes, hasSessions: false }, null);
        return workView(opened.id, change.tx);
      }
      if (baseVersion === 0) {
        throw new StateConflict(
          'version_conflict',
          `${branch} already has an open work at version ${current.version}; read it with loxo_get_work and name that version`,
          { currentVersion: current.version }
        );
      }
      assertVersion(current.version, baseVersion, 'work');
      await applyChanges(change, current, ownerOf(ctx), changes, { userId: ctx.owner.userId, agent: true });
      return workView(current.id, change.tx);
    },
    requestId ? { id: requestId, operation: 'work.update', input } : undefined
  );
}

/** The owner's own edit on the web; an ended work cannot change. */
export async function updateWorkAsOwner(
  work: ProjectWork,
  actorId: string,
  input: { baseVersion: number; changes: WorkChanges },
  requestId?: string
): Promise<WorkView> {
  return changeProject(
    work.projectId,
    { userId: actorId },
    async (change) => {
      const [current] = await change.tx.select().from(projectWorks).where(eq(projectWorks.id, work.id)).for('update');
      if (!current) throw workNotFound();
      const owner = await ownerOfWork(change.tx, current);
      if (owner.userId !== actorId) throw forbidden('Only the owner of this work can change it');
      if (current.endedAt) throw workEnded();
      assertVersion(current.version, input.baseVersion, 'work');
      await applyChanges(change, current, owner, input.changes, { userId: actorId, agent: false });
      return workView(current.id, change.tx);
    },
    requestId ? { id: requestId, operation: 'work.update', input: { workId: work.id, ...input } } : undefined
  );
}

/**
 * Puts a session on the open work of the branch it reported, opening one when
 * the branch has none. A session whose work ended stays on it for the rest of
 * that turn, since the tool calls and the stop that follow an end belong to
 * it; new work starts with the next prompt, a fresh session or another
 * branch. The caller holds the project lock.
 */
export async function attachSession(
  change: ProjectChange,
  ctx: AgentContext,
  session: { id: string; workId: string | null },
  branch: string,
  startsTurn: boolean
): Promise<ProjectWork> {
  const current = await openWorkOn(change.tx, ctx.connection.id, branch, true);
  if (current) {
    const [touched] = await change.tx
      .update(projectWorks)
      .set({ hasSessions: true, lastActivityAt: sql`now()` })
      .where(eq(projectWorks.id, current.id))
      .returning();
    return touched!;
  }
  if (!startsTurn && session.workId) {
    // Not open, so on this branch it can only have ended.
    const [previous] = await change.tx.select().from(projectWorks).where(eq(projectWorks.id, session.workId));
    if (previous && previous.branch === branch) return previous;
  }
  return openWork(change, ctx, branch, { hasSessions: true }, session.id);
}

/**
 * The agent's open work on `branch` for something it did outside a session's
 * hooks, such as opening or publishing shared files; opens one when the branch
 * has none. Counts as the agent's activity. The caller holds the project lock.
 */
export async function workForAgentAction(change: ProjectChange, ctx: AgentContext, branch: string): Promise<ProjectWork> {
  const current = await openWorkOn(change.tx, ctx.connection.id, branch, true);
  if (!current) return openWork(change, ctx, branch, { hasSessions: false }, null);
  const [touched] = await change.tx
    .update(projectWorks)
    .set({ lastActivityAt: sql`now()` })
    .where(eq(projectWorks.id, current.id))
    .returning();
  return touched!;
}

/** The owner of a work, for its events. */
export async function ownerOfWork(tx: Tx, work: ProjectWork): Promise<WorkOwner> {
  const [row] = await tx
    .select({ userId: agentConnections.userId, username: users.username })
    .from(agentConnections)
    .innerJoin(users, eq(users.id, agentConnections.userId))
    .where(eq(agentConnections.id, work.connectionId));
  if (!row) throw workNotFound();
  return row;
}

/** Changed files kept per work; later new paths are dropped, edits to known ones still count. */
export const MAX_WORK_PATHS = 500;
const COMMIT_ID = /^[0-9a-f]{7,64}$/i;

/** The latest commit a hook read on the work's branch; anything not shaped like a commit id is ignored. */
export async function noteWorkCommit(change: ProjectChange, workId: string, commit: string | null | undefined): Promise<void> {
  if (!commit || !COMMIT_ID.test(commit)) return;
  await change.tx.update(projectWorks).set({ lastCommit: commit.toLowerCase() }).where(eq(projectWorks.id, workId));
}

/** Moves the work's seen position forward to what a session reports having been given; never back, never past the log. */
export async function noteWorkSeen(change: ProjectChange, workId: string, seq: number): Promise<void> {
  const bounded = Math.min(seq, change.project.lastSeq);
  await change.tx
    .update(projectWorks)
    .set({ seenSeq: sql`greatest(${projectWorks.seenSeq}, ${bounded})` })
    .where(and(eq(projectWorks.id, workId), sql`${projectWorks.seenSeq} < ${bounded}`));
}

/** Counts edits to repository-relative paths in the work, up to MAX_WORK_PATHS distinct files. */
export async function noteWorkPaths(change: ProjectChange, workId: string, paths: readonly string[]): Promise<void> {
  const unique = new Map<string, string>();
  for (const path of paths) if (!unique.has(path.toLowerCase())) unique.set(path.toLowerCase(), path);
  if (unique.size === 0) return;
  const { tx } = change;
  const keys = [...unique.keys()];
  const known = await tx
    .select({ pathKey: workPaths.pathKey })
    .from(workPaths)
    .where(and(eq(workPaths.workId, workId), inArray(workPaths.pathKey, keys)));
  const knownKeys = new Set(known.map((row) => row.pathKey));
  if (knownKeys.size > 0) {
    await tx
      .update(workPaths)
      .set({ edits: sql`${workPaths.edits} + 1`, lastAt: sql`now()` })
      .where(and(eq(workPaths.workId, workId), inArray(workPaths.pathKey, [...knownKeys])));
  }
  const fresh = keys.filter((key) => !knownKeys.has(key));
  if (fresh.length === 0) return;
  const [counted] = await tx.select({ n: sql<number>`count(*)::int` }).from(workPaths).where(eq(workPaths.workId, workId));
  const room = Math.max(0, MAX_WORK_PATHS - Number(counted?.n ?? 0));
  const added = fresh.slice(0, room).map((pathKey) => ({ workId, pathKey, path: unique.get(pathKey)! }));
  if (added.length > 0) await tx.insert(workPaths).values(added).onConflictDoNothing();
}

/** The work's changed files, most recently changed first. */
export async function workPathsOf(workId: string, ex: Executor = db): Promise<string[]> {
  const rows = await ex
    .select({ path: workPaths.path })
    .from(workPaths)
    .where(eq(workPaths.workId, workId))
    .orderBy(desc(workPaths.lastAt), asc(workPaths.pathKey));
  return rows.map((row) => row.path);
}

export interface ChangedPaths {
  total: number;
  /** Most recently changed first. */
  recent: string[];
}

/** For each work, how many files it changed and the most recent of them. */
export async function changedPathsOf(workIds: readonly string[], recentLimit = 20): Promise<Map<string, ChangedPaths>> {
  const byWork = new Map<string, ChangedPaths>();
  if (workIds.length === 0) return byWork;
  const { rows } = await db.execute<{ work_id: string; path: string; total: string }>(sql`
    select work_id, path, total from (
      select ${workPaths.workId} as work_id, ${workPaths.path} as path,
        count(*) over (partition by ${workPaths.workId}) as total,
        row_number() over (partition by ${workPaths.workId} order by ${workPaths.lastAt} desc, ${workPaths.pathKey}) as rank
      from ${workPaths}
      where ${inArray(workPaths.workId, [...workIds])}
    ) ranked
    where rank <= ${recentLimit}
    order by work_id, rank`);
  for (const row of rows) {
    const entry = byWork.get(row.work_id) ?? { total: Number(row.total), recent: [] };
    entry.recent.push(row.path);
    byWork.set(row.work_id, entry);
  }
  return byWork;
}

/** An open work and every file it changed, for checking whom a decision reaches. */
export interface WorkChangeSet {
  workId: string;
  branch: string;
  owner: WorkOwner;
  agent: { connectionId: string; client: AgentClient; name: string | null };
  /** Most recently changed first. */
  paths: Array<{ path: string; lastAt: Date }>;
}

export async function openWorkChanges(projectId: string): Promise<WorkChangeSet[]> {
  const rows = await db
    .select({
      workId: projectWorks.id,
      branch: projectWorks.branch,
      connectionId: agentConnections.id,
      client: agentConnections.client,
      agentName: agentConnections.name,
      ownerId: users.id,
      ownerName: users.username,
      path: workPaths.path,
      lastAt: workPaths.lastAt,
    })
    .from(workPaths)
    .innerJoin(projectWorks, eq(projectWorks.id, workPaths.workId))
    .innerJoin(agentConnections, eq(agentConnections.id, projectWorks.connectionId))
    .innerJoin(users, eq(users.id, agentConnections.userId))
    .where(and(eq(projectWorks.projectId, projectId), isNull(projectWorks.endedAt)))
    .orderBy(desc(workPaths.lastAt), asc(workPaths.pathKey));
  const byWork = new Map<string, WorkChangeSet>();
  for (const row of rows) {
    let set = byWork.get(row.workId);
    if (!set) {
      set = {
        workId: row.workId,
        branch: row.branch,
        owner: { userId: row.ownerId, username: row.ownerName },
        agent: { connectionId: row.connectionId, client: row.client, name: row.agentName },
        paths: [],
      };
      byWork.set(row.workId, set);
    }
    set.paths.push({ path: row.path, lastAt: row.lastAt });
  }
  return [...byWork.values()];
}
