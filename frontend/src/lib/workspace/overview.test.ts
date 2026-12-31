import { describe, expect, it } from 'vitest';
import { agentLabel, authorLabel, buildOverview, changedFolders, needsYouCount, planProgress, workNote } from './overview';
import type { Decision, Goal, Work } from './types';

const now = Date.parse('2026-12-25T13:00:00Z');
const minutesAgo = (m: number) => new Date(now - m * 60_000).toISOString();

const jeremy = { userId: 'u-jeremy', username: 'jeremy' };
const mike = { userId: 'u-mike', username: 'mike' };

function work(id: string, fields: Partial<Work> = {}): Work {
  return {
    id,
    projectId: 'p',
    branch: `branch-${id}`,
    owner: jeremy,
    agent: { connectionId: `c-${id}`, client: 'codex', name: null, status: 'active' },
    summary: null,
    plan: [],
    waitingFor: null,
    result: null,
    status: 'working',
    version: 1,
    lastCommit: null,
    seenSeq: 0,
    lastActivityAt: minutesAgo(1),
    createdAt: minutesAgo(60),
    endedAt: null,
    ...fields,
  };
}

const draftGoal = { id: 'g3', number: 3, status: 'draft' } as Goal;
const draftDecision = { id: 'd6', number: 6, status: 'draft' } as Decision;
const confirmed = { id: 'd5', number: 5, status: 'confirmed' } as Decision;

describe('buildOverview', () => {
  const works = [
    work('mine-waiting', { status: 'waiting', lastActivityAt: minutesAgo(6) }),
    work('theirs-waiting', { status: 'waiting', owner: mike, waitingFor: 'decision #6' }),
    work('working-old', { status: 'working', lastActivityAt: minutesAgo(9) }),
    work('working-new', { status: 'working', lastActivityAt: minutesAgo(2), owner: mike }),
    work('quiet', { status: 'silent', lastActivityAt: minutesAgo(47) }),
    work('done', { status: 'turn_done' }),
    work('ended-today', { status: 'ended', endedAt: minutesAgo(120) }),
    work('ended-long-ago', { status: 'ended', endedAt: minutesAgo(60 * 30) }),
  ];

  it('puts only the viewer’s own waiting works under needs you, and others’ under waiting on teammates', () => {
    const overview = buildOverview({ works, goals: [], decisions: [], viewerId: jeremy.userId, role: 'write', now });
    expect(overview.needsYou.map((w) => w.id)).toEqual(['mine-waiting']);
    expect(overview.waitingOnOthers.map((w) => w.id)).toEqual(['theirs-waiting']);
    expect(overview.working.map((w) => w.id)).toEqual(['working-new', 'working-old']);
    expect(overview.silent.map((w) => w.id)).toEqual(['quiet']);
    expect(overview.finished.map((w) => w.id).sort()).toEqual(['done', 'ended-today']);
  });

  it('shows drafts to confirm only to maintainers and up', () => {
    const input = { works: [], goals: [draftGoal], decisions: [draftDecision, confirmed], viewerId: jeremy.userId, now };
    expect(buildOverview({ ...input, role: 'write' })).toMatchObject({ goalDrafts: [], decisionDrafts: [] });
    const maintainer = buildOverview({ ...input, role: 'maintain' });
    expect(maintainer.goalDrafts).toEqual([draftGoal]);
    expect(maintainer.decisionDrafts).toEqual([draftDecision]);
    expect(needsYouCount(maintainer)).toBe(2);
  });
});

describe('labels', () => {
  it('names agents from the viewer’s side', () => {
    expect(agentLabel({ client: 'codex', name: null }, jeremy, jeremy.userId)).toBe('Your Codex');
    expect(agentLabel({ client: 'claude-code', name: 'desk' }, mike, jeremy.userId)).toBe("mike's Claude Code (desk)");
    expect(agentLabel({ client: 'codex', name: null }, { userId: 'u', username: 'james' }, null)).toBe("james' Codex");
  });

  it('says who proposed something', () => {
    const agentRef = { connectionId: 'c', client: 'codex' as const, name: null };
    expect(authorLabel({ proposedBy: mike, proposedByAgent: agentRef }, jeremy.userId)).toBe("mike's Codex");
    expect(authorLabel({ proposedBy: jeremy, proposedByAgent: null }, jeremy.userId)).toBe('You');
    expect(authorLabel({ proposedBy: null, proposedByAgent: null }, jeremy.userId)).toBe('Someone who left');
  });
});

describe('workNote', () => {
  const as = (w: Work, hooksSilent = false) => workNote(w, { viewerId: jeremy.userId, hooksSilent, now });

  it('tells the owner of a waiting agent to answer the prompt on their computer', () => {
    expect(as(work('a', { status: 'waiting' }))).toEqual({
      text: 'Waiting for you at a permission prompt. Answer it in Codex on your computer.',
      tone: 'hot',
    });
    expect(as(work('b', { status: 'waiting', owner: mike })).text).toBe("Waiting at a permission prompt on mike's computer");
    expect(as(work('c', { status: 'waiting', owner: mike, waitingFor: 'decision #6' }))).toEqual({
      text: 'Waiting: decision #6',
      tone: 'active',
    });
  });

  it('tells apart a quiet agent whose hooks report from one whose hooks never did', () => {
    const quiet = work('q', { status: 'silent', lastActivityAt: minutesAgo(47) });
    expect(as(quiet).text).toBe('No events for 47 minutes in the middle of a turn. The computer may be asleep.');
    expect(as(quiet, true).text).toBe('No update for 47 minutes, and its hooks are not reporting.');
  });

  it('counts the plan step in progress', () => {
    const plan = [
      { text: 'a', status: 'done' as const },
      { text: 'b', status: 'done' as const },
      { text: 'c', status: 'in_progress' as const },
      { text: 'd', status: 'pending' as const },
    ];
    expect(planProgress(plan)).toEqual({ steps: 4, done: 2, current: 3 });
    expect(as(work('w', { plan })).text).toBe('Working, step 3 of 4');
  });
});

describe('changedFolders', () => {
  it('folds files into their folders, most recent first, keeping root files as they are', () => {
    expect(
      changedFolders(['backend/src/orders/format.ts', 'backend/test/orders/a.test.ts', 'backend/src/orders/export.ts', 'README.md'])
    ).toEqual(['backend/src/orders/', 'backend/test/orders/', 'README.md']);
  });
});
