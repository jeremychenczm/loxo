import { REPOSITORY_ROLES, type RepositoryRole } from '../../db/schema';

export function atLeast(role: RepositoryRole | null, minimum: RepositoryRole): boolean {
  return role !== null && REPOSITORY_ROLES.indexOf(role) >= REPOSITORY_ROLES.indexOf(minimum);
}
