import { and, inArray, isNull, sql } from 'drizzle-orm';
import type { ProjectChange } from './ledger';
import { projectWorks } from './schema';

export type WorkEndReason = 'ended' | 'connection_revoked' | 'member_removed' | 'member_left';

export interface WorkOwner {
  userId: string;
  username: string;
}

/** What every work event carries, so the log reads on its own after the work is gone from lists. */
export function workEventData(work: { id: string; branch: string }, owner: WorkOwner): Record<string, unknown> {
  return { workId: work.id, branch: work.branch, owner };
}

/**
 * Ends the open works of connections that will never act again, in the same
 * change that revoked them. All connections passed belong to `owner`.
 */
export async function endOpenWorks(
  { tx, record }: ProjectChange,
  connectionIds: string[],
  owner: WorkOwner,
  endedBy: string,
  reason: Exclude<WorkEndReason, 'ended'>
): Promise<void> {
  if (connectionIds.length === 0) return;
  const ended = await tx
    .update(projectWorks)
    .set({ endedAt: sql`now()`, endedBy, version: sql`${projectWorks.version} + 1`, updatedAt: sql`now()` })
    .where(and(inArray(projectWorks.connectionId, connectionIds), isNull(projectWorks.endedAt)))
    .returning({ id: projectWorks.id, branch: projectWorks.branch, version: projectWorks.version });
  for (const work of ended.sort((a, b) => (a.id < b.id ? -1 : 1))) {
    await record('work.ended', { ...workEventData(work, owner), result: null, version: work.version, reason });
  }
}
