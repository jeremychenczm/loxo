import { describe, expect, it } from 'vitest';
import { boardFilterOf, boardHref, matchesBoardFilter, newTaskHref, sectionOf, withQuery } from './nav';

describe('sectionOf', () => {
  it.each([
    ['/tasks', 'tasks'],
    ['/tasks/abc', 'tasks'],
    ['/', 'tasks'],
    ['/inbox', 'tasks'],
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
    const href = boardHref({ repo: 'r1' });
    expect(boardFilterOf(new URL(href, 'http://x').searchParams)).toEqual({ repo: 'r1' });
  });

  it('links to the plain board when nothing is filtered', () => {
    expect(boardHref()).toBe('/tasks');
    expect(boardFilterOf(new URLSearchParams())).toEqual({ repo: null });
  });
});

describe('matchesBoardFilter', () => {
  const filed = { id: 't1', repositoryId: 'r1' };
  const unfiled = { id: 't2', repositoryId: null };

  it('keeps everything without a filter', () => {
    expect([filed, unfiled].filter((t) => matchesBoardFilter(t, { repo: null }))).toEqual([filed, unfiled]);
  });

  it('narrows to one repository or to tasks without one', () => {
    expect(matchesBoardFilter(filed, { repo: 'r1' })).toBe(true);
    expect(matchesBoardFilter(unfiled, { repo: 'r1' })).toBe(false);
    expect(matchesBoardFilter(unfiled, { repo: 'none' })).toBe(true);
    expect(matchesBoardFilter(filed, { repo: 'none' })).toBe(false);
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
