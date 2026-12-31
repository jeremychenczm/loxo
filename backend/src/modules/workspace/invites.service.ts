import { randomBytes } from 'node:crypto';
import { and, desc, eq, gt, isNull, sql } from 'drizzle-orm';
import { db } from '../../db/client';
import { users, type InvitableRole, type RepositoryRole } from '../../db/schema';
import { badRequest, HttpError } from '../../http/errors';
import { changeProject } from './ledger';
import { assertMayGrant, lockManagerRole } from './members.service';
import { hashSecret } from './secrets';
import { projectInvites, projectMembers, projects } from './schema';

/**
 * Invite links to a project, with the same lifetimes and rules as repository
 * invites. Only the token's hash is stored. Accepting and revoking both lock
 * the invite row, so an accept that commits after a revoke has seen it.
 */

const INVITE_LIFETIMES_DAYS = [1, 7, 30] as const;
export type InviteLifetimeDays = (typeof INVITE_LIFETIMES_DAYS)[number];
const DEFAULT_INVITE_LIFETIME_DAYS: InviteLifetimeDays = 7;
const MAX_TOKEN_LENGTH = 200;

export interface InviteView {
  id: string;
  role: InvitableRole;
  createdBy: { userId: string; username: string };
  expiresAt: Date;
  createdAt: Date;
}

export interface InvitePreview {
  project: { id: string; name: string; repository: string };
  invitedBy: { username: string };
  role: InvitableRole;
  expiresAt: Date;
}

export interface AcceptedInvite {
  projectId: string;
  /** The caller's role after accepting; an existing member keeps theirs. */
  role: RepositoryRole;
  alreadyMember: boolean;
}

export const inviteNotFound = () => new HttpError(404, 'invite_not_found', 'This invitation link does not exist');

export function parseInviteLifetime(value: unknown): InviteLifetimeDays {
  if (value === undefined) return DEFAULT_INVITE_LIFETIME_DAYS;
  if (!(INVITE_LIFETIMES_DAYS as readonly unknown[]).includes(value)) {
    throw badRequest('invalid_input', 'expiresInDays must be 1, 7 or 30');
  }
  return value as InviteLifetimeDays;
}

/** Revocation wins over expiry. */
function assertUsable(invite: { revokedAt: Date | null }, expired: boolean): void {
  if (invite.revokedAt) throw new HttpError(410, 'invite_revoked', 'This invitation link has been revoked');
  if (expired) throw new HttpError(410, 'invite_expired', 'This invitation link has expired');
}

function hashOf(token: string): string | null {
  return token.length > 0 && token.length <= MAX_TOKEN_LENGTH ? hashSecret(token) : null;
}

const isExpired = sql<boolean>`${projectInvites.expiresAt} <= now()`;

const inviteColumns = {
  id: projectInvites.id,
  role: projectInvites.role,
  creatorId: users.id,
  creatorName: users.username,
  expiresAt: projectInvites.expiresAt,
  createdAt: projectInvites.createdAt,
};

type InviteRow = { id: string; role: InvitableRole; creatorId: string; creatorName: string; expiresAt: Date; createdAt: Date };

function toView(row: InviteRow): InviteView {
  return {
    id: row.id,
    role: row.role,
    createdBy: { userId: row.creatorId, username: row.creatorName },
    expiresAt: row.expiresAt,
    createdAt: row.createdAt,
  };
}

/** Links that still work, newest first. */
export async function listInvites(projectId: string): Promise<InviteView[]> {
  const rows = await db
    .select(inviteColumns)
    .from(projectInvites)
    .innerJoin(users, eq(users.id, projectInvites.createdBy))
    .where(
      and(
        eq(projectInvites.projectId, projectId),
        isNull(projectInvites.revokedAt),
        gt(projectInvites.expiresAt, sql`now()`)
      )
    )
    .orderBy(desc(projectInvites.createdAt), desc(projectInvites.id));
  return rows.map(toView);
}

export async function createInvite(
  projectId: string,
  actorId: string,
  role: InvitableRole,
  lifetimeDays: InviteLifetimeDays
): Promise<{ invite: InviteView; token: string }> {
  const token = randomBytes(32).toString('base64url');
  const id = await changeProject(projectId, { userId: actorId }, async ({ tx, record }) => {
    const actorRole = await lockManagerRole(tx, projectId, actorId);
    assertMayGrant(actorRole, role);
    const [created] = await tx
      .insert(projectInvites)
      .values({
        projectId,
        tokenHash: hashSecret(token),
        role,
        createdBy: actorId,
        expiresAt: sql`now() + make_interval(days => ${lifetimeDays}::int)`,
      })
      .returning({ id: projectInvites.id, expiresAt: projectInvites.expiresAt });
    await record('invite.created', { inviteId: created!.id, role, expiresAt: created!.expiresAt });
    return created!.id;
  });
  const [row] = await db
    .select(inviteColumns)
    .from(projectInvites)
    .innerJoin(users, eq(users.id, projectInvites.createdBy))
    .where(eq(projectInvites.id, id));
  return { invite: toView(row!), token };
}

