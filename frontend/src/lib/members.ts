import { apiFetch } from './api';

export const REPOSITORY_ROLES = ['read', 'write', 'maintain', 'admin', 'owner'] as const;
export type RepositoryRole = (typeof REPOSITORY_ROLES)[number];

export const ROLE_LABELS: Record<RepositoryRole, string> = {
  read: 'Read',
  write: 'Write',
  maintain: 'Maintain',
  admin: 'Admin',
  owner: 'Owner',
};

/** What each role adds, in the words shown next to a role picker. */
export const ROLE_NOTES: Record<RepositoryRole, string> = {
  read: 'Can view tasks, rooms and changes',
  write: 'Can start tasks, speak in rooms and ask agents',
  maintain: 'Can also confirm plans and manage any task',
  admin: 'Can also invite people and change settings',
  owner: 'Holds every right on the repository',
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

export interface PersonRef {
  userId: string;
  username: string;
}

export interface Member {
  userId: string;
  username: string;
  role: RepositoryRole;
  addedBy: PersonRef | null;
  createdAt: string;
}

export interface Invite {
  id: string;
  role: RepositoryRole;
  createdBy: PersonRef;
  expiresAt: string;
  createdAt: string;
}

export interface InvitePreview {
  repository: { id: string; name: string };
  owner: { username: string };
  role: RepositoryRole;
  expiresAt: string;
}

export const INVITE_EXPIRY_DAYS = [1, 7, 30] as const;
export type InviteExpiryDays = (typeof INVITE_EXPIRY_DAYS)[number];
export const DEFAULT_INVITE_EXPIRY_DAYS: InviteExpiryDays = 7;

/** Owner first, then by role from highest, then by name. */
export function sortMembers(members: Member[]): Member[] {
  return [...members].sort(
    (a, b) =>
      REPOSITORY_ROLES.indexOf(b.role) - REPOSITORY_ROLES.indexOf(a.role) || a.username.localeCompare(b.username)
  );
}

export function inviteLink(origin: string, token: string): string {
  return `${origin.replace(/\/+$/, '')}${invitePath(token)}`;
}

export function invitePath(token: string): string {
  return `/invite/${encodeURIComponent(token)}`;
}

const repo = (id: string) => `/api/repositories/${encodeURIComponent(id)}`;

export const fetchMembers = (repositoryId: string) =>
  apiFetch<{ members: Member[] }>(`${repo(repositoryId)}/members`).then((r) => r.members);

export const updateMemberRole = (repositoryId: string, userId: string, role: RepositoryRole) =>
  apiFetch<{ member: Member }>(`${repo(repositoryId)}/members/${encodeURIComponent(userId)}`, {
    method: 'PATCH',
    body: JSON.stringify({ role }),
  }).then((r) => r.member);

export const removeMember = (repositoryId: string, userId: string) =>
  apiFetch<unknown>(`${repo(repositoryId)}/members/${encodeURIComponent(userId)}`, { method: 'DELETE' });

export const leaveRepository = (repositoryId: string) =>
  apiFetch<unknown>(`${repo(repositoryId)}/leave`, { method: 'POST' });

export const fetchInvites = (repositoryId: string) =>
  apiFetch<{ invites: Invite[] }>(`${repo(repositoryId)}/invites`).then((r) => r.invites);

export const createInvite = (repositoryId: string, input: { role: RepositoryRole; expiresInDays: InviteExpiryDays }) =>
  apiFetch<{ invite: Invite; token: string }>(`${repo(repositoryId)}/invites`, {
    method: 'POST',
    body: JSON.stringify(input),
  });

export const revokeInvite = (repositoryId: string, inviteId: string) =>
  apiFetch<unknown>(`${repo(repositoryId)}/invites/${encodeURIComponent(inviteId)}`, { method: 'DELETE' });

export const fetchInvitePreview = (token: string) =>
  apiFetch<InvitePreview>(`/api/invites/${encodeURIComponent(token)}`);

export const acceptInvite = (token: string) =>
  apiFetch<{ repositoryId: string; role: RepositoryRole; alreadyMember: boolean }>(
    `/api/invites/${encodeURIComponent(token)}/accept`,
    { method: 'POST' }
  );
