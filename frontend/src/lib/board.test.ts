import { describe, expect, it } from 'vitest';
import { BOARD_COLUMNS, codeLocationOf, columnOf, dropStatus, glyphOf, groupByColumn, noteOf } from './board';
import type { TaskStatus } from './tasks';
import type { WorkshopPhase } from './workshop';

const legacy = (status: TaskStatus) => ({ status, playbook: 'legacy' as const, phase: null });
const workshop = (phase: WorkshopPhase | null, status: TaskStatus = 'in_progress') => ({
  status,
  playbook: 'build' as const,
  phase,
});

describe('columnOf', () => {
  it.each([
    ['backlog', 'planning'],
    ['todo', 'planning'],
    ['in_progress', 'building'],
    ['blocked', 'building'],
    ['in_review', 'review'],
    ['done', 'done'],
  ] as const)('puts a hand-run %s task in %s', (status, column) => {
    expect(columnOf(legacy(status))).toBe(column);
  });

  it('keeps cancelled tasks off the board', () => {
    expect(columnOf(legacy('cancelled'))).toBeNull();
    expect(columnOf(workshop('build', 'cancelled'))).toBeNull();
  });

  it.each([
    ['brief', 'planning'],
    ['plan_review', 'planning'],
    ['build', 'building'],
    ['fix', 'building'],
    ['sign_off', 'review'],
    ['merge', 'review'],
    ['done', 'done'],
  ] as const)('follows a workshop in %s to %s', (phase, column) => {
    expect(columnOf(workshop(phase))).toBe(column);
  });

  it('places a workshop that has not started by its status', () => {
    expect(columnOf(workshop(null, 'todo'))).toBe('planning');
  });

  it('places a stopped workshop by its status', () => {
    expect(columnOf(workshop('stopped', 'in_progress'))).toBe('building');
  });
});

describe('dropStatus', () => {
  it.each([
    ['todo', 'building', 'in_progress'],
    ['in_progress', 'review', 'in_review'],
    ['in_review', 'building', 'in_progress'],
    ['in_review', 'done', 'done'],
  ] as const)('moves a %s task dropped in %s to %s', (from, column, to) => {
    expect(dropStatus(from, column)).toBe(to);
  });

  it.each([
    ['backlog', 'building'],
    ['in_progress', 'planning'],
    ['blocked', 'review'],
    ['done', 'review'],
  ] as const)('refuses a %s task dropped in %s', (from, column) => {
    expect(dropStatus(from, column)).toBeNull();
  });

  it('treats a drop into the same column as no move', () => {
    expect(dropStatus('backlog', 'planning')).toBeNull();
    expect(dropStatus('blocked', 'building')).toBeNull();
  });

  it('always lands the task in the column it was dropped in', () => {
    const statuses = ['backlog', 'todo', 'in_progress', 'blocked', 'in_review', 'done', 'cancelled'] as const;
    for (const from of statuses) {
      for (const column of BOARD_COLUMNS) {
        const to = dropStatus(from, column);
        if (to) expect(columnOf(legacy(to))).toBe(column);
      }
    }
  });
});

describe('groupByColumn', () => {
  const task = (id: string, updatedAt: string, phase: WorkshopPhase | null = 'build') => ({
    id,
    updatedAt,
    ...workshop(phase),
  });

  it('puts tasks waiting on the user first, then the most recently active', () => {
    const tasks = [
      task('old', '2026-12-01T00:00:00Z'),
      task('new', '2026-12-03T00:00:00Z'),
      task('waiting', '2026-11-01T00:00:00Z'),
    ];
    const columns = groupByColumn(tasks, new Set(['waiting']));
    expect(columns.building.map((t) => t.id)).toEqual(['waiting', 'new', 'old']);
  });

  it('fills every column and leaves cancelled tasks out', () => {
    const columns = groupByColumn(
      [
        task('a', '2026-12-01T00:00:00Z', 'plan'),
        task('b', '2026-12-01T00:00:00Z', 'merge'),
        { id: 'c', updatedAt: '2026-12-01T00:00:00Z', ...legacy('cancelled') },
      ],
      new Set()
    );
    expect(Object.keys(columns)).toEqual([...BOARD_COLUMNS]);
    expect(columns.planning.map((t) => t.id)).toEqual(['a']);
    expect(columns.review.map((t) => t.id)).toEqual(['b']);
    expect(columns.done).toEqual([]);
  });
});

describe('noteOf', () => {
  it('says what the user is asked for before anything else', () => {
    expect(noteOf(workshop('approval'), 'approval')).toEqual({ text: 'Ready for your approval', tone: 'hot' });
    expect(noteOf(legacy('todo'), 'input').tone).toBe('hot');
  });

  it('describes workshop phases and hand-run statuses', () => {
    expect(noteOf(workshop('explore'))).toEqual({ text: 'Reading the repo', tone: 'active' });
    expect(noteOf(workshop(null, 'backlog'))).toEqual({ text: 'Not started', tone: 'idle' });
    expect(noteOf(workshop('done', 'done')).text).toBe('Merged');
    expect(noteOf(legacy('blocked'))).toEqual({ text: 'Blocked', tone: 'stopped' });
  });
});

describe('glyphOf', () => {
  it('draws a plain circle for work not started', () => {
    expect(glyphOf(legacy('todo'))).toBe('todo');
    expect(glyphOf(workshop(null, 'todo'))).toBe('todo');
    expect(glyphOf(workshop('brief', 'todo'))).toBe('todo');
  });

  it('draws a dashed circle while a workshop is planning', () => {
    expect(glyphOf(workshop('explore', 'todo'))).toBe('plan');
  });

  it('marks blocked and stopped work apart from progress', () => {
    expect(glyphOf(legacy('blocked'))).toBe('blocked');
    expect(glyphOf(workshop('stopped'))).toBe('stopped');
    expect(glyphOf(legacy('in_progress'))).toBe('progress');
  });

  it('draws review and done', () => {
    expect(glyphOf(workshop('approval'))).toBe('review');
    expect(glyphOf(legacy('done'))).toBe('done');
  });
});

describe('codeLocationOf', () => {
  const repositories = new Map([['r1', { name: 'ledger-api', defaultBranch: 'main' }]]);

  it('falls back to the repository default branch', () => {
    expect(codeLocationOf({ repositoryId: 'r1', baseRef: null }, repositories)).toEqual({
      repository: 'ledger-api',
      branch: 'main',
    });
  });

  it('prefers the branch chosen for the task', () => {
    expect(codeLocationOf({ repositoryId: 'r1', baseRef: 'release/2.4' }, repositories)?.branch).toBe('release/2.4');
  });

  it('has no location without a known repository', () => {
    expect(codeLocationOf({ repositoryId: null, baseRef: null }, repositories)).toBeNull();
    expect(codeLocationOf({ repositoryId: 'gone', baseRef: null }, repositories)).toBeNull();
  });
});
