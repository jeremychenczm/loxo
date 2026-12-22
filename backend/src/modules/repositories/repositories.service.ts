import path from 'node:path';
import { and, asc, eq, sql } from 'drizzle-orm';
import { config } from '../../config';
import { db } from '../../db/client';
import {
  repositories,
  repositoryMembers,
  type Repository,
  type RepositoryCheck,
  type RepositoryRole,
} from '../../db/schema';
import { badRequest, conflict, HttpError, notFound } from '../../http/errors';
import { storage } from '../../storage/layout';
import { localGitDriver } from '../code-workspaces/local-git-driver';
import { noteMembershipChanged } from '../access/access.service';
import {
  findRepository,
  hasActiveWorkspaces,
  rethrowGitError,
} from '../code-workspaces/workspace.service';
import { GitDriverError } from '../code-workspaces/workspace.types';

export interface CreateRepositoryInput {
  rootPath: string;
  name?: string;
  defaultBranch?: string;
  setupCommand?: string | null;
  checks?: RepositoryCheck[];
}

export interface UpdateRepositoryInput {
  name?: string;
  defaultBranch?: string;
  setupCommand?: string | null;
  checks?: RepositoryCheck[];
}

/** A repository as the API returns it: never the token, and the viewer's role in it. */
export type RepositoryView = Omit<Repository, 'remoteTokenEncrypted'> & {
  hasRemoteToken: boolean;
  /** Null when the viewer is not a member, as for an operator who created it for someone else. */
  role: RepositoryRole | null;
};

export function toRepositoryView(repository: Repository, role: RepositoryRole | null): RepositoryView {
  const { remoteTokenEncrypted, ...visible } = repository;
  return { ...visible, hasRemoteToken: remoteTokenEncrypted !== null, role };
}

