import { parseGithubRepository } from '@swarmdev/shared';
import { and, asc, eq, sql } from 'drizzle-orm';
import { db } from '../../db/client';
import type { RepositoryRole } from '../../db/schema';
import { badRequest, conflict } from '../../http/errors';
import { assertVersion, changeProject, recordFirstEvent, type Actor } from './ledger';
import { projectMembers, projects, projectWorks, type Project } from './schema';

const MAX_NAME_LENGTH = 80;

export interface ProjectView {
  id: string;
  name: string;
  /** `owner/name` on github.com. */
  repository: string;
  /** The caller's role. */
  role: RepositoryRole;
  /** Name it as baseVersion when changing the project. */
  version: number;
  createdAt: Date;
}

export interface ProjectInput {
  name: string;
  repository: string;
  repositoryKey: string;
}

export function toProjectView(project: Project, role: RepositoryRole): ProjectView {
  return {
    id: project.id,
    name: project.name,
    repository: project.repository,
    role,
    version: project.version,
    createdAt: project.createdAt,
  };
}

function parseName(value: unknown, fallback?: string): string {
  if (value !== undefined && typeof value !== 'string') throw badRequest('invalid_input', 'name must be text');
  const name = (value ?? '').trim() || fallback;
  if (!name) throw badRequest('invalid_input', 'name must not be empty');
  if (name.length > MAX_NAME_LENGTH) {
    throw badRequest('invalid_input', `The name can be at most ${MAX_NAME_LENGTH} characters`);
  }
  return name;
}

/** Validates a new project; the name defaults to the repository's own name. */
export function parseProjectInput(body: Record<string, unknown>): ProjectInput {
  const repository = typeof body.repository === 'string' ? parseGithubRepository(body.repository) : null;
  if (!repository) {
    throw badRequest('invalid_repository', 'Name a GitHub repository as owner/name or https://github.com/owner/name');
  }
  return { name: parseName(body.name, repository.name), repository: repository.slug, repositoryKey: repository.key };
}

export function parseProjectName(value: unknown): string {
  return parseName(value);
}

/** Creates the project with its creator as owner. One project per GitHub repository on a server. */
export async function createProject(actorId: string, input: ProjectInput): Promise<ProjectView> {
  return db.transaction(async (tx) => {
    const [project] = await tx
      .insert(projects)
      .values({ ...input, createdBy: actorId })
      .onConflictDoNothing({ target: projects.repositoryKey })
      .returning();
    if (!project) {
      throw conflict('project_exists', `This server already has a project for ${input.repository}`);
    }
    await tx.insert(projectMembers).values({ projectId: project.id, userId: actorId, role: 'owner', addedBy: actorId });
    await recordFirstEvent(tx, project.id, { userId: actorId }, { name: project.name, repository: project.repository });
    return toProjectView(project, 'owner');
  });
}

/** Renames the project if it is still at `baseVersion`; the same name changes nothing. */
export async function renameProject(
  projectId: string,
  actor: Actor,
  actorRole: RepositoryRole,
  input: { name: string; baseVersion: number },
  requestId?: string
): Promise<ProjectView> {
  return changeProject(
    projectId,
    actor,
    async ({ tx, project, record }) => {
      assertVersion(project.version, input.baseVersion, 'project');
      if (input.name === project.name) return toProjectView(project, actorRole);
      const [renamed] = await tx
        .update(projects)
        .set({ name: input.name, version: sql`${projects.version} + 1`, updatedAt: sql`now()` })
        .where(eq(projects.id, projectId))
        .returning();
      await record('project.renamed', { from: project.name, to: input.name, version: renamed!.version });
      return toProjectView(renamed!, actorRole);
    },
    requestId ? { id: requestId, operation: 'project.rename', input } : undefined
  );
}

export interface ProjectListItem extends ProjectView {
  /** Works that have not ended, for the sidebar. */
  openWorks: number;
}

/** Projects the person belongs to, in any role, by name. */
export async function listProjects(actorId: string): Promise<ProjectListItem[]> {
  const rows = await db
    .select({
      project: projects,
      role: projectMembers.role,
      openWorks: sql<number>`(select count(*)::int from ${projectWorks} where ${projectWorks.projectId} = ${projects.id} and ${projectWorks.endedAt} is null)`,
    })
    .from(projects)
    .innerJoin(projectMembers, and(eq(projectMembers.projectId, projects.id), eq(projectMembers.userId, actorId)))
    .orderBy(asc(projects.name), asc(projects.id));
  return rows.map((row) => ({ ...toProjectView(row.project, row.role), openWorks: Number(row.openWorks) }));
}

export async function deleteProject(projectId: string): Promise<void> {
  await db.delete(projects).where(eq(projects.id, projectId));
}
