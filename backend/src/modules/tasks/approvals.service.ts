import { and, asc, eq, sql } from 'drizzle-orm';
import { db, type Executor } from '../../db/client';
import {
  approvals,
  tasks,
  turns,
  type Approval,
  type ApprovalDecision,
  type Run,
  type Task,
  type Turn,
} from '../../db/schema';
import { badRequest, notFound } from '../../http/errors';
import { latestTaskSnapshot } from '../code-workspaces/workspace.service';
import { moveTask } from './tasks.service';
import { addHumanTurn } from './turns.service';

const DECISION_LABEL: Record<ApprovalDecision, string> = {
  approved: '[APPROVED]',
  changes_requested: '[CHANGES REQUESTED]',
};

async function findOwnedTask(userId: string, taskId: string, ex: Executor = db): Promise<Task> {
  const [task] = await ex
    .select()
    .from(tasks)
    .where(and(eq(tasks.id, taskId), eq(tasks.userId, userId)))
    .limit(1);
  if (!task) throw notFound('Task not found');
  return task;
}

function assertReviewable(task: Task, body: string): string {
  if (task.status !== 'in_review') {
    throw badRequest('not_in_review', 'Only tasks in review can be reviewed');
  }
  const trimmed = body.trim();
  if (!trimmed) throw badRequest('invalid_input', 'A review must carry a comment');
  return trimmed;
}

/**
 * A person's decision: record it, put it on the timeline, then move the
 * task, so the lead's next run reads it on the timeline. On a code task an approval
 * pins the current fingerprint and leaves the task in review until merge or
 * keep-branch succeeds against it. `reviewerId` is the person deciding; the
 * task stays in `userId`'s scope.
 */
export async function recordApproval(
  userId: string,
  taskId: string,
  input: { decision: ApprovalDecision; body: string },
  reviewerId: string
): Promise<Approval> {
  const task = await findOwnedTask(userId, taskId);
  const body = assertReviewable(task, input.body);

  const codeTask = task.repositoryId !== null;
  const snapshot = codeTask ? await latestTaskSnapshot(userId, taskId) : null;

  const [approval] = await db
    .insert(approvals)
    .values({
      taskId,
      userId: reviewerId,
      decision: input.decision,
      body,
      changeSnapshotId: snapshot?.id ?? null,
      fingerprint: snapshot?.changeFingerprint ?? null,
    })
    .returning();

  await addHumanTurn(userId, taskId, `${DECISION_LABEL[input.decision]} ${body}`, reviewerId);

  if (input.decision === 'approved' && codeTask) return approval!;
  await moveTask(userId, taskId, {
    status: input.decision === 'approved' ? 'done' : 'in_progress',
  });
  return approval!;
}

export async function listApprovals(userId: string, taskId: string): Promise<Approval[]> {
  await findOwnedTask(userId, taskId);
  return db
    .select()
    .from(approvals)
    .where(eq(approvals.taskId, taskId))
    .orderBy(asc(approvals.createdAt));
}
