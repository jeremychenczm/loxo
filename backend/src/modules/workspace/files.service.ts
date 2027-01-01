import {
  isCommitId,
  RESOURCE_NAME_EXAMPLE,
  resourceNameProblem,
  SHARED_FILES_MAX_BYTES,
  SHARED_FILES_MAX_COUNT,
  sharedFilePathProblem,
  sharedFilesRef,
} from '@swarmdev/shared';
import { and, asc, desc, eq, inArray, sql, type SQL } from 'drizzle-orm';
import { db, type Executor, type Tx } from '../../db/client';
import { users } from '../../db/schema';
import { badRequest, HttpError } from '../../http/errors';
import { actorOfAgent, assertConnectionActive, type AgentContext } from './connections.service';
import type { FileLine } from './hook-text';
import { changeProject, StateConflict } from './ledger';
import {
  agentConnections,
  projectWorks,
  resourceUses,
  resourceVersions,
  sharedResources,
  type AgentClient,
  type ResourceInput,
  type ResourceUseKind,
  type ResourceVersion,
  type SharedFileEntry,
  type SharedResource,
} from './schema';
import { workEventData } from './work-events';
import { openWorkOn, parseBranch, workForAgentAction } from './works.service';

/**
 * Shared files: sets of files members publish as numbered versions. The files
 * themselves go from the publisher's computer to the team's git remote and
 * from there to whoever opens them; the server keeps the list of files with
 * sizes and checksums, the commit, and who published and used each version.
 * A version is published only from the latest one, so nobody's work is
 * replaced by a version made from an older one.
 */

const MAX_NOTE_LENGTH = 300;
const MAX_DESCRIPTION_LENGTH = 200;
const MAX_PURPOSE_LENGTH = 200;
const MAX_INPUTS = 10;
const SHA256 = /^[0-9a-f]{64}$/;
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;
/** Versions listed per resource on the web, newest first. */
const VERSIONS_LISTED = 20;
const USES_LISTED = 500;

export interface PublishInput {
  name: string;
  /** The version the files were made from; 0 for new shared files. */
  baseVersion: number;
  commit: string;
  files: SharedFileEntry[];
  note: string | null;
  description: string | null;
  inputs: Array<{ name: string; version: number }>;
  branch: string;
}

export interface VersionView {
  number: number;
  files: SharedFileEntry[];
  totalSize: number;
  commit: string;
  ref: string;
  note: string | null;
  inputs: Array<{ name: string; version: number }>;
  publishedBy: { userId: string; username: string } | null;
  publishedByAgent: { connectionId: string; client: AgentClient; name: string | null } | null;
  publishedInWork: { workId: string; branch: string } | null;
  createdAt: Date;
}

export interface ResourceSummary {
  id: string;
  name: string;
  description: string | null;
  latestVersion: number;
}

/** One work's record with one resource, from its use records. */
export interface WorkUse {
  work: { workId: string; branch: string; endedAt: Date | null };
  owner: { userId: string; username: string };
  agent: { connectionId: string; client: AgentClient; name: string | null };
  opened: number[];
  used: Array<{ version: number; purpose: string }>;
  published: number[];
  /** The newest version the work took in any way. */
  newest: number;
  /** The version the work's own output depends on: the newest it recorded as used, else `newest`. */
  reliesOn: number;
  lastAt: Date;
}

export interface ResourceView extends ResourceSummary {
  createdBy: { userId: string; username: string } | null;
  createdAt: Date;
  updatedAt: Date;
  /** Newest first, at most VERSIONS_LISTED. */
  versions: VersionView[];
  uses: WorkUse[];
}

export const resourceNotFound = (name: string) =>
  new HttpError(404, 'file_not_found', `This project has no shared files named ${name}`);

export const versionNotFound = (name: string, version: number, latest: number) =>
  new HttpError(404, 'version_not_found', `${name} has no version ${version}; the latest is v${latest}`);

