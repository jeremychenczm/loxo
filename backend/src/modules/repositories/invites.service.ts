import { createHash, randomBytes } from 'node:crypto';
import { and, desc, eq, gt, isNull, sql } from 'drizzle-orm';
import { db } from '../../db/client';
import {
  repositories,
  repositoryInvites,
  repositoryMembers,
  users,
  type InvitableRole,
  type RepositoryInvite,
  type RepositoryRole,
} from '../../db/schema';
import { badRequest, HttpError } from '../../http/errors';
import { assertMayGrant, lockActorRole } from './members.service';

/**
 * Invite links. The link carries a random token; only its hash is stored, so
 * the plaintext is shown once, when the link is created. A link adds anyone
 * who opens it with its role until it expires or is revoked. Accepting and
 * revoking both lock the invite row, so an accept that commits after a revoke
 * has necessarily seen it.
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
  repository: { id: string; name: string };
  owner: { username: string };
  role: InvitableRole;
  expiresAt: Date;
}

export interface AcceptedInvite {
  repositoryId: string;
  /** The caller's role after accepting; an existing member keeps theirs. */
  role: RepositoryRole;
  alreadyMember: boolean;
}

export function hashInviteToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export const inviteNotFound = () => new HttpError(404, 'invite_not_found', 'This invitation link does not exist');

export function parseInviteLifetime(value: unknown): InviteLifetimeDays {
  if (value === undefined) return DEFAULT_INVITE_LIFETIME_DAYS;
  if (!(INVITE_LIFETIMES_DAYS as readonly unknown[]).includes(value)) {
    throw badRequest('invalid_input', 'expiresInDays must be 1, 7 or 30');
  }
  return value as InviteLifetimeDays;
}

/** Why a link can no longer be used; revocation wins over expiry. */
function assertUsable(invite: Pick<RepositoryInvite, 'revokedAt'>, expired: boolean): void {
  if (invite.revokedAt) throw new HttpError(410, 'invite_revoked', 'This invitation link has been revoked');
  if (expired) throw new HttpError(410, 'invite_expired', 'This invitation link has expired');
}

function hashOf(token: string): string | null {
  return token.length > 0 && token.length <= MAX_TOKEN_LENGTH ? hashInviteToken(token) : null;
}

const isExpired = sql<boolean>`${repositoryInvites.expiresAt} <= now()`;

const inviteColumns = {
  id: repositoryInvites.id,
  role: repositoryInvites.role,
  creatorId: users.id,
  creatorName: users.username,
  expiresAt: repositoryInvites.expiresAt,
  createdAt: repositoryInvites.createdAt,
};

function toView(row: { id: string; role: InvitableRole; creatorId: string; creatorName: string; expiresAt: Date; createdAt: Date }): InviteView {
  return {
    id: row.id,
    role: row.role,
    createdBy: { userId: row.creatorId, username: row.creatorName },
    expiresAt: row.expiresAt,
    createdAt: row.createdAt,
  };
}

/** Links that still work, newest first. */
export async function listInvites(repositoryId: string): Promise<InviteView[]> {
  const rows = await db
    .select(inviteColumns)
    .from(repositoryInvites)
    .innerJoin(users, eq(users.id, repositoryInvites.createdBy))
    .where(
      and(
        eq(repositoryInvites.repositoryId, repositoryId),
        isNull(repositoryInvites.revokedAt),
        gt(repositoryInvites.expiresAt, sql`now()`)
      )
    )
    .orderBy(desc(repositoryInvites.createdAt), desc(repositoryInvites.id));
  return rows.map(toView);
}

