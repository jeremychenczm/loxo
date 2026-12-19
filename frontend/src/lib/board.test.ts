import { describe, expect, it } from 'vitest';
import { COLUMN_DROP_STATUS, columnOf, glyphOf } from './board';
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

describe('COLUMN_DROP_STATUS', () => {
  it('maps every column to a status that lands back in it', () => {
    for (const [column, status] of Object.entries(COLUMN_DROP_STATUS)) {
      expect(columnOf(legacy(status))).toBe(column);
    }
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