function oneLine(value: unknown, field: string, max: number): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw badRequest('invalid_input', `${field} must be text`);
  const text = value.trim();
  if (!text) return null;
  if (text.length > max) throw badRequest('invalid_input', `${field} can be at most ${max} characters`);
  if (CONTROL_CHARACTERS.test(text)) throw badRequest('invalid_input', `${field} must be one line of text`);
  return text;
}

export function parseResourceName(value: unknown, field = 'name'): string {
  if (typeof value !== 'string') {
    throw badRequest('invalid_input', `${field} must name shared files, such as ${RESOURCE_NAME_EXAMPLE}`);
  }
  const problem = resourceNameProblem(value);
  if (problem) throw badRequest('invalid_input', problem);
  return value;
}

export function parseVersionNumber(value: unknown, field = 'version'): number {
  const n = typeof value === 'string' && /^[0-9]{1,9}$/.test(value) ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 1) {
    throw badRequest('invalid_input', `${field} must be a version number from 1`);
  }
  return n;
}

export function parsePurpose(value: unknown): string {
  const purpose = oneLine(value, 'purpose', MAX_PURPOSE_LENGTH);
  if (!purpose) throw badRequest('invalid_input', 'Say what you used the version for, such as "import preview"');
  return purpose;
}

function parseFiles(value: unknown): SharedFileEntry[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw badRequest('invalid_input', 'files must list the files of the version');
  }
  if (value.length > SHARED_FILES_MAX_COUNT) {
    throw badRequest('invalid_input', `A version can hold at most ${SHARED_FILES_MAX_COUNT} files`);
  }
  const files: SharedFileEntry[] = [];
  const seen = new Set<string>();
  for (const entry of value as unknown[]) {
    const { path, size, sha256 } = (entry ?? {}) as Record<string, unknown>;
    if (typeof path !== 'string') throw badRequest('invalid_input', 'Each file needs a path');
    const problem = sharedFilePathProblem(path);
    if (problem) throw badRequest('invalid_input', problem);
    if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0) {
      throw badRequest('invalid_input', `${path}: size must be a whole number of bytes`);
    }
    if (typeof sha256 !== 'string' || !SHA256.test(sha256)) {
      throw badRequest('invalid_input', `${path}: sha256 must be 64 lowercase hexadecimal characters`);
    }
    // Windows and macOS checkouts cannot hold two names that differ only in case.
    const key = path.toLowerCase();
    if (seen.has(key)) throw badRequest('invalid_input', `${path} is listed twice, perhaps in a different case`);
    seen.add(key);
    files.push({ path, size, sha256 });
  }
  for (const file of files) {
    const parts = file.path.toLowerCase().split('/');
    for (let i = 1; i < parts.length; i += 1) {
      if (seen.has(parts.slice(0, i).join('/'))) {
        throw badRequest('invalid_input', `${file.path} is inside ${parts.slice(0, i).join('/')}, which is also a file`);
      }
    }
  }
  const total = files.reduce((sum, file) => sum + file.size, 0);
  if (total > SHARED_FILES_MAX_BYTES) {
    throw badRequest('invalid_input', `A version can hold at most ${SHARED_FILES_MAX_BYTES / (1024 * 1024)} MB in all`);
  }
  return files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

function parseInputs(value: unknown, own: string): Array<{ name: string; version: number }> {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > MAX_INPUTS) {
    throw badRequest('invalid_input', `inputs lists at most ${MAX_INPUTS} shared files the version was made from`);
  }
  const inputs: Array<{ name: string; version: number }> = [];
  for (const entry of value as unknown[]) {
    const { name, version } = (entry ?? {}) as Record<string, unknown>;
    const parsed = { name: parseResourceName(name, 'An input'), version: parseVersionNumber(version, 'An input version') };
    if (parsed.name === own) throw badRequest('invalid_input', 'Shared files cannot list themselves as an input');
    if (inputs.some((input) => input.name === parsed.name)) {
      throw badRequest('invalid_input', `${parsed.name} is listed as an input twice; name the one version you used`);
    }
    inputs.push(parsed);
  }
  return inputs;
}

