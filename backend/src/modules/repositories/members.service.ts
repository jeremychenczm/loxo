import { and, asc, eq, inArray } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { db, type Executor, type Tx } from '../../db/client';
import {
  REPOSITORY_ROLES,
  repositoryMembers,
  users,
  type InvitableRole,
  type RepositoryRole,
} from '../../db/schema';
import { badRequest, conflict, forbidden, HttpError, notFound } from '../../http/errors';
import { noteMembershipChanged } from '../access/access.service';
import { REPOSITORY_ACTIONS } from '../access/policy';
import { atLeast, below, isGrantableRole } from '../access/roles';

/**
 * Members of a repository. A member manages only people below their own role
 * and grants only roles below it: an admin up to maintain, the owner up to
 * admin. Nobody changes their own role, and the owner cannot leave.
 */

export interface MemberView {
  userId: string;
  username: string;
  role: RepositoryRole;
  addedBy: { userId: string; username: string } | null;
  createdAt: Date;
}

const adder = alias(users, 'adder');

const managers = REPOSITORY_ACTIONS.manage_members;
const MANAGER_ROLE: RepositoryRole = 'role' in managers ? managers.role : 'owner';

export const memberNotFound = () => new HttpError(404, 'member_not_found', 'Member not found');
export const roleTooHigh = (message: string) => new HttpError(403, 'role_too_high', message);

export function parseGrantableRole(value: unknown): InvitableRole {
  if (!isGrantableRole(value)) {
    throw badRequest('invalid_role', 'Role must be one of: read, write, maintain, admin');
  }
  return value;
}

/** Refuses a role above what the actor may hand out. */
export function assertMayGrant(actorRole: RepositoryRole, role: InvitableRole): void {
  if (!below(role, actorRole)) {
    throw roleTooHigh(`You can grant only roles below your own (${actorRole})`);
  }
}

function byStanding(a: MemberView, b: MemberView): number {
  const rank = REPOSITORY_ROLES.indexOf(b.role) - REPOSITORY_ROLES.indexOf(a.role);
  if (rank !== 0) return rank;
  return a.username < b.username ? -1 : a.username > b.username ? 1 : 0;
}

async function memberViews(repositoryId: string, userId: string | null, ex: Executor): Promise<MemberView[]> {
  const rows = await ex
    .select({
      userId: repositoryMembers.userId,
      username: users.username,
      role: repositoryMembers.role,
      adderId: adder.id,
      adderName: adder.username,
      createdAt: repositoryMembers.createdAt,
    })
    .from(repositoryMembers)
    .innerJoin(users, eq(users.id, repositoryMembers.userId))
    .leftJoin(adder, eq(adder.id, repositoryMembers.addedBy))
    .where(
      and(
        eq(repositoryMembers.repositoryId, repositoryId),
        userId ? eq(repositoryMembers.userId, userId) : undefined
      )
    );
  return rows
    .map(({ adderId, adderName, ...member }) => ({
      ...member,
      addedBy: adderId && adderName ? { userId: adderId, username: adderName } : null,
    }))
    .sort(byStanding);
}

/** Owner first, then by role from highest, then by username. */
export function listMembers(repositoryId: string): Promise<MemberView[]> {
  return memberViews(repositoryId, null, db);
}

/**
 * Locks the given members' rows in a fixed order and returns their roles.
 * The actor's own role is read under the same lock, so a concurrent demotion
 * or removal of the actor is seen before anything changes.
 */
async function lockRoles(tx: Tx, repositoryId: string, userIds: string[]): Promise<Map<string, RepositoryRole>> {
  const rows = await tx
    .select({ userId: repositoryMembers.userId, role: repositoryMembers.role })
    .from(repositoryMembers)
    .where(and(eq(repositoryMembers.repositoryId, repositoryId), inArray(repositoryMembers.userId, userIds)))
    .orderBy(asc(repositoryMembers.userId))
    .for('update');
  return new Map(rows.map((row) => [row.userId, row.role]));
}

/** The actor's current role, still enough to manage members. */
function assertManager(roles: Map<string, RepositoryRole>, actorId: string): RepositoryRole {
  const role = roles.get(actorId);
  if (!role) throw notFound('Repository not found');
  if (!atLeast(role, MANAGER_ROLE)) throw forbidden(`A ${role} member cannot manage members here`);
  return role;
}

/** The target's current role, which must sit below the actor's. */
function assertMayManage(roles: Map<string, RepositoryRole>, actorRole: RepositoryRole, targetId: string): void {
  const targetRole = roles.get(targetId);
  if (!targetRole) throw memberNotFound();
  if (!below(targetRole, actorRole)) {
    throw roleTooHigh(`You can change or remove only members below your own role (${actorRole})`);
  }
}

export async function changeMemberRole(
  repositoryId: string,
  actorId: string,
  targetId: string,
  role: InvitableRole
): Promise<MemberView> {
  if (targetId === actorId) throw new HttpError(403, 'cannot_change_self', 'You cannot change your own role');
  return db.transaction(async (tx) => {
    const roles = await lockRoles(tx, repositoryId, [actorId, targetId]);
    const actorRole = assertManager(roles, actorId);
    assertMayManage(roles, actorRole, targetId);
    assertMayGrant(actorRole, role);
    await tx
      .update(repositoryMembers)
      .set({ role, updatedAt: new Date() })
      .where(and(eq(repositoryMembers.repositoryId, repositoryId), eq(repositoryMembers.userId, targetId)));
    const [member] = await memberViews(repositoryId, targetId, tx);
    return member!;
  });
}

export async function removeMember(repositoryId: string, actorId: string, targetId: string): Promise<void> {
  if (targetId === actorId) throw badRequest('use_leave', 'Leave the repository instead of removing yourself');
  await db.transaction(async (tx) => {
    const roles = await lockRoles(tx, repositoryId, [actorId, targetId]);
    const actorRole = assertManager(roles, actorId);
    assertMayManage(roles, actorRole, targetId);
    await tx
      .delete(repositoryMembers)
      .where(and(eq(repositoryMembers.repositoryId, repositoryId), eq(repositoryMembers.userId, targetId)));
  });
  noteMembershipChanged();
}

export async function leaveRepository(repositoryId: string, actorId: string): Promise<void> {
  await db.transaction(async (tx) => {
    const roles = await lockRoles(tx, repositoryId, [actorId]);
    const role = roles.get(actorId);
    if (!role) throw notFound('Repository not found');
    if (role === 'owner') throw conflict('owner_cannot_leave', 'The owner cannot leave their own repository');
    await tx
      .delete(repositoryMembers)
      .where(and(eq(repositoryMembers.repositoryId, repositoryId), eq(repositoryMembers.userId, actorId)));
  });
  noteMembershipChanged();
}

/** Reads the actor's role under a shared lock, for changes that depend on it but touch no member row. */
export async function lockActorRole(tx: Tx, repositoryId: string, actorId: string): Promise<RepositoryRole> {
  const [row] = await tx
    .select({ role: repositoryMembers.role })
    .from(repositoryMembers)
    .where(and(eq(repositoryMembers.repositoryId, repositoryId), eq(repositoryMembers.userId, actorId)))
    .for('share');
  return assertManager(new Map(row ? [[actorId, row.role]] : []), actorId);
}