export async function revokeInvite(projectId: string, actorId: string, inviteId: string): Promise<void> {
  await changeProject(projectId, { userId: actorId }, async ({ tx, record }) => {
    const [invite] = await tx
      .select({ id: projectInvites.id, role: projectInvites.role, revokedAt: projectInvites.revokedAt })
      .from(projectInvites)
      .where(and(eq(projectInvites.id, inviteId), eq(projectInvites.projectId, projectId)))
      .for('update');
    if (!invite || invite.revokedAt) throw inviteNotFound();
    await tx.update(projectInvites).set({ revokedAt: sql`now()` }).where(eq(projectInvites.id, inviteId));
    await record('invite.revoked', { inviteId, role: invite.role });
  });
}

/** Whether a token names a project link that still works; sign-up on an invite-only server accepts one. */
export async function isProjectInviteUsable(token: string): Promise<boolean> {
  const tokenHash = hashOf(token);
  if (!tokenHash) return false;
  const [row] = await db
    .select({ id: projectInvites.id })
    .from(projectInvites)
    .where(and(eq(projectInvites.tokenHash, tokenHash), isNull(projectInvites.revokedAt), gt(projectInvites.expiresAt, sql`now()`)))
    .limit(1);
  return Boolean(row);
}

/** What the person opening a link sees before signing in. */
export async function previewInvite(token: string): Promise<InvitePreview> {
  const tokenHash = hashOf(token);
  if (!tokenHash) throw inviteNotFound();
  const [row] = await db
    .select({ invite: projectInvites, expired: isExpired, project: projects, inviter: users.username })
    .from(projectInvites)
    .innerJoin(projects, eq(projects.id, projectInvites.projectId))
    .innerJoin(users, eq(users.id, projectInvites.createdBy))
    .where(eq(projectInvites.tokenHash, tokenHash))
    .limit(1);
  if (!row) throw inviteNotFound();
  assertUsable(row.invite, row.expired);
  return {
    project: { id: row.project.id, name: row.project.name, repository: row.project.repository },
    invitedBy: { username: row.inviter },
    role: row.invite.role,
    expiresAt: row.invite.expiresAt,
  };
}

/** Adds the caller with the link's role; an existing member keeps theirs. The link stays usable for others. */
export async function acceptInvite(token: string, userId: string): Promise<AcceptedInvite> {
  const tokenHash = hashOf(token);
  if (!tokenHash) throw inviteNotFound();
  // The project lock comes before the invite's, as in every project change.
  const [located] = await db
    .select({ projectId: projectInvites.projectId })
    .from(projectInvites)
    .where(eq(projectInvites.tokenHash, tokenHash));
  if (!located) throw inviteNotFound();

  return changeProject(located.projectId, { userId }, async ({ tx, project, record }) => {
    const [row] = await tx
      .select({ invite: projectInvites, expired: isExpired })
      .from(projectInvites)
      .where(eq(projectInvites.tokenHash, tokenHash))
      .for('update');
    if (!row) throw inviteNotFound();
    assertUsable(row.invite, row.expired);
    const { role, createdBy } = row.invite;

    const [added] = await tx
      .insert(projectMembers)
      .values({ projectId: project.id, userId, role, addedBy: createdBy })
      .onConflictDoNothing({ target: [projectMembers.projectId, projectMembers.userId] })
      .returning({ role: projectMembers.role });
    if (added) {
      const [joined] = await tx.select({ username: users.username }).from(users).where(eq(users.id, userId));
      await record('member.joined', { userId, username: joined?.username ?? '', role: added.role, inviteId: row.invite.id });
      return { projectId: project.id, role: added.role, alreadyMember: false };
    }

    const [existing] = await tx
      .select({ role: projectMembers.role })
      .from(projectMembers)
      .where(and(eq(projectMembers.projectId, project.id), eq(projectMembers.userId, userId)));
    return { projectId: project.id, role: existing!.role, alreadyMember: true };
  });
}
