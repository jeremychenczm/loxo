import type { HumanRequest } from './human-requests';

type NameOf = (agentId: string | null) => string;

export interface RequestCopy {
  title: string;
  detail: string | null;
  /** The agent's own words, quoted as given. */
  quote: string | null;
  /** A command shown as code. */
  command: string | null;
  /** Extra lines such as file paths or one question per member. */
  lines: string[];
  /** What happens when the request runs out of time, if it can. */
  timeout: string | null;
}

export type ChoiceTone = 'primary' | 'secondary' | 'danger';

export interface ChoiceCopy {
  label: string;
  hint: string;
  tone: ChoiceTone;
}

const CHOICES: Record<string, ChoiceCopy> = {
  approve: { label: 'Approve and merge', hint: 'Merge this candidate into the base branch', tone: 'primary' },
  request_changes: {
    label: 'Ask for changes',
    hint: 'Say what to change; the owners fix it before you are asked again',
    tone: 'secondary',
  },
  allow: { label: 'Allow', hint: 'Let the agent go ahead', tone: 'primary' },
  deny: { label: 'Deny', hint: 'Refuse; the agent carries on without it', tone: 'secondary' },
  continue: { label: 'Continue', hint: 'Run again on the worktree as it is now', tone: 'primary' },
  discard: { label: 'Discard changes', hint: 'Put the worktree back the way the run found it, then run again', tone: 'danger' },
  retry: { label: 'Retry', hint: 'Try again; you can leave a note', tone: 'primary' },
  skip: { label: 'Skip', hint: 'Go on without it', tone: 'secondary' },
  proceed: { label: 'Go ahead', hint: 'Build with the plan as it stands', tone: 'primary' },
  keep: { label: 'Keep changes', hint: 'Take the worktree as it is and go on', tone: 'primary' },
  another_round: { label: 'Another round', hint: 'Fix the accepted findings once more', tone: 'primary' },
  sign_off: { label: 'Sign off as is', hint: 'Go to sign-off with the known issues', tone: 'secondary' },
  stop: { label: 'Stop', hint: 'End the workshop here', tone: 'danger' },
};

const REASSIGN = 'reassign:';

export function choiceCopy(choice: string, nameOf: NameOf): ChoiceCopy {
  if (choice.startsWith(REASSIGN)) {
    return {
      label: `Give it to ${nameOf(choice.slice(REASSIGN.length))}`,
      hint: 'Another member takes the work over',
      tone: 'secondary',
    };
  }
  return CHOICES[choice] ?? { label: choice.replace(/_/g, ' '), hint: '', tone: 'secondary' };
}

/** Whether a choice takes a note: required to ask for changes, optional on a retry. */
export function noteFor(choice: string): 'required' | 'optional' | null {
  if (choice === 'request_changes') return 'required';
  if (choice === 'retry') return 'optional';
  return null;
}

const text = (value: unknown): string | null => (typeof value === 'string' && value.trim() ? value.trim() : null);

function count(value: unknown, noun: string): string | null {
  return typeof value === 'number' ? `${value} ${noun}${value === 1 ? '' : 's'}` : null;
}

const PHASE_WORDS: Record<string, string> = { plan_review: 'plan review', sign_off: 'sign-off' };

function stuckBecause(p: Record<string, unknown>, nameOf: NameOf): string {
  const who = nameOf(text(p.agentId));
  switch (p.cause) {
    case 'blocked':
      return `${who} reported it blocked.`;
    case 'failed':
      return `${who}'s run failed.`;
    case 'cancelled':
      return `${who} ran out of time.`;
    case 'no_report':
      return `${who} gave no report, even when asked again.`;
    case 'operation_failed':
      return `Loxo could not ${String(p.operation ?? 'finish an operation').replace(/_/g, ' ')}.`;
    case 'owner_removed':
      return 'Its owner was removed from the crew.';
    case 'owner_skipped':
      return 'Its owner no longer takes part.';
    case 'dependency_skipped':
      return `It depends on ${Array.isArray(p.dependencies) ? p.dependencies.join(', ') : 'a package'}, which was skipped.`;
    default:
      return String(p.cause ?? 'It cannot go on.');
  }
}

