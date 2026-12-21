import { describe, expect, it } from 'vitest';
import {
  atLeast,
  canLeave,
  canManageMember,
  canManageMembers,
  grantableRoles,
  inviteLink,
  invitePath,
  REPOSITORY_ROLES,
  sortMembers,
  type Member,
  type RepositoryRole,
} from './members';

describe('grantableRoles', () => {
  it('lets the owner grant up to admin and an admin up to maintain', () => {
    expect(grantableRoles('owner')).toEqual(['read', 'write', 'maintain', 'admin']);
    expect(grantableRoles('admin')).toEqual(['read', 'write', 'maintain']);
  });

  it('gives maintain and below nothing to grant', () => {
    for (const role of ['read', 'write', 'maintain'] as const) expect(grantableRoles(role)).toEqual([]);
    expect(grantableRoles(null)).toEqual([]);
  });

  it('never offers owner', () => {
    for (const role of REPOSITORY_ROLES) expect(grantableRoles(role)).not.toContain('owner');
  });
});

describe('canManageMember', () => {
  const cases: Array<[RepositoryRole, RepositoryRole, boolean]> = [
    ['owner', 'admin', true],
    ['owner', 'maintain', true],
    ['owner', 'read', true],
    ['owner', 'owner', false],
    ['admin', 'maintain', true],
    ['admin', 'write', true],
    ['admin', 'read', true],
    ['admin', 'admin', false],
    ['admin', 'owner', false],
    ['maintain', 'read', false],
    ['write', 'read', false],
    ['read', 'read', false],
  ];
  it.each(cases)('%s managing %s: %s', (viewer, target, expected) => {
    expect(canManageMember(viewer, target, false)).toBe(expected);
  });

  it('never lets anyone manage themselves', () => {
    expect(canManageMember('owner', 'owner', true)).toBe(false);
    expect(canManageMember('admin', 'admin', true)).toBe(false);
    expect(canManageMember('owner', 'admin', true)).toBe(false);
  });

  it('agrees with grantableRoles on which roles an admin can touch', () => {
    for (const target of REPOSITORY_ROLES) {
      expect(canManageMember('admin', target, false)).toBe(grantableRoles('admin').includes(target));
    }
  });
});

describe('role checks', () => {
  it('orders roles from read to owner', () => {
    expect(atLeast('maintain', 'write')).toBe(true);
    expect(atLeast('write', 'maintain')).toBe(false);
    expect(atLeast('owner', 'admin')).toBe(true);
    expect(atLeast(null, 'read')).toBe(false);
  });

  it('opens member management to admin and above', () => {
    expect(REPOSITORY_ROLES.filter(canManageMembers)).toEqual(['admin', 'owner']);
  });

  it('lets everyone but the owner leave', () => {
    expect(REPOSITORY_ROLES.filter(canLeave)).toEqual(['read', 'write', 'maintain', 'admin']);
    expect(canLeave(undefined)).toBe(false);
  });
});

describe('invite links', () => {
  it('joins the origin and the token without doubling slashes', () => {
    expect(inviteLink('https://loxo.example.com', 'abc_123-XYZ')).toBe('https://loxo.example.com/invite/abc_123-XYZ');
    expect(inviteLink('http://localhost:3000/', 'tok')).toBe('http://localhost:3000/invite/tok');
  });

  it('escapes characters that would change the path', () => {
    expect(invitePath('a/b?c')).toBe('/invite/a%2Fb%3Fc');
  });
});

describe('sortMembers', () => {
  const member = (username: string, role: RepositoryRole): Member => ({
    userId: username,
    username,
    role,
    addedBy: null,
    createdAt: '2026-12-01T00:00:00Z',
  });

  it('puts the owner first, then higher roles, then names in order', () => {
    const sorted = sortMembers([
      member('priya', 'read'),
      member('maya', 'write'),
      member('alex', 'write'),
      member('jeremy', 'owner'),
      member('sam', 'admin'),
    ]);
    expect(sorted.map((m) => m.username)).toEqual(['jeremy', 'sam', 'alex', 'maya', 'priya']);
  });
});
