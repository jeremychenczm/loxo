import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { and, asc, eq, sql } from 'drizzle-orm';
import { config } from '../../config';
import { sealSecret } from '../../crypto/secretbox';
import { db, type Executor } from '../../db/client';
import {
  repositories,
  repositoryMembers,
  users,
  type Repository,
  type RepositoryCheck,
  type RepositoryRole,
} from '../../db/schema';
import { badRequest, conflict, HttpError, notFound } from '../../http/errors';
import { storage } from '../../storage/layout';
import { localGitDriver } from '../code-workspaces/local-git-driver';
import { RemoteGitError, type RemoteAccess, type RemoteFailureReason } from '../code-workspaces/git-remote';
import { isSafeRefName } from '../code-workspaces/branch-name';
import { noteMembershipChanged } from '../access/access.service';
import {
  findRepository,
  hasActiveWorkspaces,
  rethrowGitError,
} from '../code-workspaces/workspace.service';
import { GitDriverError } from '../code-workspaces/workspace.types';
import { PLATFORM_IDENTITY } from '../workshop/platform-identity';
import { parseRemoteUrl, remoteKey } from './remote-url';

export interface DirectoryRepositoryInput {
  source?: 'directory';
  rootPath: string;
  name?: string;
  defaultBranch?: string;
  setupCommand?: string | null;
  checks?: RepositoryCheck[];
}

export interface GithubRepositoryInput {
  source: 'github';
  url: string;
  /** Access token for a private repository; stored encrypted, handed to git only through its environment. */
  token?: string;
  name?: string;
  /** Defaults to the branch the remote's HEAD names. */
  defaultBranch?: string;
  /** An existing account that owns the repository instead of its creator. */
  ownerEmail?: string;
}

export type CreateRepositoryInput = DirectoryRepositoryInput | GithubRepositoryInput;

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

