import { describe, expect, it } from 'vitest';
import type { HumanRequest } from './human-requests';
import type { Run } from './runs';
import type { Approval, Task, Turn } from './tasks';
import { buildTimeline, formatDuration, runActivity } from './timeline';

const at = (minute: number) => new Date(Date.UTC(2026, 11, 19, 12, minute)).toISOString();

const turn = (id: string, minute: number, kind: Turn['kind'] = 'agent'): Turn => ({
  id,
  taskId: 't',
  seq: minute,
  kind,
  agentId: kind === 'agent' ? 'a1' : null,
  authorUserId: kind === 'human' ? 'u1' : null,
  runId: null,
  status: 'completed',
  report: null,
  content: id,
  createdAt: at(minute),
});

const run = (id: string, minute: number, overrides: Partial<Run> = {}): Run => ({
  id,
  agentId: 'a1',
  agentName: 'Atlas',
  taskId: 't',
  trigger: 'assignment',
  actor: 'agent',
  status: 'succeeded',
  reason: '',
  output: '',
  error: null,
  sessionRef: null,
  model: null,
  startedAt: at(minute),
  finishedAt: at(minute + 5),
  createdAt: at(minute),
  ...overrides,
});

const request = (id: string, minute: number, overrides: Partial<HumanRequest> = {}): HumanRequest => ({
  id,
  taskId: 't',
  runId: null,
  kind: 'approval',
  payload: {},
  choices: ['approve', 'request_changes'],
  status: 'open',
  answer: null,
  expiresAt: null,
  createdAt: at(minute),
  answeredAt: null,
  ...overrides,
});

const base = {
  task: { brief: 'Add sign-in', createdAt: at(0), playbook: 'legacy' as Task['playbook'] },
  turns: [] as Turn[],
  runs: [] as Run[],
  requests: [] as HumanRequest[],
  approvals: [] as Approval[],
  workshop: null,
};

const keys = (timeline: ReturnType<typeof buildTimeline>) => timeline.past.map((e) => e.key);

