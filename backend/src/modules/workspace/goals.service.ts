import { and, count, desc, eq, sql, type SQL } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { db, type Executor, type Tx } from '../../db/client';
import { users } from '../../db/schema';
import { badRequest, HttpError } from '../../http/errors';
import { actorOfAgent, assertConnectionActive, type AgentContext } from './connections.service';
import { changeProject, StateConflict, type ProjectChange } from './ledger';
import { lockRoleFor } from './members.service';
import { agentConnections, projectGoals, type AgentClient, type GoalStatus, type ProjectGoal } from './schema';
import { openWorkOn } from './works.service';

/**
 * The project's shared goal. A member with write, or their agent, drafts a new
 * version; a maintainer confirms it on the web, which supersedes the goal that
 * was active, or withdraws it. Agents have no way to confirm.
 */

const MAX_GOAL_LENGTH = 300;
/** Line breaks are fine in a goal; other control characters are not. */
const UNPRINTABLE = /[\u0000-\u0009\u000b-\u001f\u007f]/;

export interface GoalView {
  id: string;
  number: number;
  text: string;
  status: GoalStatus;
  /** The goal that was active when this one was drafted. */
  basedOn: number | null;
  proposedBy: { userId: string; username: string } | null;
  /** Set when an agent drafted it for its owner. */
  proposedByAgent: { connectionId: string; client: AgentClient; name: string | null } | null;
  decidedBy: { userId: string; username: string } | null;
  decidedAt: Date | null;
  createdAt: Date;
}

export const goalNotFound = () => new HttpError(404, 'goal_not_found', 'Goal not found');

export function parseGoalText(value: unknown): string {
  if (typeof value !== 'string') throw badRequest('invalid_input', 'text must be the goal, as text');
  const text = value.trim();
  if (!text) throw badRequest('invalid_input', 'The goal must not be empty');
  if (text.length > MAX_GOAL_LENGTH) throw badRequest('invalid_input', `A goal can be at most ${MAX_GOAL_LENGTH} characters`);
  if (UNPRINTABLE.test(text)) throw badRequest('invalid_input', 'The goal must be plain text');
  return text;
}

/** The number of the goal the confirmer saw as active; 0 when none was. */
export function parseActiveGoal(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw badRequest('invalid_input', 'activeGoal must be the number of the goal you saw as active, or 0 when none was');
  }
  return value;
}

const proposer = alias(users, 'proposer');
const decider = alias(users, 'decider');

async function goalsWhere(ex: Executor, where: SQL | undefined): Promise<GoalView[]> {
  const rows = await ex
    .select({
      goal: projectGoals,
      proposerName: proposer.username,
      deciderName: decider.username,
      client: agentConnections.client,
      agentName: agentConnections.name,
    })
    .from(projectGoals)
    .leftJoin(proposer, eq(proposer.id, projectGoals.proposedBy))
    .leftJoin(decider, eq(decider.id, projectGoals.decidedBy))
    .leftJoin(agentConnections, eq(agentConnections.id, projectGoals.proposedByConnection))
    .where(where)
    .orderBy(desc(projectGoals.number));
  return rows.map(({ goal, proposerName, deciderName, client, agentName }) => ({
    id: goal.id,
    number: goal.number,
    text: goal.text,
    status: goal.status,
    basedOn: goal.basedOn,
    proposedBy: goal.proposedBy && proposerName ? { userId: goal.proposedBy, username: proposerName } : null,
    proposedByAgent:
      goal.proposedByConnection && client
        ? { connectionId: goal.proposedByConnection, client, name: agentName }
        : null,
    decidedBy: goal.decidedBy && deciderName ? { userId: goal.decidedBy, username: deciderName } : null,
    decidedAt: goal.decidedAt,
    createdAt: goal.createdAt,
  }));
}

async function goalView(goalId: string, ex: Executor = db): Promise<GoalView> {
  const [view] = await goalsWhere(ex, eq(projectGoals.id, goalId));
  if (!view) throw goalNotFound();
  return view;
}

/** Every version, newest first. */
export function listGoals(projectId: string): Promise<GoalView[]> {
  return goalsWhere(db, eq(projectGoals.projectId, projectId));
}

/** The active goal and how many drafts wait for a decision. */
export async function goalSummary(projectId: string): Promise<{ active: GoalView | null; drafts: number }> {
  const [active] = await goalsWhere(db, and(eq(projectGoals.projectId, projectId), eq(projectGoals.status, 'active')));
  const [drafts] = await db
    .select({ n: count() })
    .from(projectGoals)
    .where(and(eq(projectGoals.projectId, projectId), eq(projectGoals.status, 'draft')));
  return { active: active ?? null, drafts: drafts?.n ?? 0 };
}