/** Validates a publish request from `loxo publish`. */
export function parsePublish(body: Record<string, unknown>): PublishInput {
  const name = parseResourceName(body.name);
  const baseVersion = body.baseVersion;
  if (typeof baseVersion !== 'number' || !Number.isSafeInteger(baseVersion) || baseVersion < 0) {
    throw badRequest('invalid_input', 'baseVersion must be the version the files were made from, or 0 for new shared files');
  }
  if (typeof body.commit !== 'string' || !isCommitId(body.commit)) {
    throw badRequest('invalid_input', 'commit must be the full id of the commit holding the files');
  }
  return {
    name,
    baseVersion,
    commit: body.commit,
    files: parseFiles(body.files),
    note: oneLine(body.note, 'note', MAX_NOTE_LENGTH),
    description: oneLine(body.description, 'description', MAX_DESCRIPTION_LENGTH),
    inputs: parseInputs(body.inputs, name),
    branch: parseBranch(body.branch),
  };
}

function conflict(name: string, latest: number, base: number): StateConflict {
  const message =
    latest === 0
      ? `${name} has no versions yet, so there is no v${base} to start from; publish it as new shared files`
      : base === 0
        ? `${name} already exists at v${latest}; make your change on v${latest} and publish that`
        : base < latest
          ? `${name} is at v${latest} now, but these files were made from v${base}. Redo your change on v${latest} and publish again`
          : `${name} is at v${latest}; there is no v${base} to start from`;
  return new StateConflict('version_conflict', message, { currentVersion: latest });
}

async function resourceByName(ex: Executor, projectId: string, name: string): Promise<SharedResource | null> {
  const [row] = await ex
    .select()
    .from(sharedResources)
    .where(and(eq(sharedResources.projectId, projectId), eq(sharedResources.name, name)));
  return row ?? null;
}

/** Another resource whose name is a folder of `name`, or the other way round. */
async function overlappingName(tx: Tx, projectId: string, name: string): Promise<string | null> {
  const [row] = await tx
    .select({ name: sharedResources.name })
    .from(sharedResources)
    .where(
      and(
        eq(sharedResources.projectId, projectId),
        sql`(starts_with(${sharedResources.name}, ${`${name}/`}) or starts_with(${name}, ${sharedResources.name} || '/'))`
      )
    )
    .limit(1);
  return row?.name ?? null;
}

/** Records that a work took a version; true when it had not been recorded before. Runs under the project lock. */
async function noteUse(
  tx: Tx,
  use: { projectId: string; resourceId: string; version: number; workId: string; kind: ResourceUseKind; purpose: string | null }
): Promise<boolean> {
  const purpose = use.purpose === null ? sql`${resourceUses.purpose} is null` : eq(resourceUses.purpose, use.purpose);
  const touched = await tx
    .update(resourceUses)
    .set({ lastAt: sql`now()` })
    .where(
      and(
        eq(resourceUses.workId, use.workId),
        eq(resourceUses.resourceId, use.resourceId),
        eq(resourceUses.version, use.version),
        eq(resourceUses.kind, use.kind),
        purpose
      )
    )
    .returning({ id: resourceUses.id });
  if (touched.length > 0) return false;
  await tx.insert(resourceUses).values(use);
  return true;
}

function agentEventData(ctx: AgentContext): Record<string, unknown> {
  return { connectionId: ctx.connection.id, client: ctx.connection.client, agentName: ctx.connection.name };
}

const publisher = { userId: users.id, username: users.username };

async function versionViews(ex: Executor, where: SQL | undefined): Promise<Array<VersionView & { resourceId: string }>> {
  const rows = await ex
    .select({
      version: resourceVersions,
      publisher,
      client: agentConnections.client,
      agentName: agentConnections.name,
      branch: projectWorks.branch,
    })
    .from(resourceVersions)
    .innerJoin(sharedResources, eq(sharedResources.id, resourceVersions.resourceId))
    .leftJoin(users, eq(users.id, resourceVersions.publishedBy))
    .leftJoin(agentConnections, eq(agentConnections.id, resourceVersions.publishedByConnection))
    .leftJoin(projectWorks, eq(projectWorks.id, resourceVersions.publishedInWork))
    .where(where)
    .orderBy(asc(sharedResources.name), desc(resourceVersions.number));
  return rows.map((row) => toVersionView(row.version, row));
}

