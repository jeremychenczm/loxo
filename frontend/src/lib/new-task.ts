import type { Playbook } from './workshop';

const TITLE_LIMIT = 80;
// A sentence break this early is more likely an abbreviation ("e.g.", "v2.") than the end of a sentence.
const MIN_SENTENCE = 12;

function firstSentence(line: string): string {
  const boundary = /[.!?](?=\s)/g;
  for (let match = boundary.exec(line); match; match = boundary.exec(line)) {
    if (match.index >= MIN_SENTENCE) return line.slice(0, match.index + 1);
  }
  return line;
}

/** A task title drawn from the request: the first sentence of its first line, kept to one short line. */
export function titleFromRequest(text: string): string {
  const line = text
    .split('\n')
    .map((l) => l.trim())
    .find(Boolean);
  if (!line) return '';
  const plain = line.replace(/^(#{1,6}\s+|[-*]\s+|\d+[.)]\s+)/, '');
  const sentence = firstSentence(plain).replace(/[.,;:]+$/, '');
  if (sentence.length <= TITLE_LIMIT) return sentence;
  const cut = sentence.slice(0, TITLE_LIMIT);
  const space = cut.lastIndexOf(' ');
  return `${(space > TITLE_LIMIT / 2 ? cut.slice(0, space) : cut).replace(/[\s.,;:]+$/, '')}…`;
}

/** Who works on a new task. The crew never includes the lead. */
export interface CrewChoice {
  /** On: the build playbook, where the crew plans together first. Off: solo, the lead alone. */
  planFirst: boolean;
  leadAgentId: string | null;
  crewAgentIds: string[];
}

/** The last choice when its agents still exist; otherwise the first agent leads and the next one joins. */
export function defaultChoice(agentIds: string[], saved: Partial<CrewChoice> | null): CrewChoice {
  const known = new Set(agentIds);
  const lead = saved?.leadAgentId && known.has(saved.leadAgentId) ? saved.leadAgentId : (agentIds[0] ?? null);
  const kept = (saved?.crewAgentIds ?? []).filter((id) => known.has(id) && id !== lead);
  const fallback = agentIds.find((id) => id !== lead);
  return {
    planFirst: saved?.planFirst ?? true,
    leadAgentId: lead,
    crewAgentIds: kept.length > 0 ? kept : fallback ? [fallback] : [],
  };
}

/** A crew member promoted to lead trades places with the old lead. */
export function withLead(choice: CrewChoice, leadAgentId: string): CrewChoice {
  if (leadAgentId === choice.leadAgentId) return choice;
  const promoted = choice.crewAgentIds.includes(leadAgentId);
  const crew = choice.crewAgentIds.filter((id) => id !== leadAgentId);
  return {
    ...choice,
    leadAgentId,
    crewAgentIds: promoted && choice.leadAgentId ? [...crew, choice.leadAgentId] : crew,
  };
}

/** Applies a saved crew: the lead stays, everyone else in the saved crew joins. */
export function withSavedCrew(choice: CrewChoice, agentIds: string[]): CrewChoice {
  const lead = choice.leadAgentId ?? agentIds[0] ?? null;
  return { ...choice, leadAgentId: lead, crewAgentIds: agentIds.filter((id) => id !== lead) };
}

/** Whether the crew is exactly what applying the saved crew would give; the lead does not count. */
export function usesSavedCrew(choice: CrewChoice, agentIds: string[]): boolean {
  const others = agentIds.filter((id) => id !== choice.leadAgentId);
  return others.length === choice.crewAgentIds.length && others.every((id) => choice.crewAgentIds.includes(id));
}

export function rosterOf(choice: CrewChoice): {
  playbook: Exclude<Playbook, 'legacy'>;
  leadAgentId: string | null;
  memberAgentIds: string[];
} {
  const lead = choice.leadAgentId ? [choice.leadAgentId] : [];
  return choice.planFirst
    ? { playbook: 'build', leadAgentId: choice.leadAgentId, memberAgentIds: [...lead, ...choice.crewAgentIds] }
    : { playbook: 'solo', leadAgentId: choice.leadAgentId, memberAgentIds: lead };
}

/** What still has to change before the task can start, or null when the choice is complete. */
export function crewProblem(choice: CrewChoice, agentCount: number): string | null {
  if (agentCount === 0) return 'Create an agent first';
  if (!choice.leadAgentId) return 'Choose a lead';
  if (choice.planFirst && choice.crewAgentIds.length === 0) {
    return agentCount < 2 ? 'Planning as a team needs a second agent' : 'Add an agent to the crew';
  }
  return null;
}
