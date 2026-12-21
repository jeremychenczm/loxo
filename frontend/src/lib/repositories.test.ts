import { describe, expect, it } from 'vitest';
import {
  checkDraft,
  checkDraftErrors,
  checkGithubUrl,
  checksFromDrafts,
  remoteHref,
  repoNameFromGithubUrl,
  repositoryHealth,
  repositoryOrigin,
  sameChecks,
} from './repositories';

describe('repositoryHealth', () => {
  it('reports the checked-out branch and whether the tree is clean', () => {
    expect(repositoryHealth({ valid: true, currentBranch: 'main', dirty: false, sameRepository: true })).toEqual({
      tone: 'ok',
      text: 'On main, clean',
    });
    expect(repositoryHealth({ valid: true, currentBranch: null, dirty: true, sameRepository: true })).toEqual({
      tone: 'warn',
      text: 'Detached HEAD, uncommitted changes',
    });
  });

  it('puts a missing or replaced repository first', () => {
    expect(repositoryHealth({ valid: false, error: 'Path is not a git repository' })).toEqual({
      tone: 'bad',
      text: 'Path is not a git repository',
    });
    expect(repositoryHealth({ valid: true, currentBranch: 'main', dirty: false, sameRepository: false }).tone).toBe('bad');
  });
});

describe('check drafts', () => {
  it('round-trips saved checks', () => {
    const saved = [{ name: 'tests', command: 'npm test', timeoutSeconds: 300 }];
    const drafts = saved.map(checkDraft);
    expect(drafts[0]!.timeout).toBe('300');
    expect(checksFromDrafts(drafts)).toEqual(saved);
    expect(sameChecks(checksFromDrafts(drafts), saved)).toBe(true);
    expect(new Set([checkDraft().key, checkDraft().key]).size).toBe(2);
  });

  it('trims what is saved and compares order and every field', () => {
    const draft = { ...checkDraft(), name: ' lint ', command: ' npm run lint ', timeout: '60' };
    expect(checksFromDrafts([draft])).toEqual([{ name: 'lint', command: 'npm run lint', timeoutSeconds: 60 }]);
    const a = { name: 'a', command: 'x', timeoutSeconds: 1 };
    const b = { name: 'b', command: 'y', timeoutSeconds: 1 };
    expect(sameChecks([a, b], [b, a])).toBe(false);
    expect(sameChecks([a], [{ ...a, timeoutSeconds: 2 }])).toBe(false);
  });

  it('flags empty fields, repeated names and timeouts out of range', () => {
    const blank = checkDraft();
    const first = { ...checkDraft(), name: 'tests', command: 'npm test' };
    const repeat = { ...checkDraft(), name: ' tests ', command: 'npm test', timeout: '0' };
    const fraction = { ...checkDraft(), name: 'lint', command: 'npm run lint', timeout: '1.5' };
    const errors = checkDraftErrors([blank, first, repeat, fraction]);
    expect(errors[blank.key]).toEqual({ name: 'Give the check a name', command: 'Enter the command to run' });
    expect(errors[first.key]).toBeUndefined();
    expect(errors[repeat.key]).toEqual({ name: 'Another check has this name', timeout: '1 to 3600 seconds' });
    expect(errors[fraction.key]).toEqual({ timeout: '1 to 3600 seconds' });
    expect(checkDraftErrors([{ ...first, timeout: '3600' }])).toEqual({});
    expect(checkDraftErrors([{ ...first, timeout: '3601' }])[first.key]).toEqual({ timeout: '1 to 3600 seconds' });
  });
});

describe('checkGithubUrl', () => {
  it('accepts a repository address with or without .git', () => {
    expect(checkGithubUrl('https://github.com/acme/ledger-api')).toEqual({
      ok: true,
      url: 'https://github.com/acme/ledger-api',
      owner: 'acme',
      name: 'ledger-api',
    });
    expect(checkGithubUrl('https://github.com/acme/ledger.api.git')).toMatchObject({ ok: true, name: 'ledger.api' });
  });

  it('trims spaces and a trailing slash and lowercases the host', () => {
    expect(checkGithubUrl('  https://GitHub.com/acme/app/  ')).toMatchObject({
      ok: true,
      url: 'https://github.com/acme/app',
    });
  });

  it('stays quiet while the field is empty', () => {
    expect(checkGithubUrl('   ')).toEqual({ ok: false, problem: null });
  });

  it.each([
    ['git@github.com:acme/app.git', /SSH addresses/],
    ['ssh://git@github.com/acme/app', /SSH addresses/],
    ['http://github.com/acme/app', /https address/],
    ['https://gitlab.com/acme/app', /Only GitHub/],
    ['file:///srv/repos/app', /Only GitHub/],
    ['github.com/acme/app', /Only GitHub/],
    ['https://github.com/acme', /without extra parts/],
    ['https://github.com/acme/app/tree/main', /without extra parts/],
    ['https://github.com/acme/app?tab=readme', /without extra parts/],
    ['https://github.com/acme/.git', /without extra parts/],
    ['https://github.com/acme/..', /without extra parts/],
    ['https://user:secret@github.com/acme/app', /Only GitHub/],
  ])('refuses %s', (url, problem) => {
    const check = checkGithubUrl(url);
    expect(check.ok).toBe(false);
    expect(check.ok ? '' : check.problem).toMatch(problem);
  });

  it('prefills the name from a valid address only', () => {
    expect(repoNameFromGithubUrl('https://github.com/acme/recipe-app.git')).toBe('recipe-app');
    expect(repoNameFromGithubUrl('https://github.com/acme')).toBeNull();
  });
});

describe('repository origin', () => {
  it('shows a cloned repository by its GitHub address', () => {
    const cloned = { source: 'github' as const, remoteUrl: 'https://github.com/acme/app.git', rootPath: '/srv/loxo/repos/r1' };
    expect(repositoryOrigin(cloned)).toBe('github.com/acme/app');
    expect(remoteHref(cloned)).toBe('https://github.com/acme/app.git');
  });

  it('shows a registered directory by its path and links nowhere', () => {
    const directory = { source: 'directory' as const, remoteUrl: null, rootPath: '/home/me/code/app' };
    expect(repositoryOrigin(directory)).toBe('/home/me/code/app');
    expect(remoteHref(directory)).toBeNull();
    expect(remoteHref({ remoteUrl: 'javascript:alert(1)' })).toBeNull();
  });
});
