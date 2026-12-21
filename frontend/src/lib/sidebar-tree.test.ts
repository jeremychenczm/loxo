import { describe, expect, it } from 'vitest';
import { crewOf, groupTasksByRepository, matchesTaskSearch, taskIdOf } from './sidebar-tree';

type Fixture = Parameters<typeof groupTasksByRepository>[0][number];

let seq = 0;
function task(overrides: Partial<Fixture> = {}): Fixture {
  seq += 1;
  return {
    id: `t${seq}`,
    number: seq,
    title: `Task ${seq}`,
    repositoryId: 'r1',
    status: 'todo',
    playbook: 'legacy',
    phase: null,
    updatedAt: '2026-12-20T10:00:00.000Z',
    closedAt: null,
    ...overrides,
  };
}

const REPOS = [
  { id: 'r1', name: 'ledger-api' },
  { id: 'r2', name: 'web-console' },
];
const NONE = new Set<string>();

describe('matchesTaskSearch', () => {
  const t = { number: 12, title: 'Reconcile ledger totals after refunds' };

  it('matches every word of the query in any order and case', () => {
    expect(matchesTaskSearch(t, 'REFUNDS ledger')).toBe(true);
    expect(matchesTaskSearch(t, 'ledger invoices')).toBe(false);
  });

  it('finds a task by its number, with or without #', () => {
    expect(matchesTaskSearch(t, '#12')).toBe(true);
    expect(matchesTaskSearch(t, '12')).toBe(true);
    expect(matchesTaskSearch(t, '#13')).toBe(false);
  });

  it('lets a blank query through', () => {
    expect(matchesTaskSearch(t, '   ')).toBe(true);
  });
});

describe('groupTasksByRepository', () => {
  it('keeps repository order, lists empty repositories, and puts tasks without one last', () => {
    const groups = groupTasksByRepository([task({ repositoryId: null }), task({ repositoryId: 'r1' })], REPOS, NONE);
    expect(groups.map((g) => [g.repositoryId, g.open.length])).toEqual([
      ['r1', 1],
      ['r2', 0],
      [null, 1],
    ]);
    expect(groups[2]!.name).toBe('No repository');
  });

  it('leaves out the no-repository group when it is empty', () => {
    const groups = groupTasksByRepository([task()], REPOS, NONE);
    expect(groups.map((g) => g.repositoryId)).toEqual(['r1', 'r2']);
  });

  it('files a task from an unknown repository under no repository', () => {
    const lost = task({ repositoryId: 'gone' });
    const groups = groupTasksByRepository([lost], REPOS, NONE);
    expect(groups.at(-1)).toMatchObject({ repositoryId: null, open: [lost] });
  });

  it('splits finished tasks from open ones by board column', () => {
    const merged = task({ playbook: 'build', phase: 'done', status: 'done' });
    const building = task({ playbook: 'build', phase: 'build', status: 'in_progress' });
    const [group] = groupTasksByRepository([merged, building], REPOS, NONE);
    expect(group!.open).toEqual([building]);
    expect(group!.done).toEqual([merged]);
  });

  it('orders open tasks waiting on the user first, then by latest update', () => {
    const old = task({ updatedAt: '2026-12-18T00:00:00.000Z' });
    const recent = task({ updatedAt: '2026-12-20T00:00:00.000Z' });
    const waiting = task({ updatedAt: '2026-12-01T00:00:00.000Z' });
    const [group] = groupTasksByRepository([old, recent, waiting], REPOS, new Set([waiting.id]));
    expect(group!.open.map((t) => t.id)).toEqual([waiting.id, recent.id, old.id]);
  });

  it('orders finished tasks by when they closed', () => {
    const first = task({ status: 'done', closedAt: '2026-12-10T00:00:00.000Z', updatedAt: '2026-12-20T00:00:00.000Z' });
    const second = task({ status: 'done', closedAt: '2026-12-12T00:00:00.000Z', updatedAt: '2026-12-12T00:00:00.000Z' });
    const [group] = groupTasksByRepository([first, second], REPOS, NONE);
    expect(group!.done.map((t) => t.id)).toEqual([second.id, first.id]);
  });

  it('keeps only matching tasks and the groups that hold them while searching', () => {
    const hit = task({ title: 'Cache node_modules in CI', repositoryId: 'r2' });
    const doneHit = task({ title: 'Cache the lockfile', repositoryId: 'r2', status: 'done' });
    task({ title: 'Paginate transactions', repositoryId: 'r1' });
    const groups = groupTasksByRepository([hit, doneHit, task({ title: 'Other', repositoryId: null })], REPOS, NONE, 'cache');
    expect(groups).toEqual([{ repositoryId: 'r2', name: 'web-console', open: [hit], done: [doneHit] }]);
  });
});

describe('crewOf', () => {
  it('puts the lead first and lists each agent once', () => {
    expect(crewOf({ leadAgentId: 'a2', memberAgentIds: ['a1', 'a2', 'a3'] })).toEqual(['a2', 'a1', 'a3']);
    expect(crewOf({ leadAgentId: null, memberAgentIds: [] })).toEqual([]);
  });
});

describe('taskIdOf', () => {
  it.each([
    ['/tasks/abc', 'abc'],
    ['/tasks/new', null],
    ['/tasks', null],
    ['/tasks/abc/extra', null],
    ['/agents/abc', null],
  ])('reads %s as %s', (path, id) => {
    expect(taskIdOf(path)).toBe(id);
  });
});
