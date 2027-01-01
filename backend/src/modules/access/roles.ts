import { REPOSITORY_ROLES, type InvitableRole, type RepositoryRole } from '../../db/schema';

export function atLeast(role: RepositoryRole | null, minimum: RepositoryRole): boolean {
  return role !== null && REPOSITORY_ROLES.indexOf(role) >= REPOSITORY_ROLES.indexOf(minimum);
}

export function below(role: RepositoryRole, other: RepositoryRole): boolean {
  return REPOSITORY_ROLES.indexOf(role) < REPOSITORY_ROLES.indexOf(other);
}

/** Roles a member or an invite can be given; ownership is never transferred. */
export const GRANTABLE_ROLES: readonly InvitableRole[] = REPOSITORY_ROLES.filter(
  (role): role is InvitableRole => role !== 'owner'
);

export function isGrantableRole(value: unknown): value is InvitableRole {
  return typeof value === 'string' && (GRANTABLE_ROLES as readonly string[]).includes(value);
}
