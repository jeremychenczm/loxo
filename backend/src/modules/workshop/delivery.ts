import { eq } from 'drizzle-orm';
import { db, type Tx } from '../../db/client';
import { candidates, tasks, type PlatformOp } from '../../db/schema';
import { localGitDriver } from '../code-workspaces/local-git-driver';
import { crashPoint } from '../ownership/crash-points';
import { findRepository, getWorkspace, mergeIntoBase } from '../code-workspaces/workspace.service';
import { PLATFORM_IDENTITY } from './platform-identity';
import type { IntegrationObservation, WorktreeObservation } from './platform-op-kinds';
import type { PlatformOpHandler } from './platform-ops';
import { snapshotOf } from './state';

/**
 * Delivering an approved candidate: the platform merges the integration
 * branch, at the candidate, into the base branch the workshop built on.
 */

/** What merge_candidate came to, applied to the candidate when its run settles. */
export interface DeliveryObservation {
  /** merged: in the base branch; void: the integration branch is not at the candidate; synced: the moved base was brought in, so it is a new candidate. */
  result: 'merged' | 'void' | 'synced';
  /** The merge commit in the base branch. */
  mergeCommit?: string;
  /** The integration side of that merge, and its tree. */
  mergedCommit?: string;
  mergedTree?: string;
  reason?: string;
}

/**
 * Merges the approved candidate into the base. The integration worktree
 * must still be clean and at the candidate, or the candidate is void. When
 * the base moved since the workshop began, it is merged into the
 * integration branch instead (a conflict goes to a person), and the result
 * has to be checked and signed again. Redone after the merge landed, the
 * base already holds the candidate and nothing is merged twice.
 */
export const mergeCandidate: PlatformOpHandler = async (op) => {
  const integration = op.workspaceId ? await getWorkspace(op.workspaceId) : null;
  if (!integration) throw new Error('merge_candidate has no integration worktree');
  const [candidate] = await db.select().from(candidates).where(eq(candidates.id, String(op.args.candidateId)));
  if (!candidate) throw new Error('The candidate to merge does not exist');
  const [task] = await db.select().from(tasks).where(eq(tasks.id, op.taskId));
  const repository = await findRepository(integration.userId, integration.repositoryId);
  if (!task || !repository) throw new Error('The task or its repository was removed');
  const baseRef = snapshotOf(task)?.baseRef ?? repository.defaultBranch;
  const root = repository.rootPath;
  const merged = (mergeCommit: string): Record<string, unknown> => {
    const delivery: DeliveryObservation = { result: 'merged', mergeCommit, mergedCommit: candidate.commit, mergedTree: candidate.treeId };
    const worktree: WorktreeObservation = { id: integration.id, status: 'merged', headCommit: candidate.commit, lastError: null };
    return { delivery, worktree };
  };

  const baseHead = await localGitDriver.branchHead(root, baseRef);
  if (baseHead !== candidate.commit && (await localGitDriver.contains(root, candidate.commit, baseHead))) return merged(baseHead);

  const state = await localGitDriver.headState(integration.worktreePath);
  if (state.head !== candidate.commit || !state.clean) {
    const delivery: DeliveryObservation = {
      result: 'void',
      reason: state.clean ? `The integration branch is at ${state.head}, not the candidate` : 'The integration worktree has uncommitted changes',
    };
    return { delivery };
  }

  if (!(await localGitDriver.contains(root, baseHead, candidate.commit))) {
    const brought = await localGitDriver.mergePackage({
      worktreePath: integration.worktreePath,
      branch: baseRef,
      message: `Bring in ${baseRef}`,
      identity: PLATFORM_IDENTITY,
    });
    if (brought.result === 'conflicted') {
      throw new Error(`${baseRef} moved and conflicts with the candidate in ${brought.conflicts.join(', ')}; resolve it in the integration branch or stop`);
    }
    const delivery: DeliveryObservation = { result: 'synced' };
    const worktree: WorktreeObservation = { id: integration.id, status: 'ready', headCommit: brought.head, lastError: null };
    const integrationRow: IntegrationObservation = {
      packageKey: `base:${baseRef}`,
      outcome: 'merged',
      ontoCommit: brought.onto,
      packageHead: brought.tip,
      mergeCommit: brought.mergeCommit,
      conflictFiles: [],
    };
    return { delivery, worktree, integration: integrationRow };
  }

  const outcome = await mergeIntoBase(integration, baseRef, `Merge task #${task.number}: ${snapshotOf(task)?.title ?? task.title}`);
  if (outcome.result === 'conflicted') throw new Error(`Merging into ${baseRef} conflicted; the base checkout was restored`);
  if (outcome.result === 'abort_failed') throw new Error(outcome.error);
  // Merged into the base but not yet recorded: a redo finds the candidate in the base.
  crashPoint('merge.after_merge');
  await localGitDriver
    .removeWorkspace({ repositoryRoot: root, worktreePath: integration.worktreePath })
    .catch((err) => console.error(`Removing the integration worktree of task ${task.id} after its merge failed:`, err));
  return merged(outcome.newHead);
};

/** Applies a delivery to the candidate: merged, or void so the workshop checks again. */
export async function writeDelivery(tx: Tx, op: PlatformOp, observed: DeliveryObservation): Promise<void> {
  await tx
    .update(candidates)
    .set({ status: observed.result === 'merged' ? 'merged' : 'void', updatedAt: new Date() })
    .where(eq(candidates.id, String(op.args.candidateId)));
}