function toVersionView(
  version: ResourceVersion,
  joined: { publisher: { userId: string; username: string } | null; client: AgentClient | null; agentName: string | null; branch: string | null }
): VersionView & { resourceId: string } {
  return {
    resourceId: version.resourceId,
    number: version.number,
    files: version.files,
    totalSize: version.totalSize,
    commit: version.commit,
    ref: version.ref,
    note: version.note,
    inputs: version.inputs.map(({ name, version: n }) => ({ name, version: n })),
    publishedBy: joined.publisher?.userId ? joined.publisher : null,
    publishedByAgent:
      version.publishedByConnection && joined.client
        ? { connectionId: version.publishedByConnection, client: joined.client, name: joined.agentName }
        : null,
    publishedInWork: version.publishedInWork && joined.branch ? { workId: version.publishedInWork, branch: joined.branch } : null,
    createdAt: version.createdAt,
  };
}

function summaryOf(resource: SharedResource): ResourceSummary {
  return { id: resource.id, name: resource.name, description: resource.description, latestVersion: resource.latestVersion };
}

export interface PublishResult {
  resource: ResourceSummary;
  version: VersionView;
  /**
   * The older version the publishing work recorded it relies on, when it did:
   * teammates still see that one until the agent records the new version.
   */
  recordedUse: { version: number; purposes: string[] } | null;
}

/**
 * Registers a version the agent's computer already pushed. It takes effect
 * only when the latest version is still the one the files were made from;
 * otherwise nothing changes and the caller learns the current version. A
 * retry with the same request id returns the first result.
 */
