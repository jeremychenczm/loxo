import { and, asc, eq, inArray, ne, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { db, type Executor, type Tx } from '../../db/client';
import { REPOSITORY_ROLES, users, type InvitableRole, type RepositoryRole } from '../../db/schema';
import { badRequest, conflict, forbidden, HttpError } from '../../http/errors';
import { atLeast, below, isGrantableRole } from '../access/roles';
import { changeProject, projectNotFound, type ProjectChange } from './ledger';
import { PROJECT_ACTIONS, type ProjectAction } from './policy';
import { agentConnections, projectMembers } from './schema';
import { endOpenWorks } from './work-events';

/**
 * Members of a project, under the same rules as repository members: a member
 * manages only people below their own role and grants only roles below it.
 * Nobody changes their own role, and the owner cannot leave. Removing or
 * losing a member revokes that person's agent connections to the project.
 */

export interface MemberView {
  userId: string;
  username: string;
  role: RepositoryRole;
  addedBy: { userId: string; username: string } | null;
  createdAt: Date;
}

const adder = alias(users, 'adder');

export const memberNotFound = () => new HttpError(404, 'member_not_found', 'Member not found');
const roleTooHigh = (message: string) => new HttpError(403, 'role_too_high', message);

export function parseGrantableRole(value: unknown): InvitableRole {
  if (!isGrantableRole(value)) {
    throw badRequest('invalid_role', 'Role must be one of: read, write, maintain, admin');
  }
  return value;
}

/** Refuses a role above what the actor may hand out. */
export function assertMayGrant(actorRole: RepositoryRole, role: InvitableRole): void {
  if (!below(role, actorRole)) throw roleTooHigh(`You can grant only roles below your own (${actorRole})`);
}

export async function memberRole(projectId: string, userId: string, ex: Executor = db): Promise<RepositoryRole | null> {
  const [row] = await ex
    .select({ role: projectMembers.role })
    .from(projectMembers)
    .where(and(eq(projectMembers.projectId, projectId), eq(projectMembers.userId, userId)))
    .limit(1);
  return row?.role ?? null;
}

function byStanding(a: MemberView, b: MemberView): number {
  const rank = REPOSITORY_ROLES.indexOf(b.role) - REPOSITORY_ROLES.indexOf(a.role);
  if (rank !== 0) return rank;
  return a.username < b.username ? -1 : a.username > b.username ? 1 : 0;
}

async function memberViews(projectId: string, userId: string | null, ex: Executor): Promise<MemberView[]> {
  const rows = await ex
    .select({
      userId: projectMembers.userId,
      username: users.username,
      role: projectMembers.role,
      adderId: adder.id,
      adderName: adder.username,
      createdAt: projectMembers.createdAt,
    })
    .from(projectMembers)
    .innerJoin(users, eq(users.id, projectMembers.userId))
    .leftJoin(adder, eq(adder.id, projectMembers.addedBy))
    .where(and(eq(projectMembers.projectId, projectId), userId ? eq(projectMembers.userId, userId) : undefined));
  return rows
    .map(({ adderId, adderName, ...member }) => ({
      ...member,
      addedBy: adderId && adderName ? { userId: adderId, username: adderName } : null,
    }))
    .sort(byStanding);
}

/** Owner first, then by role from highest, then by username. */
export function listMembers(projectId: string): Promise<MemberView[]> {
  return memberViews(projectId, null, db);
}

/** Locks the given members' rows in a fixed order, so a concurrent change to the actor is seen first. */
async function lockRoles(tx: Tx, projectId: string, userIds: string[]): Promise<Map<string, RepositoryRole>> {
  const rows = await tx
    .select({ userId: projectMembers.userId, role: projectMembers.role })
    .from(projectMembers)
    .where(and(eq(projectMembers.projectId, projectId), inArray(projectMembers.userId, userIds)))
    .orderBy(asc(projectMembers.userId))
    .for('update');
  return new Map(rows.map((row) => [row.userId, row.role]));
}

function assertManager(roles: Map<string, RepositoryRole>, actorId: string): RepositoryRole {
  const role = roles.get(actorId);
  if (!role) throw projectNotFound();
  if (!atLeast(role, PROJECT_ACTIONS.manage_members)) throw forbidden(`A ${role} member cannot manage members here`);
  return role;
}

function assertMayManage(roles: Map<string, RepositoryRole>, actorRole: RepositoryRole, targetId: string): void {
  const targetRole = roles.get(targetId);
  if (!targetRole) throw memberNotFound();
  if (!below(targetRole, actorRole)) {
    throw roleTooHigh(`You can change or remove only members below your own role (${actorRole})`);
  }
}

/** Reads the actor's role under a shared lock, for changes that depend on it but touch no member row. */
export async function lockManagerRole(tx: Tx, projectId: string, actorId: string): Promise<RepositoryRole> {
  const [row] = await tx
    .select({ role: projectMembers.role })
    .from(projectMembers)
    .where(and(eq(projectMembers.projectId, projectId), eq(projectMembers.userId, actorId)))
    .for('share');
  return assertManager(new Map(row ? [[actorId, row.role]] : []), actorId);
}

/**
 * Checks the actor's role again inside a project change, after the project
 * lock: a demotion or removal that committed after the request was let in is
 * seen here.
 */
export async function lockRoleFor(tx: Tx, projectId: string, actorId: string, action: ProjectAction): Promise<RepositoryRole> {
  const [row] = await tx
    .select({ role: projectMembers.role })
    .from(projectMembers)
    .where(and(eq(projectMembers.projectId, projectId), eq(projectMembers.userId, actorId)))
    .for('share');
  if (!row) throw projectNotFound();
  if (!atLeast(row.role, PROJECT_ACTIONS[action])) {
    throw forbidden(`A ${row.role} member cannot do this here; it needs ${PROJECT_ACTIONS[action]}`);
  }
  return row.role;
}

async function usernameOf(tx: Tx, userId: string): Promise<string> {
  const [row] = await tx.select({ username: users.username }).from(users).where(eq(users.id, userId));
  return row?.username ?? '';
}

/** Deletes the membership and revokes the person's connections, ending their open works; records each. */
async function dropMember(
  change: ProjectChange,
  userId: string,
  revokedBy: string,
  departure: 'member.removed' | 'member.left'
): Promise<void> {
  const { tx, project, record } = change;
  const username = await usernameOf(tx, userId);
  await tx
    .delete(projectMembers)
    .where(and(eq(projectMembers.projectId, project.id), eq(projectMembers.userId, userId)));
  await record(departure, { userId, username });
  const revoked = await tx
    .update(agentConnections)
    .set({ status: 'revoked', revokedAt: sql`now()`, revokedBy, updatedAt: sql`now()` })
    .where(
      and(
        eq(agentConnections.projectId, project.id),
        eq(agentConnections.userId, userId),
        ne(agentConnections.status, 'revoked')
      )
    )
    .returning({ id: agentConnections.id, client: agentConnections.client, name: agentConnections.name });
  const reason = departure === 'member.removed' ? 'member_removed' : 'member_left';
  for (const { id, client, name } of revoked.sort((a, b) => (a.id < b.id ? -1 : 1))) {
    await record('connection.revoked', { connectionId: id, client, name, owner: { userId, username }, reason });
  }
  await endOpenWorks(change, revoked.map(({ id }) => id), { userId, username }, revokedBy, reason);
}

export async function changeMemberRole(
  projectId: string,
  actorId: string,
  targetId: string,
  role: InvitableRole
): Promise<MemberView> {
  if (targetId === actorId) throw new HttpError(403, 'cannot_change_self', 'You cannot change your own role');
  return changeProject(projectId, { userId: actorId }, async ({ tx, record }) => {
    const roles = await lockRoles(tx, projectId, [actorId, targetId]);
    const actorRole = assertManager(roles, actorId);
    assertMayManage(roles, actorRole, targetId);
    assertMayGrant(actorRole, role);
    const from = roles.get(targetId)!;
    await tx
      .update(projectMembers)
      .set({ role, updatedAt: sql`now()` })
      .where(and(eq(projectMembers.projectId, projectId), eq(projectMembers.userId, targetId)));
    const [member] = await memberViews(projectId, targetId, tx);
    if (from !== role) await record('member.role_changed', { userId: targetId, username: member!.username, from, to: role });
    return member!;
  });
}

export async function removeMember(projectId: string, actorId: string, targetId: string): Promise<void> {
  if (targetId === actorId) throw badRequest('use_leave', 'Leave the project instead of removing yourself');
  await changeProject(projectId, { userId: actorId }, async (change) => {
    const roles = await lockRoles(change.tx, projectId, [actorId, targetId]);
    const actorRole = assertManager(roles, actorId);
    assertMayManage(roles, actorRole, targetId);
    await dropMember(change, targetId, actorId, 'member.removed');
  });
}

export async function leaveProject(projectId: string, actorId: string): Promise<void> {
  await changeProject(projectId, { userId: actorId }, async (change) => {
    const roles = await lockRoles(change.tx, projectId, [actorId]);
    const role = roles.get(actorId);
    if (!role) throw projectNotFound();
    if (role === 'owner') throw conflict('owner_cannot_leave', 'The owner cannot leave their own project');
    await dropMember(change, actorId, actorId, 'member.left');
  });
}