/** Comparable host path: resolved, forward slashes, case-folded on Windows. */
function comparablePath(input: string): string {
  const resolved = path.resolve(input).replace(/\\/g, '/');
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isInside(child: string, parent: string): boolean {
  const c = comparablePath(child);
  const p = comparablePath(parent).replace(/\/$/, '');
  return c === p || c.startsWith(`${p}/`);
}

/**
 * Host-path policy: absolute, outside platform storage (worktrees and agent
 * workspaces live there), and under a configured root when roots are set.
 */
function assertAllowedRoot(rootPath: string): void {
  if (!path.isAbsolute(rootPath)) {
    throw badRequest('invalid_path', 'Repository path must be absolute');
  }
  if (isInside(rootPath, storage.root)) {
    throw badRequest('invalid_path', 'Repository path is inside Loxo storage');
  }
  const roots = config.repositoryRoots();
  if (roots.length > 0 && !roots.some((root) => isInside(rootPath, root))) {
    throw badRequest('path_not_allowed', 'Repository path is outside the allowed directories');
  }
}

function normalizeSetupCommand(value: string | null | undefined): string | null | undefined {
  if (value === undefined) return undefined;
  const trimmed = value?.trim() ?? '';
  return trimmed ? trimmed : null;
}

function assertUniqueCheckNames(checks: RepositoryCheck[] | undefined): void {
  if (!checks) return;
  const names = new Set(checks.map((c) => c.name));
  if (names.size !== checks.length) {
    throw badRequest('invalid_checks', 'Check names must be unique');
  }
}

/** Repositories the person belongs to, in any role, with that role. */
export async function listRepositories(
  actorId: string
): Promise<Array<{ repository: Repository; role: RepositoryRole }>> {
  return db
    .select({ repository: repositories, role: repositoryMembers.role })
    .from(repositories)
    .innerJoin(
      repositoryMembers,
      and(eq(repositoryMembers.repositoryId, repositories.id), eq(repositoryMembers.userId, actorId))
    )
    .orderBy(asc(repositories.createdAt));
}

export async function getRepository(userId: string, repositoryId: string): Promise<Repository> {
  const repository = await findRepository(userId, repositoryId);
  if (!repository) throw notFound('Repository not found');
  return repository;
}

const SETUP_HINT = 'Loxo never changes the folder for you.';

/**
 * Turns "not a repository" and "no such branch" into what the person has to
 * do about it, when the folder is not under Git or has no commit at all.
 */
async function explainUnusableDirectory(error: unknown, rootPath: string): Promise<never> {
  if (error instanceof GitDriverError && (error.code === 'not_a_repository' || error.code === 'base_ref_not_branch')) {
    const state = await localGitDriver.directoryState(rootPath);
    if (error.code === 'not_a_repository' && state === 'not_a_repository') {
      throw badRequest(
        'not_a_repository',
        `${rootPath} is not a Git repository. Run \`git init\` there and make a first commit yourself, then register it again; ${SETUP_HINT}`
      );
    }
    if (error.code === 'base_ref_not_branch' && state === 'no_commits') {
      throw badRequest(
        'no_commits',
        `${rootPath} has no commits yet. Make a first commit there yourself (after \`git init\`), then register it again; ${SETUP_HINT}`
      );
    }
  }
  return rethrowGitError(error);
}

/**
 * Registers an existing repository by its primary checkout root. The path is
 * inspected, never modified: it must be the repository top level and the
 * default branch must exist locally. A path is registered once on the server,
 * whoever registers it.
 */
export async function createRepository(
  userId: string,
  input: CreateRepositoryInput
): Promise<Repository> {
  if (!config.repositorySources().has('directory')) {
    throw new HttpError(
      403,
      'source_not_enabled',
      'Registering a directory on the server is turned off here; clone the repository from GitHub instead'
    );
  }
  assertAllowedRoot(input.rootPath);
  assertUniqueCheckNames(input.checks);
  const defaultBranch = input.defaultBranch?.trim() || 'main';
  const info = await localGitDriver
    .inspectRepository({ rootPath: input.rootPath, baseRef: defaultBranch })
    .catch((error) => explainUnusableDirectory(error, input.rootPath));

  return db.transaction(async (tx) => {
    // Paths compare after case folding on Windows, so no unique index can hold them.
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended('repository_registration', 0))`);
    const existing = await tx.select({ rootPath: repositories.rootPath }).from(repositories);
    if (existing.some((r) => comparablePath(r.rootPath) === comparablePath(info.root))) {
      throw conflict('repository_exists', 'This repository is already registered');
    }
    const [created] = await tx
      .insert(repositories)
      .values({
        userId,
        name: input.name?.trim() || path.basename(info.root),
        rootPath: info.root,
        defaultBranch,
        setupCommand: normalizeSetupCommand(input.setupCommand) ?? null,
        checks: input.checks ?? [],
        fingerprint: info.fingerprint,
      })
      .returning();
    await tx.insert(repositoryMembers).values({ repositoryId: created!.id, userId, role: 'owner', addedBy: userId });
    return created!;
  });
}

/** The root path is immutable; register the other path as a new repository instead. */
export async function updateRepository(
  userId: string,
  repositoryId: string,
  input: UpdateRepositoryInput
): Promise<Repository> {
  const repository = await getRepository(userId, repositoryId);
  assertUniqueCheckNames(input.checks);

  const patch: Partial<typeof repositories.$inferInsert> = { updatedAt: new Date() };
  if (input.name !== undefined) patch.name = input.name.trim() || repository.name;
  if (input.checks !== undefined) patch.checks = input.checks;
  const setupCommand = normalizeSetupCommand(input.setupCommand);
  if (setupCommand !== undefined) patch.setupCommand = setupCommand;

  const defaultBranch = input.defaultBranch?.trim();
  if (defaultBranch && defaultBranch !== repository.defaultBranch) {
    const info = await localGitDriver
      .inspectRepository({ rootPath: repository.rootPath, baseRef: defaultBranch })
      .catch(rethrowGitError);
    patch.defaultBranch = defaultBranch;
    patch.fingerprint = info.fingerprint;
  }

  const [updated] = await db
    .update(repositories)
    .set(patch)
    .where(eq(repositories.id, repository.id))
    .returning();
  return updated!;
}

export interface RepositoryInspection {
  valid: boolean;
  error?: string;
  root?: string;
  defaultBranch?: string;
  baseCommit?: string;
  currentBranch?: string | null;
  dirty?: boolean;
  /** False when the path now holds a different repository than the one registered. */
  sameRepository?: boolean;
}

export async function inspectRepository(
  userId: string,
  repositoryId: string
): Promise<RepositoryInspection> {
  const repository = await getRepository(userId, repositoryId);
  try {
    const info = await localGitDriver.inspectRepository({
      rootPath: repository.rootPath,
      baseRef: repository.defaultBranch,
    });
    return {
      valid: true,
      root: info.root,
      defaultBranch: info.baseRef,
      baseCommit: info.baseCommit,
      currentBranch: info.currentBranch,
      dirty: info.dirty,
      sameRepository: info.fingerprint === repository.fingerprint,
    };
  } catch (err) {
    if (err instanceof GitDriverError) return { valid: false, error: err.message };
    throw err;
  }
}

/** Removal forgets the registration only; the repository on disk is untouched. */
export async function deleteRepository(userId: string, repositoryId: string): Promise<void> {
  const repository = await getRepository(userId, repositoryId);
  if (await hasActiveWorkspaces({ repositoryId: repository.id })) {
    throw conflict(
      'workspace_active',
      'Merge, keep, or abandon the active task workspaces before removing the repository'
    );
  }
  await db
    .delete(repositories)
    .where(and(eq(repositories.id, repository.id), eq(repositories.userId, userId)));
  // Its tasks fall back to the owner alone; live subscribers lose them.
  noteMembershipChanged();
}