export function publishVersion(ctx: AgentContext, input: PublishInput, requestId: string): Promise<PublishResult> {
  const { branch, ...identity } = input;
  return changeProject(
    ctx.project.id,
    actorOfAgent(ctx),
    async (change) => {
      const { tx, project, record } = change;
      await assertConnectionActive(tx, ctx.connection.id);
      const existing = await resourceByName(tx, project.id, input.name);
      const latest = existing?.latestVersion ?? 0;
      if (latest !== input.baseVersion) throw conflict(input.name, latest, input.baseVersion);
      if (!existing) {
        const clash = await overlappingName(tx, project.id, input.name);
        if (clash) {
          throw new HttpError(
            409,
            'name_taken',
            `${input.name} cannot sit next to ${clash}: one would be a folder of the other. Choose another name.`
          );
        }
        if (!input.description) {
          throw badRequest('invalid_input', 'New shared files need a one-line description, such as "Example CSV export for orders"');
        }
      }

      const inputs: ResourceInput[] = [];
      for (const wanted of input.inputs) {
        const source = await resourceByName(tx, project.id, wanted.name);
        if (!source) throw resourceNotFound(wanted.name);
        if (wanted.version > source.latestVersion) throw versionNotFound(wanted.name, wanted.version, source.latestVersion);
        inputs.push({ resourceId: source.id, name: source.name, version: wanted.version });
      }

      const work = await workForAgentAction(change, ctx, branch);
      const number = latest + 1;
      const [resource] = existing
        ? await tx
            .update(sharedResources)
            .set({
              latestVersion: number,
              ...(input.description ? { description: input.description } : {}),
              updatedAt: sql`now()`,
            })
            .where(eq(sharedResources.id, existing.id))
            .returning()
        : await tx
            .insert(sharedResources)
            .values({
              projectId: project.id,
              name: input.name,
              description: input.description,
              latestVersion: number,
              createdBy: ctx.owner.userId,
              createdByConnection: ctx.connection.id,
            })
            .returning();
      const totalSize = input.files.reduce((sum, file) => sum + file.size, 0);
      const [version] = await tx
        .insert(resourceVersions)
        .values({
          projectId: project.id,
          resourceId: resource!.id,
          number,
          files: input.files,
          totalSize,
          commit: input.commit,
          ref: sharedFilesRef(input.name, input.commit),
          note: input.note,
          inputs,
          publishedBy: ctx.owner.userId,
          publishedByConnection: ctx.connection.id,
          publishedInWork: work.id,
          requestId,
        })
        .returning();
      const base = { projectId: project.id, workId: work.id };
      await noteUse(tx, { ...base, resourceId: resource!.id, version: number, kind: 'published', purpose: null });
      for (const used of inputs) {
        await noteUse(tx, { ...base, resourceId: used.resourceId, version: used.version, kind: 'used', purpose: `${input.name} v${number}` });
      }
      await record('file.published', {
        ...workEventData(work, { userId: ctx.owner.userId, username: ctx.owner.username }),
        ...agentEventData(ctx),
        resourceId: resource!.id,
        name: input.name,
        number,
        files: input.files.length,
        totalSize,
        note: input.note,
        inputs: inputs.map(({ name, version: n }) => ({ name, version: n })),
      });
      const view = toVersionView(version!, {
        publisher: { userId: ctx.owner.userId, username: ctx.owner.username },
        client: ctx.connection.client,
        agentName: ctx.connection.name,
        branch: work.branch,
      });
      const { resourceId: _resourceId, ...versionView } = view;
      const used = await tx
        .select({ version: resourceUses.version, purpose: resourceUses.purpose })
        .from(resourceUses)
        .where(and(eq(resourceUses.workId, work.id), eq(resourceUses.resourceId, resource!.id), eq(resourceUses.kind, 'used')))
        .orderBy(desc(resourceUses.version), asc(resourceUses.firstAt));
      const relied = used[0]?.version;
      const recordedUse =
        relied === undefined
          ? null
          : { version: relied, purposes: used.filter((row) => row.version === relied && row.purpose).map((row) => row.purpose!) };
      return { resource: summaryOf(resource!), version: versionView, recordedUse };
    },
    // A retry from another branch is still the same version.
    { id: requestId, operation: 'file.publish', input: identity }
  );
}

export interface UseInput {
  name: string;
  version: number;
  branch: string;
  kind: Exclude<ResourceUseKind, 'published'>;
  purpose: string | null;
}

export interface UseResult {
  name: string;
  version: number;
  latestVersion: number;
  kind: UseInput['kind'];
  purpose: string | null;
  work: { workId: string; branch: string };
}

/** Records that the agent's work on a branch opened a version, or built something on it. */
export function recordUse(ctx: AgentContext, input: UseInput, requestId?: string): Promise<UseResult> {
  const { branch, ...identity } = input;
  return changeProject(
    ctx.project.id,
    actorOfAgent(ctx),
    async (change) => {
      await assertConnectionActive(change.tx, ctx.connection.id);
      const resource = await resourceByName(change.tx, ctx.project.id, input.name);
      if (!resource) throw resourceNotFound(input.name);
      if (input.version > resource.latestVersion) throw versionNotFound(input.name, input.version, resource.latestVersion);
      const work = await workForAgentAction(change, ctx, branch);
      const fresh = await noteUse(change.tx, {
        projectId: ctx.project.id,
        resourceId: resource.id,
        version: input.version,
        workId: work.id,
        kind: input.kind,
        purpose: input.purpose,
      });
      if (fresh) {
        await change.record(input.kind === 'opened' ? 'file.opened' : 'file.used', {
          ...workEventData(work, { userId: ctx.owner.userId, username: ctx.owner.username }),
          ...agentEventData(ctx),
          resourceId: resource.id,
          name: resource.name,
          version: input.version,
          purpose: input.purpose,
        });
      }
      return {
        name: resource.name,
        version: input.version,
        latestVersion: resource.latestVersion,
        kind: input.kind,
        purpose: input.purpose,
        work: { workId: work.id, branch: work.branch },
      };
    },
    requestId ? { id: requestId, operation: 'file.use', input: identity } : undefined
  );
}

