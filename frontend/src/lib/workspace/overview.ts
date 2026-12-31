import { atLeast, type RepositoryRole } from '@/lib/members';
import type { AgentClient, AgentRef, Connection, Decision, Goal, PersonRef, PlanStep, Work, WorkStatus } from './types';

export const CLIENT_LABELS: Record<AgentClient, string> = { 'claude-code': 'Claude Code', codex: 'Codex' };

const DAY_MS = 24 * 60 * 60 * 1000;

function possessive(name: string): string {
  return name.endsWith('s') ? `${name}'` : `${name}'s`;
}

/** "Your Codex", "mike's Claude Code"; a named connection adds its name: "Your Codex (desk)". */
export function agentLabel(agent: Pick<AgentRef, 'client' | 'name'>, owner: PersonRef, viewerId: string | null): string {
  const whose = owner.userId === viewerId ? 'Your' : possessive(owner.username);
  return `${whose} ${CLIENT_LABELS[agent.client]}${agent.name ? ` (${agent.name})` : ''}`;
}

/** A person as the viewer reads them: "You", their username, or "Someone who left". */
export function personLabel(person: PersonRef | null, viewerId: string | null): string {
  if (!person) return 'Someone who left';
  return person.userId === viewerId ? 'You' : person.username;
}

/** A label from `personLabel`, `agentLabel` or `authorLabel` placed after the start of a sentence. */
export const inSentence = (label: string) => label.replace(/^(You|Your|Someone)\b/, (word) => word.toLowerCase());

/** Who wrote something: a person, or a person's agent. */
export function authorLabel(
  item: { proposedBy: PersonRef | null; proposedByAgent: AgentRef | null },
  viewerId: string | null
): string {
  if (item.proposedBy && item.proposedByAgent) return agentLabel(item.proposedByAgent, item.proposedBy, viewerId);
  return personLabel(item.proposedBy, viewerId);
}

/** Maintainers and up confirm and withdraw goals and decisions. */
export const canDecide = (role: RepositoryRole | null | undefined) => atLeast(role, 'maintain');
export const canPropose = (role: RepositoryRole | null | undefined) => atLeast(role, 'write');

export interface Overview {
  /** Drafts the viewer may confirm; empty for anyone below maintain. */
  goalDrafts: Goal[];
  decisionDrafts: Decision[];
  /** The viewer's own works waiting on them. */
  needsYou: Work[];
  working: Work[];
  /** Other people's works that wait on someone; the platform cannot tell on whom. */
  waitingOnOthers: Work[];
  silent: Work[];
  /** Turns that finished, and works that ended in the last day. */
  finished: Work[];
}

const byActivity = (a: Work, b: Work) => b.lastActivityAt.localeCompare(a.lastActivityAt) || a.id.localeCompare(b.id);

/** Groups the project by who has to act, in the order the overview shows them. */
export function buildOverview(input: {
  works: Work[];
  goals: Goal[];
  decisions: Decision[];
  viewerId: string | null;
  role: RepositoryRole | null;
  now?: number;
}): Overview {
  const now = input.now ?? Date.now();
  const deciding = canDecide(input.role);
  const of = (status: WorkStatus) => input.works.filter((work) => work.status === status);
  const mine = (work: Work) => work.owner.userId === input.viewerId;
  const waiting = of('waiting');
  const endedRecently = of('ended').filter((work) => work.endedAt && now - new Date(work.endedAt).getTime() < DAY_MS);
  return {
    goalDrafts: deciding ? input.goals.filter((goal) => goal.status === 'draft').sort((a, b) => b.number - a.number) : [],
    decisionDrafts: deciding
      ? input.decisions.filter((decision) => decision.status === 'draft').sort((a, b) => b.number - a.number)
      : [],
    needsYou: waiting.filter(mine).sort(byActivity),
    working: of('working').sort(byActivity),
    waitingOnOthers: waiting.filter((work) => !mine(work)).sort(byActivity),
    silent: of('silent').sort(byActivity),
    finished: [...of('turn_done'), ...endedRecently].sort(byActivity),
  };
}