export function requestCopy(request: HumanRequest, nameOf: NameOf): RequestCopy {
  const p = request.payload;
  const copy: RequestCopy = { title: '', detail: null, quote: null, command: null, lines: [], timeout: null };
  switch (request.kind) {
    case 'approval': {
      const issues = count(p.knownIssues, 'known issue');
      copy.title = 'Ready for your approval';
      copy.detail = p.candidateId
        ? `Every member signed candidate ${String(p.version ?? '')}. Approving merges it into the base branch.`
        : 'Approve the work to finish the workshop.';
      if (issues && (p.knownIssues as number) > 0) copy.detail += ` ${issues} still open.`;
      return copy;
    }
    case 'input': {
      const questions = Array.isArray(p.questions)
        ? (p.questions as { agentId?: string; question?: string }[])
        : [{ agentId: text(p.agentId) ?? undefined, question: text(p.question) ?? '' }];
      copy.title =
        questions.length === 1
          ? `${nameOf(questions[0]?.agentId ?? null)} has a question`
          : `${questions.length} questions from the crew`;
      if (questions.length === 1) copy.quote = questions[0]?.question ?? null;
      else copy.lines = questions.map((q) => `${nameOf(q.agentId ?? null)}: ${q.question ?? ''}`);
      copy.timeout = 'goes on without an answer';
      return copy;
    }
    case 'permission': {
      copy.title = `${nameOf(text(p.agentId))} asks for permission`;
      copy.detail = text(p.title) ?? text(p.toolKind) ?? 'A tool call';
      copy.command = text(p.command);
      copy.lines = Array.isArray(p.paths) ? p.paths.filter((x): x is string => typeof x === 'string') : [];
      copy.quote = text(p.reason);
      copy.timeout = 'is denied';
      return copy;
    }
    case 'retry': {
      const facts = [count(p.controlPlaneWrites, 'platform write'), count(p.changedFiles, 'changed file')].filter(Boolean);
      copy.title = `${text(p.agentName) ?? 'An agent'}'s run was interrupted`;
      copy.detail = `Loxo lost track of the run partway through${facts.length > 0 ? ` (${facts.join(', ')})` : ''}.`;
      copy.timeout = 'stops';
      return copy;
    }
    case 'package_blocked':
      copy.title = `Work package ${text(p.packageKey) ?? ''} can't go on`;
      copy.detail = stuckBecause(p, nameOf);
      copy.quote = text(p.reason);
      return copy;
    case 'workspace_recovery':
      copy.title = `${nameOf(text(p.agentId))}'s worktree is locked`;
      copy.detail = 'A run there lost its owner, and the agent may have kept writing. Keep what is there, or put it back.';
      return copy;
    case 'member_failed': {
      const phase = String(p.phase ?? '');
      copy.title = `${nameOf(text(p.agentId))} failed during ${PHASE_WORDS[phase] ?? phase}`;
      copy.detail = `It gave no usable report (${String(p.outcome ?? 'no report').replace(/_/g, ' ')}).`;
      return copy;
    }
    case 'plan_dispute':
      copy.title = 'The plan is still disputed';
      copy.detail = `Members still object to version ${String(p.version ?? '')} after it was revised.`;
      return copy;
    case 'fix_limit':
      copy.title = 'Fix limit reached';
      copy.detail = `${count(p.accepted, 'accepted finding') ?? 'Findings'} still open after ${String(p.cycle ?? '')} rounds.`;
      return copy;
    case 'base_drift':
      copy.title = "The merge didn't go through";
      copy.detail = 'The base branch probably moved under it.';
      copy.quote = text(p.error);
      return copy;
    case 'engine_error':
      copy.title = 'The workshop stopped on an error';
      copy.quote = text(p.error);
      return copy;
    default:
      copy.title = request.kind.replace(/_/g, ' ');
      copy.quote = text(p.error);
      return copy;
  }
}

/** How a closed request reads on the timeline; `byYou` lines start with the user's name. */
export function decisionText(request: HumanRequest, nameOf: NameOf): { byYou: boolean; text: string } {
  const copy = requestCopy(request, nameOf);
  if (request.status === 'expired') return { byYou: false, text: `${copy.title} · no answer in time` };
  if (request.status === 'cancelled') return { byYou: false, text: `${copy.title} · no longer needed` };
  const choice = request.answer?.choice ?? '';
  const p = request.payload;
  const pkg = text(p.packageKey);
  if (request.kind === 'input') return { byYou: true, text: 'answered the question' };
  if (choice.startsWith(REASSIGN)) {
    return { byYou: true, text: `gave ${pkg ? `package ${pkg}` : 'the work'} to ${nameOf(choice.slice(REASSIGN.length))}` };
  }
  const phrases: Record<string, string> = {
    approve: 'approved the merge',
    request_changes: 'asked for changes',
    allow: `allowed ${nameOf(text(p.agentId))} to go ahead`,
    deny: `denied ${nameOf(text(p.agentId))}'s request`,
    continue: 'let the interrupted run go on',
    discard: "discarded the interrupted run's changes",
    retry: request.kind === 'package_blocked' && pkg ? `asked to retry package ${pkg}` : 'asked for a retry',
    skip: request.kind === 'package_blocked' && pkg ? `skipped package ${pkg}` : `went on without ${nameOf(text(p.agentId))}`,
    proceed: 'went ahead with the plan',
    keep: 'kept the worktree as it was',
    another_round: 'asked for another round of fixes',
    sign_off: 'sent it to sign-off as is',
    stop: request.kind === 'retry' ? 'stopped the interrupted run' : 'stopped the workshop',
  };
  return { byYou: true, text: phrases[choice] ?? `chose ${choiceCopy(choice, nameOf).label.toLowerCase()}` };
}
