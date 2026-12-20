import { describe, expect, it } from 'vitest';
import { activityOf, placeOf, recentWorkOf, weekOf, workTime } from './agent-activity';
import type { Run } from './runs';

const NOW = Date.parse('2026-12-19T12:00:00Z');

function run(over: Partial<Run>): Run {
  return {
    id: 'r',
    agentId: 'a',
    agentName: 'A',
    taskId: 't1',
    trigger: 'assignment',
    actor: 'agent',
    status: 'succeeded',
    reason: '',
    output: '',
    error: null,
    sessionRef: null,
    model: null,
    startedAt: '2026-12-19T11:00:00Z',
    finishedAt: '2026-12-19T11:30:00Z',
    createdAt: '2026-12-19T11:00:00Z',
    ...over,
  };
}

const nobody = { has: () => false };

describe('activityOf', () => {
  it('reports the longest-running run of the agent', () => {
    const live = [
      run({ status: 'running', taskId: 't2', startedAt: '2026-12-19T11:50:00Z', finishedAt: null }),
      run({ status: 'running', taskId: 't1', startedAt: '2026-12-19T11:40:00Z', finishedAt: null }),
      run({ agentId: 'b', status: 'running', taskId: 't3', startedAt: '2026-12-19T11:00:00Z', finishedAt: null }),
    ];
    expect(activityOf('a', live, [], nobody)).toEqual({ kind: 'working', taskId: 't1', since: '2026-12-19T11:40:00Z' });
  });

  it('prefers running over queued, and queued over waiting on a person', () => {
    const queued = run({ status: 'queued', taskId: 't2', startedAt: null, finishedAt: null });
    const tasks = [{ id: 't9', leadAgentId: 'a' }];
    const waiting = { has: (id: string) => id === 't9' };
    expect(activityOf('a', [queued], tasks, waiting)).toEqual({ kind: 'queued', taskId: 't2' });
    expect(activityOf('a', [], tasks, waiting)).toEqual({ kind: 'waiting', taskId: 't9' });
  });

  it('only counts waiting tasks the agent leads, and ignores platform runs', () => {
    const tasks = [{ id: 't9', leadAgentId: 'b' }];
    const platform = run({ actor: 'platform', status: 'running', agentId: 'a', finishedAt: null });
    expect(activityOf('a', [platform], tasks, { has: () => true })).toEqual({ kind: 'idle' });
  });
});

describe('weekOf', () => {
  it('adds up run time and distinct tasks, counting a live run until now', () => {
    const runs = [
      run({ taskId: 't1', startedAt: '2026-12-19T09:00:00Z', finishedAt: '2026-12-19T10:00:00Z' }),
      run({ taskId: 't1', startedAt: '2026-12-19T10:00:00Z', finishedAt: '2026-12-19T10:30:00Z' }),
      run({ taskId: 't2', status: 'running', startedAt: '2026-12-19T11:50:00Z', finishedAt: null }),
    ];
    expect(weekOf(runs, NOW)).toEqual({ tasks: 2, ms: 100 * 60_000 });
  });

  it('leaves out runs before the week and the part of a run before it began', () => {
    const runs = [
      run({ taskId: 'old', startedAt: '2026-12-01T09:00:00Z', finishedAt: '2026-12-01T10:00:00Z' }),
      run({ taskId: 't1', startedAt: '2026-12-12T11:00:00Z', finishedAt: '2026-12-12T13:00:00Z' }),
      run({ taskId: 't2', startedAt: null, finishedAt: null, status: 'queued' }),
      run({ taskId: 't3', actor: 'platform' }),
    ];
    expect(weekOf(runs, NOW)).toEqual({ tasks: 1, ms: 60 * 60_000 });
  });
});

describe('workTime', () => {
  it.each([
    [20_000, 'under a minute'],
    [12 * 60_000, '12 min'],
    [60 * 60_000, '1h'],
    [220 * 60_000, '3h 40m'],
  ])('%i ms reads as %s', (ms, text) => {
    expect(workTime(ms)).toBe(text);
  });
});

describe('placeOf', () => {
  it('names the CLI and where it runs, or the hosted API', () => {
    expect(placeOf('claude-code')).toBe('Claude Code on the Loxo server');
    expect(placeOf('api')).toBe('Calls the model API directly');
  });
});

describe('recentWorkOf', () => {
  const turn = (id: string, taskId: string | null, start: string, end: string | null, over: Partial<Run> = {}) =>
    run({
      id,
      taskId,
      createdAt: `2026-12-19T${start}:00Z`,
      startedAt: `2026-12-19T${start}:00Z`,
      finishedAt: end && `2026-12-19T${end}:00Z`,
      ...over,
    });

  it('folds the turns of one task into a line with the latest outcome', () => {
    const work = recentWorkOf(
      [
        turn('1', 't1', '09:00', '09:10'),
        turn('2', 't2', '10:00', '10:05'),
        turn('3', 't1', '11:00', '11:20', { status: 'failed' }),
      ],
      5,
      NOW
    );
    expect(work).toEqual([
      { taskId: 't1', status: 'failed', turns: 2, ms: 30 * 60_000, at: '2026-12-19T11:20:00Z' },
      { taskId: 't2', status: 'succeeded', turns: 1, ms: 5 * 60_000, at: '2026-12-19T10:05:00Z' },
    ]);
  });

  it('counts a live turn up to now and dates it by its start', () => {
    const [live] = recentWorkOf([turn('1', 't1', '11:50', null, { status: 'running' })], 5, NOW);
    expect(live).toMatchObject({ status: 'running', ms: 10 * 60_000, at: '2026-12-19T11:50:00Z' });
  });

  it('keeps the newest tasks up to the limit and skips platform runs', () => {
    const work = recentWorkOf(
      [
        turn('1', 't1', '08:00', '08:01'),
        turn('2', 't2', '09:00', '09:01'),
        turn('3', 't3', '10:00', '10:01'),
        turn('4', 't4', '11:00', '11:01', { actor: 'platform' }),
      ],
      2,
      NOW
    );
    expect(work.map((w) => w.taskId)).toEqual(['t3', 't2']);
  });
});