describe('buildTimeline', () => {
  it('puts the brief first and orders everything by time', () => {
    const timeline = buildTimeline({
      ...base,
      turns: [turn('late', 30), turn('early', 10)],
      runs: [run('r1', 12)],
    });
    expect(keys(timeline)).toEqual(['brief', 'turn:early', 'run:r1', 'turn:late']);
  });

  it('shows a finished run where it started, ahead of what it said', () => {
    const timeline = buildTimeline({ ...base, turns: [turn('during', 14)], runs: [run('r1', 12)] });
    expect(keys(timeline)).toEqual(['brief', 'run:r1', 'turn:during']);
  });

  it('puts a decision ahead of the phase move it causes', () => {
    const timeline = buildTimeline({
      ...base,
      task: { ...base.task, playbook: 'build' },
      requests: [request('ok', 5, { status: 'answered', answeredAt: at(20), answer: { choice: 'approve' } })],
      workshop: { plan: null, transitions: [{ toPhase: 'merge', cycle: 0, createdAt: at(20) }] },
    });
    expect(keys(timeline)).toEqual(['brief', 'request:ok', 'phase:0']);
  });

  it('shows approvals only on tasks outside a workshop', () => {
    const approval: Approval = { id: 'v', taskId: 't', decision: 'approved', body: 'Approved.', fingerprint: null, createdAt: at(20) };
    const stamped = { ...turn('stamp', 20, 'human'), content: '[APPROVED] Approved.' };
    expect(keys(buildTimeline({ ...base, turns: [stamped], approvals: [approval] }))).toEqual(['brief', 'approval:v']);
    expect(keys(buildTimeline({ ...base, task: { ...base.task, playbook: 'build' }, approvals: [approval] }))).toEqual(['brief']);
  });

  it('keeps running and queued runs out of the past, oldest first', () => {
    const timeline = buildTimeline({
      ...base,
      runs: [run('second', 20, { status: 'queued', finishedAt: null }), run('first', 10, { status: 'running', finishedAt: null })],
    });
    expect(keys(timeline)).toEqual(['brief']);
    expect(timeline.live.map((r) => r.id)).toEqual(['first', 'second']);
  });

  it('leaves out runs the platform made', () => {
    const timeline = buildTimeline({ ...base, runs: [run('op', 5, { actor: 'platform' })] });
    expect(keys(timeline)).toEqual(['brief']);
    expect(timeline.live).toEqual([]);
  });

  it('shows open requests apart and answered ones where they were answered', () => {
    const timeline = buildTimeline({
      ...base,
      turns: [turn('t', 20)],
      requests: [
        request('waiting', 25),
        request('answered', 5, { status: 'answered', answeredAt: at(30), answer: { choice: 'approve' } }),
        request('older', 1),
      ],
    });
    expect(keys(timeline)).toEqual(['brief', 'turn:t', 'request:answered']);
    expect(timeline.open.map((r) => r.id)).toEqual(['older', 'waiting']);
  });

  it('skips an empty brief', () => {
    expect(keys(buildTimeline({ ...base, task: { ...base.task, brief: '  ' } }))).toEqual([]);
  });

  it('shows the plan just before the move into its review', () => {
    const timeline = buildTimeline({
      ...base,
      turns: [turn('before', 9), turn('after', 11)],
      workshop: {
        plan: { version: 1, source: 'lead', summary: '', integration: '', verification: '' },
        transitions: [
          { toPhase: 'plan', cycle: 0, createdAt: at(5) },
          { toPhase: 'plan_review', cycle: 0, createdAt: at(10) },
          { toPhase: 'build', cycle: 0, createdAt: at(20) },
        ],
      },
    });
    expect(keys(timeline)).toEqual(['brief', 'phase:0', 'turn:before', 'plan', 'phase:1', 'turn:after', 'phase:2']);
  });

  it('shows a solo plan just before the build', () => {
    const timeline = buildTimeline({
      ...base,
      turns: [turn('t', 30)],
      workshop: {
        plan: { version: 1, source: 'solo', summary: '', integration: '', verification: '' },
        transitions: [
          { toPhase: 'brief', cycle: 0, createdAt: at(5) },
          { toPhase: 'build', cycle: 0, createdAt: at(10) },
          { toPhase: 'check', cycle: 0, createdAt: at(20) },
          { toPhase: 'build', cycle: 1, createdAt: at(40) },
        ],
      },
    });
    expect(keys(timeline)).toEqual(['brief', 'phase:0', 'plan', 'phase:1', 'phase:2', 'turn:t', 'phase:3']);
  });

  it('shows a plan whose review has not begun at the end', () => {
    const timeline = buildTimeline({
      ...base,
      turns: [turn('t', 9)],
      workshop: {
        plan: { version: 1, source: 'lead', summary: '', integration: '', verification: '' },
        transitions: [{ toPhase: 'plan', cycle: 0, createdAt: at(5) }],
      },
    });
    expect(keys(timeline)).toEqual(['brief', 'phase:0', 'turn:t', 'plan']);
  });
});

describe('formatDuration', () => {
  it('reads like a stopwatch', () => {
    expect(formatDuration(42_400)).toBe('42s');
    expect(formatDuration(372_000)).toBe('6m 12s');
    expect(formatDuration(3_900_000)).toBe('1h 5m');
    expect(formatDuration(-5)).toBe('0s');
  });
});

describe('runActivity', () => {
  it('names the workshop phase a run was for', () => {
    expect(runActivity({ reason: 'Workshop on task #4 (Add sign-in: email): plan review' }).done).toBe('reviewed the plan');
    expect(runActivity({ reason: 'Workshop on task #4 (Add sign-in): explore' }).doing).toBe('is exploring the repo');
  });

  it('falls back for runs outside a workshop', () => {
    expect(runActivity({ reason: 'Assigned by a person' }).done).toBe('worked');
  });
});