export const needsYouCount = (overview: Overview) =>
  overview.goalDrafts.length + overview.decisionDrafts.length + overview.needsYou.length;

export function activeGoal(goals: Goal[]): Goal | null {
  return goals.find((goal) => goal.status === 'active') ?? null;
}

export interface PlanProgress {
  steps: number;
  done: number;
  /** One-based position of the step in progress. */
  current: number | null;
}

export function planProgress(plan: PlanStep[]): PlanProgress {
  const index = plan.findIndex((step) => step.status === 'in_progress');
  return {
    steps: plan.length,
    done: plan.filter((step) => step.status === 'done').length,
    current: index === -1 ? null : index + 1,
  };
}

/**
 * Folders of changed files, most recent first: a file's parent folder with a
 * trailing slash, or the file itself at the repository root.
 */
export function changedFolders(paths: string[]): string[] {
  const folders: string[] = [];
  for (const path of paths) {
    const slash = path.lastIndexOf('/');
    const folder = slash === -1 ? path : path.slice(0, slash + 1);
    if (!folders.includes(folder)) folders.push(folder);
  }
  return folders;
}

/** Whether the agent's hooks never reported, so Loxo sees only what the agent writes itself. */
export function hooksSilent(connection: Pick<Connection, 'hooks' | 'status' | 'lastActivityAt'> | undefined): boolean {
  return !!connection && connection.status !== 'revoked' && connection.hooks.sessions === 0;
}

/** The line under a work that says why it sits in its group. */
export function workNote(
  work: Work,
  options: { viewerId: string | null; hooksSilent: boolean; now?: number }
): { text: string; tone: 'hot' | 'active' | 'idle' } {
  const own = work.owner.userId === options.viewerId;
  const client = CLIENT_LABELS[work.agent.client];
  switch (work.status) {
    case 'waiting':
      if (work.waitingFor) return { text: `Waiting: ${work.waitingFor}`, tone: own ? 'hot' : 'active' };
      return own
        ? { text: `Waiting for you at a permission prompt. Answer it in ${client} on your computer.`, tone: 'hot' }
        : { text: `Waiting at a permission prompt on ${possessive(work.owner.username)} computer`, tone: 'active' };
    case 'working': {
      const { steps, current } = planProgress(work.plan);
      return { text: current ? `Working, step ${current} of ${steps}` : 'Working', tone: 'active' };
    }
    case 'silent': {
      const minutes = Math.max(1, Math.floor(((options.now ?? Date.now()) - new Date(work.lastActivityAt).getTime()) / 60_000));
      const span = minutes < 120 ? `${minutes} minutes` : `${Math.floor(minutes / 60)} hours`;
      return options.hooksSilent
        ? { text: `No update for ${span}, and its hooks are not reporting.`, tone: 'idle' }
        : { text: `No events for ${span} in the middle of a turn. The computer may be asleep.`, tone: 'idle' };
    }
    case 'turn_done':
      return { text: own ? 'Turn done. It waits for your next prompt.' : 'Turn done', tone: 'idle' };
    case 'ended':
      return { text: work.result ? `Ended: ${work.result}` : 'Ended', tone: 'idle' };
  }
}

/** The short form of the note for the sidebar. */
export function workShortNote(work: Work, viewerId: string | null): string {
  switch (work.status) {
    case 'waiting':
      if (work.waitingFor) return `Waiting: ${work.waitingFor}`;
      return work.owner.userId === viewerId ? 'Waiting for you' : 'Waiting at a prompt';
    case 'working': {
      const { steps, current } = planProgress(work.plan);
      return current ? `Working, step ${current} of ${steps}` : 'Working';
    }
    case 'silent':
      return 'Gone quiet';
    case 'turn_done':
      return 'Turn done';
    case 'ended':
      return 'Ended';
  }
}
