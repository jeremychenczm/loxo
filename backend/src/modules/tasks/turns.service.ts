import { and, asc, eq, sql } from 'drizzle-orm';
import { db, type Executor } from '../../db/client';
import { agents, tasks, turns, type Turn, type TurnKind, type TurnReport } from '../../db/schema';
import { badRequest, notFound } from '../../http/errors';

async function assertOwnedTask(userId: string, taskId: string, ex: Executor = db): Promise<void> {
  const [row] = await ex
    .select({ id: tasks.id })
    .from(tasks)
    .where(and(eq(tasks.id, taskId), eq(tasks.userId, userId)))
    .limit(1);
  if (!row) throw notFound('Task not found');
}

interface AppendInput {
  kind: TurnKind;
  content: string;
  agentId?: string;
  authorUserId?: string;
  runId?: string | null;
  epoch?: number | null;
  report?: TurnReport;
}

/**
 * Records a finished turn. The counter UPDATE row-locks the task, so
 * concurrent appends on one task serialize and each draws a distinct seq.
 * Inside a caller's transaction this becomes a savepoint.
 */
async function appendCompletedTurn(taskId: string, input: AppendInput, ex: Executor = db): Promise<Turn> {
  return ex.transaction(async (tx) => {
    const [counter] = await tx
      .update(tasks)
      .set({ turnCounter: sql`${tasks.turnCounter} + 1` })
      .where(eq(tasks.id, taskId))
      .returning({ seq: tasks.turnCounter });
    if (!counter) throw notFound('Task not found');
    const now = new Date();
    const [turn] = await tx
      .insert(turns)
      .values({
        taskId,
        seq: counter.seq,
        kind: input.kind,
        agentId: input.agentId ?? null,
        authorUserId: input.authorUserId ?? null,
        runId: input.runId ?? null,
        epoch: input.epoch ?? null,
        report: input.report ?? null,
        content: input.content,
        status: 'completed',
        createdAt: now,
        completedAt: now,
      })
      .returning();
    return turn!;
  });
}

/** A person's turn on a task in `userId`'s scope, credited to its author. */
export async function addHumanTurn(userId: string, taskId: string, content: string, authorId: string): Promise<Turn> {
  await assertOwnedTask(userId, taskId);
  return appendCompletedTurn(taskId, { kind: 'human', authorUserId: authorId, content });
}

export async function addAgentTurn(
  userId: string,
  taskId: string,
  agentId: string,
  content: string,
  extra: { runId?: string | null; epoch?: number | null; report?: TurnReport } = {},
  ex: Executor = db
): Promise<Turn> {
  await assertOwnedTask(userId, taskId, ex);
  const [agent] = await ex
    .select({ id: agents.id })
    .from(agents)
    .where(and(eq(agents.id, agentId), eq(agents.userId, userId)))
    .limit(1);
  if (!agent) throw badRequest('invalid_author', 'Agent does not exist');
  return appendCompletedTurn(taskId, { kind: 'agent', agentId, content, ...extra }, ex);
}

/** Platform-generated entry (workspace lifecycle, capture evidence). */
export async function addSystemTurn(
  userId: string,
  taskId: string,
  content: string,
  extra: { runId?: string | null; epoch?: number | null } = {},
  ex: Executor = db
): Promise<Turn> {
  await assertOwnedTask(userId, taskId, ex);
  return appendCompletedTurn(taskId, { kind: 'system', content, ...extra }, ex);
}

export async function listTurns(userId: string, taskId: string, ex: Executor = db): Promise<Turn[]> {
  await assertOwnedTask(userId, taskId, ex);
  return ex.select().from(turns).where(eq(turns.taskId, taskId)).orderBy(asc(turns.seq));
}

/** True when the run's agent posted at least one turn; platform evidence turns do not count. */
export async function runHasAgentTurns(runId: string): Promise<boolean> {
  const [row] = await db
    .select({ id: turns.id })
    .from(turns)
    .where(and(eq(turns.runId, runId), eq(turns.kind, 'agent')))
    .limit(1);
  return row !== undefined;
}
