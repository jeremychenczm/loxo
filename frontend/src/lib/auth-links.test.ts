import { describe, expect, it } from 'vitest';
import { afterAuthPath, HOME_PATH, inviteTokenFromPath, safeNextPath, signInHref, signUpHref } from './auth-links';

describe('safeNextPath', () => {
  it.each(['/invite/abc', '/projects?view=all', '/projects/p1/files', '/projects#top'])('keeps the site path %s', (path) => {
    expect(safeNextPath(path)).toBe(path);
  });

  it.each([
    null,
    '',
    'projects',
    'https://evil.example',
    '//evil.example',
    '//evil.example/invite/abc',
    '/\\evil.example',
    '/\\/evil.example',
    'javascript:alert(1)',
    '/projects\nSet-Cookie: x',
    '/\tevil',
    `/${'a'.repeat(3000)}`,
  ])('drops %j', (value) => {
    expect(safeNextPath(value)).toBeNull();
  });

  it('normalizes dot segments without leaving the site', () => {
    expect(safeNextPath('/a/../invite/abc')).toBe('/invite/abc');
    expect(safeNextPath('/../../etc')).toBe('/etc');
  });
});

describe('inviteTokenFromPath', () => {
  it('reads the token from an invite page path', () => {
    expect(inviteTokenFromPath('/invite/abc_123')).toBe('abc_123');
    expect(inviteTokenFromPath('/invite/a%2Fb')).toBe('a/b');
  });

  it('ignores other paths', () => {
    expect(inviteTokenFromPath('/invite/')).toBeNull();
    expect(inviteTokenFromPath('/invite/abc/extra')).toBeNull();
    expect(inviteTokenFromPath('/projects')).toBeNull();
    expect(inviteTokenFromPath(null)).toBeNull();
    expect(inviteTokenFromPath('/invite/%E0%A4%A')).toBeNull();
  });
});

describe('auth links', () => {
  it('carries a safe destination to sign-in and drops the rest', () => {
    expect(signInHref('/invite/abc')).toBe('/login?next=%2Finvite%2Fabc');
    expect(signInHref('//evil.example')).toBe('/login');
    expect(signInHref(HOME_PATH)).toBe('/login');
    expect(signInHref()).toBe('/login');
  });

  it('carries the invite token to sign-up', () => {
    expect(signUpHref('tok')).toBe('/register?invite=tok');
    expect(signUpHref(null)).toBe('/register');
  });

  it('lands on the invite first, then a safe next, then the projects', () => {
    expect(afterAuthPath({ invite: 'tok', next: '/projects/p1' })).toBe('/invite/tok');
    expect(afterAuthPath({ next: '/projects/p1' })).toBe('/projects/p1');
    expect(HOME_PATH).toBe('/projects');
    expect(afterAuthPath({ next: 'https://evil.example' })).toBe(HOME_PATH);
    expect(afterAuthPath({})).toBe(HOME_PATH);
  });
});