/** A version of the named resource, the latest when `version` is null. */
export async function resourceVersion(
  projectId: string,
  name: string,
  version: number | null
): Promise<{ resource: ResourceSummary; version: VersionView }> {
  const resource = await resourceByName(db, projectId, name);
  if (!resource) throw resourceNotFound(name);
  const number = version ?? resource.latestVersion;
  if (number > resource.latestVersion) throw versionNotFound(name, number, resource.latestVersion);
  const [view] = await versionViews(db, and(eq(resourceVersions.resourceId, resource.id), eq(resourceVersions.number, number)));
  if (!view) throw versionNotFound(name, number, resource.latestVersion);
  const { resourceId: _resourceId, ...rest } = view;
  return { resource: summaryOf(resource), version: rest };
}

/** The uses recorded for a work, newest version first per resource. */
export async function usesOfWork(workId: string): Promise<Map<string, WorkUse>> {
  const uses = await usesWhere(eq(resourceUses.workId, workId));
  return new Map(uses.map(({ resourceId, use }) => [resourceId, use]));
}

async function usesWhere(where: SQL): Promise<Array<{ resourceId: string; use: WorkUse }>> {
  const rows = await db
    .select({
      use: resourceUses,
      branch: projectWorks.branch,
      endedAt: projectWorks.endedAt,
      connectionId: agentConnections.id,
      client: agentConnections.client,
      agentName: agentConnections.name,
      ownerId: users.id,
      ownerName: users.username,
    })
    .from(resourceUses)
    .innerJoin(projectWorks, eq(projectWorks.id, resourceUses.workId))
    .innerJoin(agentConnections, eq(agentConnections.id, projectWorks.connectionId))
    .innerJoin(users, eq(users.id, agentConnections.userId))
    .where(where)
    .orderBy(desc(resourceUses.lastAt))
    .limit(USES_LISTED);
  const grouped = new Map<string, { resourceId: string; use: WorkUse }>();
  for (const row of rows) {
    const key = `${row.use.resourceId} ${row.use.workId}`;
    let entry = grouped.get(key);
    if (!entry) {
      entry = {
        resourceId: row.use.resourceId,
        use: {
          work: { workId: row.use.workId, branch: row.branch, endedAt: row.endedAt },
          owner: { userId: row.ownerId, username: row.ownerName },
          agent: { connectionId: row.connectionId, client: row.client, name: row.agentName },
          opened: [],
          used: [],
          published: [],
          newest: 0,
          reliesOn: 0,
          lastAt: row.use.lastAt,
        },
      };
      grouped.set(key, entry);
    }
    const { use } = entry;
    const { version, kind, purpose } = row.use;
    if (kind === 'opened' && !use.opened.includes(version)) use.opened.push(version);
    if (kind === 'published' && !use.published.includes(version)) use.published.push(version);
    if (kind === 'used' && purpose) use.used.push({ version, purpose });
    use.newest = Math.max(use.newest, version);
  }
  for (const { use } of grouped.values()) {
    use.opened.sort((a, b) => b - a);
    use.published.sort((a, b) => b - a);
    use.used.sort((a, b) => b.version - a.version);
    use.reliesOn = use.used[0]?.version ?? use.newest;
  }
  return [...grouped.values()];
}

/** Every resource of the project with its recent versions and who took which, for the web. */
export async function projectFiles(projectId: string): Promise<ResourceView[]> {
  const creator = { userId: users.id, username: users.username };
  const rows = await db
    .select({ resource: sharedResources, creator })
    .from(sharedResources)
    .leftJoin(users, eq(users.id, sharedResources.createdBy))
    .where(eq(sharedResources.projectId, projectId))
    .orderBy(desc(sharedResources.updatedAt), asc(sharedResources.name));
  if (rows.length === 0) return [];
  const versions = await versionViews(
    db,
    and(
      eq(resourceVersions.projectId, projectId),
      sql`${resourceVersions.number} > ${sharedResources.latestVersion} - ${VERSIONS_LISTED}`
    )
  );
  const uses = await usesWhere(eq(resourceUses.projectId, projectId));
  return rows.map(({ resource, creator: by }) => ({
    ...summaryOf(resource),
    createdBy: by?.userId ? by : null,
    createdAt: resource.createdAt,
    updatedAt: resource.updatedAt,
    versions: versions.filter((v) => v.resourceId === resource.id).map(({ resourceId: _id, ...view }) => view),
    uses: uses.filter((entry) => entry.resourceId === resource.id).map((entry) => entry.use),
  }));
}

