import { describe, expect, it } from 'vitest';
import { boardFilterOf, boardHref, matchesBoardFilter, newTaskHref, sectionOf, withQuery } from './nav';

describe('sectionOf', () => {
  it.each([
    ['/tasks', 'tasks'],
    ['/tasks/abc', 'tasks'],
    ['/', 'tasks'],
    ['/agents', 'team'],
    ['/agents/new', 'team'],
    ['/agents/abc/settings', 'team'],
    ['/repositories', 'repos'],
    ['/settings/providers', 'settings'],
  ] as const)('puts %s under %s', (path, section) => {
    expect(sectionOf(path)).toBe(section);
  });
});

describe('board filter links', () => {
  it('round-trips through the query string', () => {
    const href = boardHref({ repo: 'r1', needsYou: true });
    expect(boardFilterOf(new URL(href, 'http://x').searchParams)).toEqual({ repo: 'r1', needsYou: true });
  });

  it('links to the plain board when nothing is filtered', () => {
    expect(boardHref()).toBe('/tasks');
    expect(boardFilterOf(new URLSearchParams())).toEqual({ repo: null, needsYou: false });
  });
});

describe('matchesBoardFilter', () => {
  const filed = { id: 't1', repositoryId: 'r1' };
  const unfiled = { id: 't2', repositoryId: null };
  const waiting = new Set(['t2']);

  it('keeps everything without a filter', () => {
    const all = { repo: null, needsYou: false };
    expect([filed, unfiled].filter((t) => matchesBoardFilter(t, all, waiting))).toEqual([filed, unfiled]);
  });

  it('narrows to one repository or to tasks without one', () => {
    expect(matchesBoardFilter(filed, { repo: 'r1', needsYou: false }, waiting)).toBe(true);
    expect(matchesBoardFilter(unfiled, { repo: 'r1', needsYou: false }, waiting)).toBe(false);
    expect(matchesBoardFilter(unfiled, { repo: 'none', needsYou: false }, waiting)).toBe(true);
    expect(matchesBoardFilter(filed, { repo: 'none', needsYou: false }, waiting)).toBe(false);
  });

  it('combines the repository with the needs-you filter', () => {
    expect(matchesBoardFilter(unfiled, { repo: null, needsYou: true }, waiting)).toBe(true);
    expect(matchesBoardFilter(filed, { repo: null, needsYou: true }, waiting)).toBe(false);
    expect(matchesBoardFilter(unfiled, { repo: 'r1', needsYou: true }, waiting)).toBe(false);
  });
});

describe('newTaskHref', () => {
  it('carries a repository filter but not the "no repository" one', () => {
    expect(newTaskHref()).toBe('/tasks/new');
    expect(newTaskHref('r1')).toBe('/tasks/new?repo=r1');
    expect(newTaskHref('none')).toBe('/tasks/new');
  });
});

describe('withQuery', () => {
  it('adds and removes params while keeping the rest', () => {
    const current = new URLSearchParams('repo=r1&task=t1');
    expect(withQuery('/tasks', current, { task: null, new: '1' })).toBe('/tasks?repo=r1&new=1');
    expect(withQuery('/tasks', current, { repo: null, task: null })).toBe('/tasks');
  });
});
