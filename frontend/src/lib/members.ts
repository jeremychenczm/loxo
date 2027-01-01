import { invitePath } from './auth-links';

export const REPOSITORY_ROLES = ['read', 'write', 'maintain', 'admin', 'owner'] as const;
export type RepositoryRole = (typeof REPOSITORY_ROLES)[number];

export const ROLE_LABELS: Record<RepositoryRole, string> = {
  read: 'Read',
  write: 'Write',
  maintain: 'Maintain',
  admin: 'Admin',
  owner: 'Owner',
};

export function atLeast(role: RepositoryRole | null | undefined, minimum: RepositoryRole): boolean {
  return !!role && REPOSITORY_ROLES.indexOf(role) >= REPOSITORY_ROLES.indexOf(minimum);
}

/** Roles the viewer may hand out through an invite or a role change. Nobody grants owner. */
export function grantableRoles(viewer: RepositoryRole | null | undefined): RepositoryRole[] {
  if (viewer === 'owner') return ['read', 'write', 'maintain', 'admin'];
  if (viewer === 'admin') return ['read', 'write', 'maintain'];
  return [];
}

export const canManageMembers = (viewer: RepositoryRole | null | undefined) => atLeast(viewer, 'admin');

/**
 * Whether the viewer may change this member's role or remove them: the owner
 * manages everyone but themselves; an admin manages roles below admin.
 */
export function canManageMember(
  viewer: RepositoryRole | null | undefined,
  target: RepositoryRole,
  isSelf: boolean
): boolean {
  if (isSelf) return false;
  if (viewer === 'owner') return target !== 'owner';
  if (viewer === 'admin') return grantableRoles('admin').includes(target);
  return false;
}

export const canLeave = (role: RepositoryRole | null | undefined) => !!role && role !== 'owner';

export const INVITE_EXPIRY_DAYS = [1, 7, 30] as const;
export type InviteExpiryDays = (typeof INVITE_EXPIRY_DAYS)[number];
export const DEFAULT_INVITE_EXPIRY_DAYS: InviteExpiryDays = 7;

/** Owner first, then by role from highest, then by name. */
export function sortMembers<T extends { role: RepositoryRole; username: string }>(members: readonly T[]): T[] {
  return [...members].sort(
    (a, b) =>
      REPOSITORY_ROLES.indexOf(b.role) - REPOSITORY_ROLES.indexOf(a.role) || a.username.localeCompare(b.username)
  );
}

export function inviteLink(origin: string, token: string): string {
  return `${origin.replace(/\/+$/, '')}${invitePath(token)}`;
}