export interface ResourceListing {
  name: string;
  description: string | null;
  latestVersion: number;
  files: number;
  totalSize: number;
  note: string | null;
  publishedBy: string | null;
  publishedAt: Date;
  /** What the agent's work on the branch took, when a branch was named. */
  yours: { opened: number[]; used: Array<{ version: number; purpose: string }>; published: number[] } | null;
}

/**
 * The project's shared files with their latest versions, most recently
 * published first; with a branch, what the agent's open work there took.
 */
export async function listFilesForAgent(ctx: AgentContext, branch: string | null): Promise<ResourceListing[]> {
  const rows = await db
    .select({ resource: sharedResources, version: resourceVersions, publisher })
    .from(sharedResources)
    .innerJoin(
      resourceVersions,
      and(eq(resourceVersions.resourceId, sharedResources.id), eq(resourceVersions.number, sharedResources.latestVersion))
    )
    .leftJoin(users, eq(users.id, resourceVersions.publishedBy))
    .where(eq(sharedResources.projectId, ctx.project.id))
    .orderBy(desc(sharedResources.updatedAt), asc(sharedResources.name));
  const work = branch ? await openWorkOn(db, ctx.connection.id, branch) : null;
  const uses = work ? await usesOfWork(work.id) : new Map<string, WorkUse>();
  return rows.map(({ resource, version, publisher: by }) => {
    const use = uses.get(resource.id);
    return {
      name: resource.name,
      description: resource.description,
      latestVersion: resource.latestVersion,
      files: version.files.length,
      totalSize: version.totalSize,
      note: version.note,
      publishedBy: by?.username ?? null,
      publishedAt: version.createdAt,
      yours: use ? { opened: use.opened, used: use.used, published: use.published } : work ? { opened: [], used: [], published: [] } : null,
    };
  });
}

/** Names and latest versions of resources, by id; for turning events into text. */
export async function resourceNames(ids: readonly string[]): Promise<Map<string, { name: string; latestVersion: number }>> {
  if (ids.length === 0) return new Map();
  const rows = await db
    .select({ id: sharedResources.id, name: sharedResources.name, latestVersion: sharedResources.latestVersion })
    .from(sharedResources)
    .where(inArray(sharedResources.id, [...ids]));
  return new Map(rows.map((row) => [row.id, { name: row.name, latestVersion: row.latestVersion }]));
}

/** The project's resources for a briefing, most recently published first, with what `workId` took. */
export async function briefingFiles(projectId: string, workId: string): Promise<Array<FileLine & { resourceId: string }>> {
  const rows = await db
    .select({
      id: sharedResources.id,
      name: sharedResources.name,
      description: sharedResources.description,
      latestVersion: sharedResources.latestVersion,
      files: sql<number>`jsonb_array_length(${resourceVersions.files})`,
    })
    .from(sharedResources)
    .innerJoin(
      resourceVersions,
      and(eq(resourceVersions.resourceId, sharedResources.id), eq(resourceVersions.number, sharedResources.latestVersion))
    )
    .where(eq(sharedResources.projectId, projectId))
    .orderBy(desc(sharedResources.updatedAt), asc(sharedResources.name));
  const uses = await usesOfWork(workId);
  return rows.map((row) => ({
    resourceId: row.id,
    name: row.name,
    latestVersion: row.latestVersion,
    files: Number(row.files),
    description: row.description,
    yours: uses.get(row.id)?.reliesOn ?? null,
  }));
}