/** Serializes registrations so the duplicate checks below see every committed row. */
async function lockRegistrations(ex: Executor): Promise<void> {
  await ex.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended('repository_registration', 0))`);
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

/** Registers an existing directory in place, or clones a GitHub repository into platform storage. */
export async function createRepository(actorId: string, input: CreateRepositoryInput): Promise<Repository> {
  return input.source === 'github' ? cloneRepository(actorId, input) : registerDirectory(actorId, input);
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
async function registerDirectory(userId: string, input: DirectoryRepositoryInput): Promise<Repository> {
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
    await lockRegistrations(tx);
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

async function assertRemoteUnregistered(ex: Executor, key: string): Promise<void> {
  const rows = await ex
    .select({ remoteUrl: repositories.remoteUrl })
    .from(repositories)
    .where(eq(repositories.source, 'github'));
  if (rows.some((r) => r.remoteUrl !== null && remoteKey(r.remoteUrl) === key)) {
    throw conflict('repository_exists', 'This GitHub repository is already on the server');
  }
}

async function accountIdByEmail(email: string): Promise<string> {
  const [row] = await db.select({ id: users.id }).from(users).where(eq(users.email, email.trim())).limit(1);
  if (!row) throw badRequest('owner_not_found', `No account uses ${email.trim()}; the owner must sign up first`);
  return row.id;
}

const CLONE_FAILURES: Record<RemoteFailureReason, string> = {
  authentication_failed:
    'access was denied. Check the address, and for a private repository that the token can read it',
  repository_not_found: 'the repository was not found at this address. Check the address and the token',
  network_error: 'the server could not reach the remote',
  other: 'git reported an error',
};

/** Maps a remote failure to a 422 whose message never carries git's output. */
function cloneFailed(error: unknown): never {
  if (error instanceof RemoteGitError) {
    console.warn(JSON.stringify({ event: 'clone_failed', reason: error.reason, detail: error.detail }));
    throw new HttpError(422, 'clone_failed', `Could not clone the repository: ${CLONE_FAILURES[error.reason]}`);
  }
  throw error;
}

function pickDefaultBranch(remote: { head: string | null; branches: string[] }, requested: string | null): string {
  if (remote.branches.length === 0) return requested ?? 'main';
  if (requested) {
    if (!remote.branches.includes(requested)) {
      throw badRequest('branch_not_found', `The remote has no branch named "${requested}"`);
    }
    return requested;
  }
  if (remote.head && remote.branches.includes(remote.head)) return remote.head;
  return ['main', 'master'].find((name) => remote.branches.includes(name)) ?? [...remote.branches].sort()[0]!;
}

/** Windows scanners briefly hold files a fresh clone just wrote, so the move is retried. */
async function moveIntoPlace(from: string, to: string): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (attempt >= 10 || (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES')) throw error;
      await new Promise((resolve) => setTimeout(resolve, 100 * attempt));
    }
  }
}

function removeCloneDirectory(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  } catch (error) {
    console.warn(`Could not remove clone directory ${dir}: ${error instanceof Error ? error.message : error}`);
  }
}

/**
 * Clones a GitHub repository into `<storage>/repos/<id>`. The clone lands in
 * a staging directory first and is moved into place once complete; any
 * failure removes what was created and records nothing. An empty remote gets
 * its default branch with one empty commit here; pushing it is a later step.
 */
async function cloneRepository(actorId: string, input: GithubRepositoryInput): Promise<Repository> {
  if (!config.repositorySources().has('github')) {
    throw new HttpError(403, 'source_not_enabled', 'Cloning from GitHub is turned off on this server');
  }
  const remote = parseRemoteUrl(input.url);
  const requested = input.defaultBranch?.trim() || null;
  if (requested !== null && !isSafeRefName(requested)) {
    throw badRequest('invalid_ref', `Invalid branch name: ${JSON.stringify(requested)}`);
  }
  const ownerId = input.ownerEmail ? await accountIdByEmail(input.ownerEmail) : actorId;
  await assertRemoteUnregistered(db, remote.key);

  const access: RemoteAccess = { url: remote.url, token: input.token?.trim() || null };
  const id = randomUUID();
  const parent = storage.repositoriesRoot();
  const staging = path.join(parent, `.clone-${id}`);
  const target = storage.repositoryClone(id);
  const timeoutMs = config.cloneTimeoutMs();

  const listing = await localGitDriver.listRemoteBranches(access, parent, timeoutMs).catch(cloneFailed);
  const defaultBranch = pickDefaultBranch(listing, requested);
  const empty = listing.branches.length === 0;

  try {
    await localGitDriver
      .cloneRemote({ access, target: staging, branch: empty ? null : defaultBranch, timeoutMs })
      .catch(cloneFailed);
    if (empty) {
      await localGitDriver.startBranch({
        repositoryRoot: staging,
        branch: defaultBranch,
        message: 'Initial commit',
        identity: PLATFORM_IDENTITY,
      });
    }
    await moveIntoPlace(staging, target);
    // Git reports the top level with links and short names resolved; inspect by that same spelling.
    const info = await localGitDriver
      .inspectRepository({ rootPath: fs.realpathSync.native(target), baseRef: defaultBranch })
      .catch(rethrowGitError);

    return await db.transaction(async (tx) => {
      await lockRegistrations(tx);
      await assertRemoteUnregistered(tx, remote.key);
      const [created] = await tx
        .insert(repositories)
        .values({
          id,
          userId: ownerId,
          name: input.name?.trim() || remote.name,
          rootPath: info.root,
          defaultBranch,
          fingerprint: info.fingerprint,
          source: 'github',
          remoteUrl: remote.url,
          remoteTokenEncrypted: access.token ? sealSecret(access.token) : null,
        })
        .returning();
      await tx
        .insert(repositoryMembers)
        .values({ repositoryId: id, userId: ownerId, role: 'owner', addedBy: actorId });
      return created!;
    });
  } catch (error) {
    removeCloneDirectory(staging);
    removeCloneDirectory(target);
    throw error;
  }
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

/**
 * A registered directory is only forgotten; it stays untouched on disk. A
 * cloned repository's directory belongs to the platform and is removed once
 * the row is gone.
 */
export async function deleteRepository(userId: string, repositoryId: string): Promise<void> {
  const repository = await getRepository(userId, repositoryId);
  if (await hasActiveWorkspaces({ repositoryId: repository.id })) {
    throw conflict(
      'workspace_active',
      'Merge, keep, or abandon the active task workspaces before removing the repository'
    );
  }
  const deleted = await db
    .delete(repositories)
    .where(and(eq(repositories.id, repository.id), eq(repositories.userId, userId)))
    .returning({ id: repositories.id });
  // Its tasks fall back to the owner alone; live subscribers lose them.
  noteMembershipChanged();
  if (deleted.length > 0 && repository.source === 'github') {
    removeCloneDirectory(storage.repositoryClone(repository.id));
  }
}