export async function createInvite(
  repositoryId: string,
  actorId: string,
  role: InvitableRole,
  lifetimeDays: InviteLifetimeDays
): Promise<{ invite: InviteView; token: string }> {
  const token = randomBytes(32).toString('base64url');
  const id = await db.transaction(async (tx) => {
    const actorRole = await lockActorRole(tx, repositoryId, actorId);
    assertMayGrant(actorRole, role);
    const [created] = await tx
      .insert(repositoryInvites)
      .values({
        repositoryId,
        tokenHash: hashInviteToken(token),
        role,
        createdBy: actorId,
        expiresAt: sql`now() + make_interval(days => ${lifetimeDays}::int)`,
      })
      .returning({ id: repositoryInvites.id });
    return created!.id;
  });
  const [row] = await db
    .select(inviteColumns)
    .from(repositoryInvites)
    .innerJoin(users, eq(users.id, repositoryInvites.createdBy))
    .where(eq(repositoryInvites.id, id));
  return { invite: toView(row!), token };
}

export async function revokeInvite(repositoryId: string, inviteId: string): Promise<void> {
  await db.transaction(async (tx) => {
    const [invite] = await tx
      .select({ id: repositoryInvites.id, revokedAt: repositoryInvites.revokedAt })
      .from(repositoryInvites)
      .where(and(eq(repositoryInvites.id, inviteId), eq(repositoryInvites.repositoryId, repositoryId)))
      .for('update');
    if (!invite || invite.revokedAt) throw inviteNotFound();
    await tx.update(repositoryInvites).set({ revokedAt: sql`now()` }).where(eq(repositoryInvites.id, inviteId));
  });
}

/** What the person opening a link sees before signing in. */
export async function previewInvite(token: string): Promise<InvitePreview> {
  const tokenHash = hashOf(token);
  if (!tokenHash) throw inviteNotFound();
  const [row] = await db
    .select({
      invite: repositoryInvites,
      expired: isExpired,
      repositoryName: repositories.name,
      ownerName: users.username,
    })
    .from(repositoryInvites)
    .innerJoin(repositories, eq(repositories.id, repositoryInvites.repositoryId))
    .innerJoin(users, eq(users.id, repositories.userId))
    .where(eq(repositoryInvites.tokenHash, tokenHash))
    .limit(1);
  if (!row) throw inviteNotFound();
  assertUsable(row.invite, row.expired);
  return {
    repository: { id: row.invite.repositoryId, name: row.repositoryName },
    owner: { username: row.ownerName },
    role: row.invite.role,
    expiresAt: row.invite.expiresAt,
  };
}

/**
 * Adds the caller to the link's repository with the link's role. Someone who
 * is already a member keeps their role, higher or lower. The link stays
 * usable for others.
 */
export async function acceptInvite(token: string, userId: string): Promise<AcceptedInvite> {
  const tokenHash = hashOf(token);
  if (!tokenHash) throw inviteNotFound();
  return db.transaction(async (tx) => {
    const [row] = await tx
      .select({ invite: repositoryInvites, expired: isExpired })
      .from(repositoryInvites)
      .where(eq(repositoryInvites.tokenHash, tokenHash))
      .for('update');
    if (!row) throw inviteNotFound();
    assertUsable(row.invite, row.expired);
    const { repositoryId, role, createdBy } = row.invite;

    const [added] = await tx
      .insert(repositoryMembers)
      .values({ repositoryId, userId, role, addedBy: createdBy })
      .onConflictDoNothing({ target: [repositoryMembers.repositoryId, repositoryMembers.userId] })
      .returning({ role: repositoryMembers.role });
    if (added) return { repositoryId, role: added.role, alreadyMember: false };

    const [existing] = await tx
      .select({ role: repositoryMembers.role })
      .from(repositoryMembers)
      .where(and(eq(repositoryMembers.repositoryId, repositoryId), eq(repositoryMembers.userId, userId)));
    return { repositoryId, role: existing!.role, alreadyMember: true };
  });
}

/** Whether a token names a link that still works; sign-up on an invite-only server needs one. */
export async function isInviteUsable(token: string): Promise<boolean> {
  const tokenHash = hashOf(token);
  if (!tokenHash) return false;
  const [row] = await db
    .select({ id: repositoryInvites.id })
    .from(repositoryInvites)
    .where(
      and(
        eq(repositoryInvites.tokenHash, tokenHash),
        isNull(repositoryInvites.revokedAt),
        gt(repositoryInvites.expiresAt, sql`now()`)
      )
    )
    .limit(1);
  return Boolean(row);
}
