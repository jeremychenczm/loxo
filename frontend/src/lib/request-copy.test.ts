import { describe, expect, it } from 'vitest';
import type { HumanRequest } from './human-requests';
import { choiceCopy, decisionText, noteFor, requestCopy } from './request-copy';

const names: Record<string, string> = { a1: 'Atlas', a2: 'Birch' };
const nameOf = (id: string | null) => (id && names[id]) || 'An agent';

const request = (overrides: Partial<HumanRequest>): HumanRequest => ({
  id: 'r',
  taskId: 't',
  runId: null,
  kind: 'approval',
  payload: {},
  choices: [],
  status: 'open',
  answer: null,
  expiresAt: null,
  createdAt: '2026-12-19T12:00:00.000Z',
  answeredAt: null,
  ...overrides,
});

describe('choiceCopy', () => {
  it('names the member a package is reassigned to', () => {
    expect(choiceCopy('reassign:a2', nameOf).label).toBe('Give it to Birch');
  });

  it('marks destructive choices', () => {
    expect(choiceCopy('discard', nameOf).tone).toBe('danger');
    expect(choiceCopy('approve', nameOf).tone).toBe('primary');
  });

  it('falls back to the raw choice for one it does not know', () => {
    expect(choiceCopy('new_thing', nameOf).label).toBe('new thing');
  });
});

describe('noteFor', () => {
  it('requires a note only to ask for changes', () => {
    expect(noteFor('request_changes')).toBe('required');
    expect(noteFor('retry')).toBe('optional');
    expect(noteFor('approve')).toBeNull();
  });
});

describe('requestCopy', () => {
  it('quotes a single question and lists several', () => {
    expect(requestCopy(request({ kind: 'input', payload: { agentId: 'a1', question: 'Which table?' } }), nameOf)).toMatchObject({
      title: 'Atlas has a question',
      quote: 'Which table?',
    });
    expect(
      requestCopy(
        request({ kind: 'input', payload: { questions: [{ agentId: 'a1', question: 'One?' }, { agentId: 'a2', question: 'Two?' }] } }),
        nameOf
      )
    ).toMatchObject({ title: '2 questions from the crew', lines: ['Atlas: One?', 'Birch: Two?'] });
  });

  it('explains why a package is stuck', () => {
    expect(requestCopy(request({ kind: 'package_blocked', payload: { packageKey: 'api', cause: 'failed', agentId: 'a2' } }), nameOf)).toMatchObject({
      title: "Work package api can't go on",
      detail: "Birch's run failed.",
    });
  });

  it('counts known issues on an approval', () => {
    expect(requestCopy(request({ payload: { candidateId: 'c', version: 2, knownIssues: 1 } }), nameOf).detail).toBe(
      'Every member signed candidate 2. Approving merges it into the base branch. 1 known issue still open.'
    );
  });
});

describe('decisionText', () => {
  it('says what the user decided', () => {
    expect(decisionText(request({ status: 'answered', answer: { choice: 'approve' } }), nameOf)).toEqual({
      byYou: true,
      text: 'approved the merge',
    });
    expect(
      decisionText(request({ kind: 'package_blocked', payload: { packageKey: 'ui' }, status: 'answered', answer: { choice: 'reassign:a1' } }), nameOf).text
    ).toBe('gave package ui to Atlas');
  });

  it('does not credit the user with requests that lapsed', () => {
    expect(decisionText(request({ kind: 'permission', payload: { agentId: 'a1' }, status: 'expired' }), nameOf)).toEqual({
      byYou: false,
      text: 'Atlas asks for permission · no answer in time',
    });
  });
});
