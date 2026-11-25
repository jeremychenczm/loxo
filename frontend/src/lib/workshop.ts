import { apiFetch } from './api';
import type { Task } from './tasks';

export type Playbook = 'legacy' | 'build' | 'solo';

export type WorkshopPhase =
  | 'brief'
  | 'explore'
  | 'plan'
  | 'plan_review'
  | 'build'
  | 'check'
  | 'verify'
  | 'triage'
  | 'fix'
  | 'sign_off'
  | 'approval'
  | 'merge'
  | 'done'
  | 'stopped';

export interface WorkshopMember {
  agentId: string;
  name: string;
  lead: boolean;
  skipped: boolean;
  /** The member's unfinished dispatch, if any. */
  activity: { phase: WorkshopPhase; purpose: string; packageKey: string; status: string } | null;
}

export interface WorkshopPackage {
  key: string;
  title: string;
  ownerAgentId: string | null;
  area: string;
  dependsOn: string[];
  acceptance: string[];
  status: string;
  cycle: number;
  attempt: number;
  branch: string | null;
  startCommit: string | null;
  headCommit: string | null;
}

export interface WorkshopCheck {
  name: string;
  status: string;
  exitCode: number | null;
  durationMs: number;
  log: string;
}

export interface WorkshopCandidate {
  id: string;
  version: number;
  cycle: number;
  commit: string;
  status: string;
  checks: WorkshopCheck[];
}

export interface WorkshopFinding {
  id: string;
  cycle: number;
  source: string;
  authorAgentId: string | null;
  packageKey: string | null;
  severity: string;
  title: string;
  body: string;
  status: string;
  triageReason: string | null;
}

export interface WorkshopReport {
  agentId: string | null;
  phase: WorkshopPhase;
  purpose: string;
  cycle: number;
  packageKey: string;
  status: string;
  report: Record<string, unknown> | null;
}

export interface WorkshopView {
  playbook: Exclude<Playbook, 'legacy'>;
  phase: WorkshopPhase | null;
  cycle: number;
  round: number;
  members: WorkshopMember[];
  plan: { version: number; source: string; summary: string; integration: string; verification: string } | null;
  packages: WorkshopPackage[];
  candidates: WorkshopCandidate[];
  findings: WorkshopFinding[];
  signoffs: { candidateId: string; agentId: string | null }[];
  reports: WorkshopReport[];
  transitions: { toPhase: WorkshopPhase; cycle: number; createdAt: string }[];
}

export interface WorkshopDiff {
  from: string;
  to: string;
  diff: string;
  truncated: boolean;
}

export function fetchWorkshop(taskId: string) {
  return apiFetch<{ workshop: WorkshopView }>(`/api/tasks/${taskId}/workshop`);
}

/** A package's changes since it started, or the latest candidate's against the base. */
export function fetchWorkshopDiff(taskId: string, packageKey?: string) {
  const query = packageKey ? `?package=${encodeURIComponent(packageKey)}` : '';
  return apiFetch<WorkshopDiff>(`/api/tasks/${taskId}/workshop/diff${query}`);
}

export function startWorkshop(taskId: string) {
  return apiFetch<{ task: Task }>(`/api/tasks/${taskId}/start`, { method: 'POST' });
}

export function stopWorkshop(taskId: string) {
  return apiFetch<{ task: Task }>(`/api/tasks/${taskId}/stop`, { method: 'POST' });
}

/** The phases a playbook goes through, in order, for the progress rail. */
export function phasesOf(playbook: Exclude<Playbook, 'legacy'>): WorkshopPhase[] {
  return playbook === 'solo'
    ? ['brief', 'build', 'check', 'fix', 'approval', 'merge', 'done']
    : ['brief', 'explore', 'plan', 'plan_review', 'build', 'check', 'verify', 'triage', 'fix', 'sign_off', 'approval', 'merge', 'done'];
}

export const PHASE_LABEL: Record<WorkshopPhase, string> = {
  brief: 'Brief',
  explore: 'Explore',
  plan: 'Plan',
  plan_review: 'Plan review',
  build: 'Build',
  check: 'Check',
  verify: 'Verify',
  triage: 'Triage',
  fix: 'Fix',
  sign_off: 'Sign-off',
  approval: 'Approval',
  merge: 'Merge',
  done: 'Done',
  stopped: 'Stopped',
};
