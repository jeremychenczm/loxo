import { apiFetch } from '@/lib/api';
import type {
  ConnectCode,
  Connection,
  ConnectionRecord,
  Decision,
  Goal,
  InvitableRole,
  Invite,
  Member,
  Project,
  ProjectInvitePreview,
  SharedResource,
  Work,
} from './types';

const BASE = '/api/workspace';
const post = (body?: unknown): RequestInit => ({ method: 'POST', body: JSON.stringify(body ?? {}) });

export const fetchProjects = () => apiFetch<{ projects: Project[] }>(`${BASE}/projects`).then((r) => r.projects);

export const fetchProject = (id: string) => apiFetch<{ project: Project }>(`${BASE}/projects/${id}`).then((r) => r.project);

export const createProject = (input: { name?: string; repository: string }) =>
  apiFetch<{ project: Project }>(`${BASE}/projects`, post(input)).then((r) => r.project);

/** Open works, then ended ones up to a limit; `all` includes both. */
export const fetchWorks = (projectId: string, state: 'open' | 'all' = 'all') =>
  apiFetch<{ works: Work[] }>(`${BASE}/projects/${projectId}/works?state=${state}`).then((r) => r.works);

export const endWork = (work: Pick<Work, 'id' | 'version'>, result: string | null) =>
  apiFetch<{ work: Work }>(`${BASE}/works/${work.id}`, {
    method: 'PATCH',
    body: JSON.stringify({ baseVersion: work.version, end: { result } }),
  }).then((r) => r.work);

export const fetchGoals = (projectId: string) =>
  apiFetch<{ goals: Goal[] }>(`${BASE}/projects/${projectId}/goals`).then((r) => r.goals);

export const proposeGoal = (projectId: string, text: string) =>
  apiFetch<{ goal: Goal }>(`${BASE}/projects/${projectId}/goals`, post({ text })).then((r) => r.goal);

/** `activeGoal` is the number of the goal the person saw as active, 0 when none was. */
export const confirmGoal = (projectId: string, goalId: string, activeGoal: number) =>
  apiFetch<{ goal: Goal }>(`${BASE}/projects/${projectId}/goals/${goalId}/confirm`, post({ activeGoal })).then((r) => r.goal);

export const withdrawGoal = (projectId: string, goalId: string) =>
  apiFetch<{ goal: Goal }>(`${BASE}/projects/${projectId}/goals/${goalId}/withdraw`, post()).then((r) => r.goal);

/** All decisions, or those whose scope covers `path` (a file or folder, as agents search them). */
export const fetchDecisions = (projectId: string, path?: string) =>
  apiFetch<{ decisions: Decision[] }>(
    `${BASE}/projects/${projectId}/decisions${path ? `?path=${encodeURIComponent(path)}` : ''}`
  ).then((r) => r.decisions);

export interface DecisionDraft {
  text: string;
  reason: string | null;
  /** Either the whole team or a list of path patterns. */
  team: boolean;
  paths: string[];
  replaces: number | null;
}

export const proposeDecision = (projectId: string, draft: DecisionDraft) =>
  apiFetch<{ decision: Decision }>(
    `${BASE}/projects/${projectId}/decisions`,
    post({
      text: draft.text,
      reason: draft.reason,
      ...(draft.team ? { team: true } : { paths: draft.paths }),
      replaces: draft.replaces,
    })
  ).then((r) => r.decision);

export const confirmDecision = (projectId: string, decisionId: string) =>
  apiFetch<{ decision: Decision }>(`${BASE}/projects/${projectId}/decisions/${decisionId}/confirm`, post()).then(
    (r) => r.decision
  );

export const withdrawDecision = (projectId: string, decisionId: string, reason: string) =>
  apiFetch<{ decision: Decision }>(`${BASE}/projects/${projectId}/decisions/${decisionId}/withdraw`, post({ reason })).then(
    (r) => r.decision
  );

export const fetchMembers = (projectId: string) =>
  apiFetch<{ members: Member[] }>(`${BASE}/projects/${projectId}/members`).then((r) => r.members);

export const changeRole = (projectId: string, userId: string, role: InvitableRole) =>
  apiFetch<{ member: Member }>(`${BASE}/projects/${projectId}/members/${userId}`, {
    method: 'PATCH',
    body: JSON.stringify({ role }),
  }).then((r) => r.member);

export const removeMember = (projectId: string, userId: string) =>
  apiFetch<void>(`${BASE}/projects/${projectId}/members/${userId}`, { method: 'DELETE' });

export const leaveProject = (projectId: string) => apiFetch<void>(`${BASE}/projects/${projectId}/leave`, post());

export const fetchInvites = (projectId: string) =>
  apiFetch<{ invites: Invite[] }>(`${BASE}/projects/${projectId}/invites`).then((r) => r.invites);

export const createInvite = (projectId: string, role: InvitableRole, expiresInDays: 1 | 7 | 30) =>
  apiFetch<{ invite: Invite; token: string }>(`${BASE}/projects/${projectId}/invites`, post({ role, expiresInDays }));

export const revokeInvite = (projectId: string, inviteId: string) =>
  apiFetch<void>(`${BASE}/projects/${projectId}/invites/${inviteId}`, { method: 'DELETE' });

export const fetchProjectInvite = (token: string) =>
  apiFetch<ProjectInvitePreview>(`${BASE}/invites/${encodeURIComponent(token)}`);

export const acceptProjectInvite = (token: string) =>
  apiFetch<{ projectId: string; role: string; alreadyMember: boolean }>(
    `${BASE}/invites/${encodeURIComponent(token)}/accept`,
    post()
  );

export const createConnectCode = (projectId: string) =>
  apiFetch<ConnectCode>(`${BASE}/projects/${projectId}/connect-codes`, post());

/** Connections with their hook activity; recently revoked ones are included for the connections page. */
export const fetchConnections = (projectId: string) =>
  apiFetch<{ connections: Connection[] }>(`${BASE}/projects/${projectId}/connections?include=revoked`).then(
    (r) => r.connections
  );

export const fetchConnectionRecord = (connectionId: string) =>
  apiFetch<ConnectionRecord>(`${BASE}/connections/${connectionId}/record`);

export const setConnectionPaused = (connectionId: string, paused: boolean) =>
  apiFetch<{ connection: Connection }>(`${BASE}/connections/${connectionId}/${paused ? 'pause' : 'resume'}`, post());

export const revokeConnection = (connectionId: string) =>
  apiFetch<{ connection: Connection }>(`${BASE}/connections/${connectionId}/revoke`, post());

/** Shared files with their recent versions and the works that use them, most recently updated first. */
export const fetchFiles = (projectId: string) =>
  apiFetch<{ resources: SharedResource[] }>(`${BASE}/projects/${projectId}/files`).then((r) => r.resources);

/** The newest event number; a change means something in the project moved. */
export const fetchLastSeq = (projectId: string, after: number) =>
  apiFetch<{ lastSeq: number }>(`${BASE}/projects/${projectId}/events?after=${after}&limit=1`).then((r) => r.lastSeq);