async function draftGoal(
  { tx, project, record }: ProjectChange,
  fields: { text: string; proposedBy: string; connectionId: string | null; workId: string | null }
): Promise<string> {
  const [next] = await tx
    .select({ number: sql<number>`coalesce(max(${projectGoals.number}), 0) + 1` })
    .from(projectGoals)
    .where(eq(projectGoals.projectId, project.id));
  const [active] = await tx
    .select({ number: projectGoals.number })
    .from(projectGoals)
    .where(and(eq(projectGoals.projectId, project.id), eq(projectGoals.status, 'active')));
  const [goal] = await tx
    .insert(projectGoals)
    .values({
      projectId: project.id,
      number: Number(next!.number),
      text: fields.text,
      basedOn: active?.number ?? null,
      proposedBy: fields.proposedBy,
      proposedByConnection: fields.connectionId,
      proposedInWork: fields.workId,
    })
    .returning();
  await record('goal.proposed', { goalId: goal!.id, number: goal!.number, text: goal!.text, basedOn: goal!.basedOn });
  return goal!.id;
}

export function proposeGoalAsMember(projectId: string, userId: string, text: string, requestId?: string): Promise<GoalView> {
  return changeProject(
    projectId,
    { userId },
    async (change) => {
      await lockRoleFor(change.tx, projectId, userId, 'propose');
      const id = await draftGoal(change, { text, proposedBy: userId, connectionId: null, workId: null });
      return goalView(id, change.tx);
    },
    requestId ? { id: requestId, operation: 'goal.propose', input: { text } } : undefined
  );
}

/** An agent drafts for its owner; naming its branch ties the draft to its work there. */
export function proposeGoalAsAgent(
  ctx: AgentContext,
  input: { text: string; branch: string | null },
  requestId?: string
): Promise<GoalView> {
  return changeProject(
    ctx.project.id,
    actorOfAgent(ctx),
    async (change) => {
      await assertConnectionActive(change.tx, ctx.connection.id);
      const work = input.branch ? await openWorkOn(change.tx, ctx.connection.id, input.branch) : null;
      const id = await draftGoal(change, {
        text: input.text,
        proposedBy: ctx.owner.userId,
        connectionId: ctx.connection.id,
        workId: work?.id ?? null,
      });
      return goalView(id, change.tx);
    },
    requestId ? { id: requestId, operation: 'goal.propose', input } : undefined
  );
}

async function lockGoal(tx: Tx, projectId: string, goalId: string): Promise<ProjectGoal> {
  const [goal] = await tx
    .select()
    .from(projectGoals)
    .where(and(eq(projectGoals.id, goalId), eq(projectGoals.projectId, projectId)))
    .for('update');
  if (!goal) throw goalNotFound();
  return goal;
}

/**
 * Makes a draft the active goal. `activeGoal` is what the confirmer saw as
 * active; if that changed meanwhile, they review again. Confirming the goal
 * that is already active changes nothing.
 */
export function confirmGoal(projectId: string, actorId: string, goalId: string, activeGoal: number): Promise<GoalView> {
  return changeProject(projectId, { userId: actorId }, async ({ tx, record }) => {
    await lockRoleFor(tx, projectId, actorId, 'decide');
    const goal = await lockGoal(tx, projectId, goalId);
    if (goal.status === 'active') return goalView(goal.id, tx);
    if (goal.status !== 'draft') {
      throw new HttpError(409, 'goal_not_draft', `Goal #${goal.number} is ${goal.status}; only a draft can be confirmed`);
    }
    const [active] = await tx
      .select()
      .from(projectGoals)
      .where(and(eq(projectGoals.projectId, projectId), eq(projectGoals.status, 'active')))
      .for('update');
    const current = active?.number ?? 0;
    if (current !== activeGoal) {
      throw new StateConflict(
        'goal_changed',
        current
          ? `Goal #${current} became the active goal after you looked; review it before confirming`
          : 'The active goal was withdrawn after you looked; review before confirming',
        { activeGoal: current }
      );
    }
    if (active) {
      await tx.update(projectGoals).set({ status: 'superseded', updatedAt: sql`now()` }).where(eq(projectGoals.id, active.id));
    }
    await tx
      .update(projectGoals)
      .set({ status: 'active', decidedBy: actorId, decidedAt: sql`now()`, updatedAt: sql`now()` })
      .where(eq(projectGoals.id, goal.id));
    await record('goal.confirmed', {
      goalId: goal.id,
      number: goal.number,
      text: goal.text,
      supersedes: active?.number ?? null,
    });
    return goalView(goal.id, tx);
  });
}

/** Withdraws a draft or the active goal; withdrawing twice changes nothing. */
export function withdrawGoal(projectId: string, actorId: string, goalId: string): Promise<GoalView> {
  return changeProject(projectId, { userId: actorId }, async ({ tx, record }) => {
    await lockRoleFor(tx, projectId, actorId, 'decide');
    const goal = await lockGoal(tx, projectId, goalId);
    if (goal.status === 'withdrawn') return goalView(goal.id, tx);
    if (goal.status === 'superseded') {
      throw new HttpError(409, 'goal_superseded', `Goal #${goal.number} was already replaced by a newer goal`);
    }
    await tx
      .update(projectGoals)
      .set({ status: 'withdrawn', decidedBy: actorId, decidedAt: sql`now()`, updatedAt: sql`now()` })
      .where(eq(projectGoals.id, goal.id));
    await record('goal.withdrawn', { goalId: goal.id, number: goal.number, from: goal.status });
    return goalView(goal.id, tx);
  });
}
