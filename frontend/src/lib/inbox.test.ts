import { describe, expect, it } from 'vitest';
import type { HumanRequest } from './human-requests';
import { groupByTask } from './inbox';

const request = (id: string, taskId: string): HumanRequest => ({
  id,
  taskId,
  runId: null,
  kind: 'input',
  payload: {},
  choices: [],
  status: 'open',
  answer: null,
  expiresAt: null,
  createdAt: '2026-12-19T10:00:00Z',
  answeredAt: null,
});

describe('groupByTask', () => {
  it('keeps the order of each task first request and of requests within a task', () => {
    const groups = groupByTask([request('a', 't1'), request('b', 't2'), request('c', 't1')]);
    expect(groups.map((g) => [g.taskId, g.requests.map((r) => r.id)])).toEqual([
      ['t1', ['a', 'c']],
      ['t2', ['b']],
    ]);
  });

  it('leaves out hidden requests and the tasks left empty by them', () => {
    const groups = groupByTask([request('a', 't1'), request('b', 't2')], new Set(['a']));
    expect(groups.map((g) => g.taskId)).toEqual(['t2']);
  });
});
