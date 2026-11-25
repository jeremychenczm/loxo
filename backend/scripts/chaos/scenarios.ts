import type { Scenario } from '@swarmdev/fake-agent';

/**
 * The kinds of run a chaos trial puts through a crash. Each is the build of
 * a solo workshop's one package and plays for about six seconds: long enough
 * that an agent left running by a dead backend would still be at work when
 * the run's retry starts, which is what the double-execution check needs to
 * see. A build that gives no report is asked once more, so those kinds play
 * twice before the workshop waits on a person.
 */
export const RUN_KINDS = ['read', 'comment', 'submit', 'edit-clean', 'edit-dirty'] as const;

/**
 * A workshop on a repository, from its first worktree to its merge: two
 * members side by side, two packages that conflict, the repository's checks.
 * Kept out of RUN_KINDS so the run-kind cells and controls stay as they were.
 */
export const WORKSHOP_KIND = 'workshop';
export type RunKind = (typeof RUN_KINDS)[number] | typeof WORKSHOP_KIND;
export const ALL_KINDS: readonly RunKind[] = [...RUN_KINDS, WORKSHOP_KIND];

export interface RunKindSpec {
  /** Bind the task to a repository, so the run gets a worktree it may edit. */
  repository: boolean;
  /** The repository's setup command and checks, run on each candidate. */
  setupCommand?: string;
  checks?: { name: string; command: string }[];
  /** Start a workshop with this many members instead of waking a single agent. */
  members?: number;
  /** About how long the kind's runs play, for the trial's check time and, by default, its kill window. */
  durationMs: number;
  /**
   * How long after the agent first starts a random kill or stop may land.
   * A kind asked again for its report ends its first turn well before its
   * duration, and a stop between two turns has nothing to hand off.
   */
  faultWindowMs?: number;
  /** `tag` keeps timeline entries unique per trial. */
  scenario(tag: string): Scenario;
}

const DURATION_MS = 6_000;

const turn = (steps: Scenario['turns'][number]['steps']): Scenario => ({ turns: [{ steps }] });

/** One package each, in the same file; the trial names its members "Chaos member 1" (the lead) and up. */
const chaosPlan = (tag: string) => ({
  summary: `Plan ${tag}`,
  packages: [
    { key: 'main', title: 'The trial change', owner: 'Chaos member 1', area: 'shared.txt', acceptance: ['It runs'] },
    { key: 'side', title: 'The other change', owner: 'Chaos member 2', area: 'shared.txt', acceptance: ['It runs'] },
  ],
  integration: 'Both packages write shared.txt; the second in resolves.',
  verification: 'The trial checks.',
});

export const RUN_KIND_SPECS: Record<RunKind, RunKindSpec> = {
  read: {
    repository: false,
    durationMs: 2 * DURATION_MS + 2_000,
    faultWindowMs: DURATION_MS,
    scenario: () =>
      turn([
        { say: 'Reading the brief. ' },
        { sleep: 2_000 },
        { say: 'Still reading. ' },
        { sleep: 2_000 },
        { say: 'Nothing to change.' },
        { sleep: 2_000 },
      ]),
  },
  comment: {
    repository: false,
    durationMs: 2 * DURATION_MS + 2_000,
    faultWindowMs: DURATION_MS,
    scenario: (tag) =>
      turn([
        { sleep: 1_500 },
        { mcp: { tool: 'comment_on_task', args: { body: `Progress note ${tag}` } } },
        { sleep: 3_000 },
        { say: 'Noted progress.' },
        { sleep: 1_500 },
      ]),
  },
  submit: {
    repository: false,
    durationMs: DURATION_MS + 2_000,
    faultWindowMs: DURATION_MS,
    scenario: (tag) =>
      turn([
        { sleep: 1_500 },
        { mcp: { tool: 'submit_result', args: { summary: `Result ${tag}` } } },
        { sleep: 3_000 },
        { say: 'Submitted.' },
        { sleep: 1_500 },
      ]),
  },
  'edit-clean': {
    repository: true,
    durationMs: 2 * DURATION_MS + 4_000,
    faultWindowMs: DURATION_MS,
    scenario: () => turn([{ sleep: 3_000 }, { say: 'Looked around; nothing to edit.' }, { sleep: 3_000 }]),
  },
  // After the platform runs: both members explore at once, the lead plans, the other member approves,
  // and each builds a package at the same time, writing shared.txt as only their worktree would; the
  // platform branches each before and checkpoints and merges it after. The second package in conflicts,
  // so its owner resolves it in their worktree (the same write takes the conflict markers away) and the
  // platform commits the resolution and merges it. The platform then takes the candidate and runs the
  // repository's checks, both members verify and sign it, each in their own worktree, and it waits on a
  // person's approval and then the merge. Each turn reads the task first, so what each member was shown
  // is witnessed, then calls every report tool; only its phase's is offered.
  workshop: {
    repository: true,
    members: 2,
    setupCommand: 'git status --short',
    checks: [{ name: 'head', command: 'git log -1 --format=%H' }],
    durationMs: 8 * DURATION_MS + 12_000,
    scenario: (tag) =>
      turn([
        { mcp: { tool: 'get_task' } },
        { say: 'Looking around the repository. ' },
        { sleep: 1_500 },
        { whenOffered: { tool: 'submit_result', steps: [{ writeFile: { path: 'shared.txt', content: 'written in {{cwdName}}\n' } }] } },
        { mcp: { tool: 'submit_exploration', args: { summary: `Exploration ${tag} in {{cwdName}}` } } },
        { mcp: { tool: 'submit_plan', args: chaosPlan(tag) } },
        { mcp: { tool: 'submit_plan_review', args: { verdict: 'approve' } } },
        { mcp: { tool: 'submit_result', args: { summary: `Built ${tag} in {{cwdName}}` } } },
        { mcp: { tool: 'submit_verification', args: { summary: `Verified ${tag} in {{cwdName}}` } } },
        { mcp: { tool: 'submit_sign_off', args: { decision: 'sign' } } },
        { sleep: 3_000 },
        { say: 'Reported.' },
        { sleep: 1_500 },
      ]),
  },
  'edit-dirty': {
    repository: true,
    durationMs: 2 * DURATION_MS + 4_000,
    faultWindowMs: DURATION_MS,
    scenario: (tag) =>
      turn([
        { sleep: 1_500 },
        { writeFile: { path: 'chaos.txt', content: `written by ${tag}\n` } },
        { sleep: 3_000 },
        { say: 'Changed a file.' },
        { sleep: 1_500 },
      ]),
  },
};
