import type { RepositoryRole } from '@/lib/members';

/** Shapes of the workspace API, as the server sends them (dates are ISO strings). */

export type AgentClient = 'claude-code' | 'codex';
export type ConnectionStatus = 'active' | 'paused' | 'revoked';
export type WorkStatus = 'waiting' | 'working' | 'silent' | 'turn_done' | 'ended';
export type PlanStepStatus = 'pending' | 'in_progress' | 'done';
export type GoalStatus = 'draft' | 'active' | 'superseded' | 'withdrawn';
export type DecisionStatus = 'draft' | 'confirmed' | 'superseded' | 'withdrawn';
export type DecisionScope = 'team' | 'paths';
export type InvitableRole = Exclude<RepositoryRole, 'owner'>;

export interface PersonRef {
  userId: string;
  username: string;
}

export interface Project {
  id: string;
  name: string;
  /** `owner/name` on github.com. */
  repository: string;
  role: RepositoryRole;
  version: number;
  createdAt: string;
  /** Only in the project list. */
  openWorks?: number;
}

export interface AgentRef {
  connectionId: string;
  client: AgentClient;
  name: string | null;
}

export interface PlanStep {
  text: string;
  status: PlanStepStatus;
}

export interface ChangedPaths {
  total: number;
  /** Most recently changed first. */
  recent: string[];
}

export interface Work {
  id: string;
  projectId: string;
  branch: string;
  owner: PersonRef;
  agent: AgentRef & { status: ConnectionStatus };
  summary: string | null;
  plan: PlanStep[];
  waitingFor: string | null;
  result: string | null;
  status: WorkStatus;
  version: number;
  lastCommit: string | null;
  seenSeq: number;
  lastActivityAt: string;
  createdAt: string;
  endedAt: string | null;
  /** Only in the project's work list. */
  changedPaths?: ChangedPaths;
}

export interface Goal {
  id: string;
  number: number;
  text: string;
  status: GoalStatus;
  basedOn: number | null;
  proposedBy: PersonRef | null;
  proposedByAgent: AgentRef | null;
  decidedBy: PersonRef | null;
  decidedAt: string | null;
  createdAt: string;
}

export interface AffectedWork {
  workId: string;
  branch: string;
  owner: PersonRef;
  agent: AgentRef;
  /** Covered files, most recently changed first. */
  paths: string[];
  covered: number;
  lastChangedAt: string;
}

/** Where something Loxo hands out stands for one open work. */
export type DeliveryState = 'delivered' | 'pending' | 'unreachable' | 'later';
/** The hook event it went out with. */
export type DeliveryMoment = 'session_start' | 'prompt' | 'tool' | 'stop';
/** Why it has not reached a work yet, which also says when it will. */
export type PendingReason =
  | 'handed_over'
  | 'paused'
  | 'next_session'
  | 'on_touch'
  | 'working'
  | 'turn_done'
  | 'waiting'
  | 'silent';

export interface Delivery {
  state: DeliveryState;
  /** Delivered: when it was put into the session. Handed over: when it was handed over. */
  at: string | null;
  moment: DeliveryMoment | null;
  reason: PendingReason | null;
}

export interface WorkDelivery extends Delivery {
  workId: string;
  branch: string;
  owner: PersonRef;
  agent: AgentRef;
  lastActivityAt: string;
}

export interface DecisionDelivery {
  /** Works that should have it now: delivered or not yet. */
  needed: number;
  delivered: number;
  /** Not yet delivered first, then delivered, unreachable, not needed yet. */
  works: WorkDelivery[];
}

export interface Decision {
  id: string;
  number: number;
  text: string;
  reason: string | null;
  scope: DecisionScope;
  paths: string[];
  status: DecisionStatus;
  replaces: number | null;
  replacedBy: number | null;
  proposedBy: PersonRef | null;
  proposedByAgent: AgentRef | null;
  proposedInWork: { workId: string; branch: string } | null;
  commit: string | null;
  decidedBy: PersonRef | null;
  decidedAt: string | null;
  withdrawReason: string | null;
  createdAt: string;
  /** Open works whose changed files it covers; null for team-wide decisions and for history. */
  affectedWorks: AffectedWork[] | null;
  /** Which open works a confirmed decision reached; null for drafts and history. */
  delivery: DecisionDelivery | null;
}

export interface Member {
  userId: string;
  username: string;
  role: RepositoryRole;
  addedBy: PersonRef | null;
  createdAt: string;
}

export interface Invite {
  id: string;
  role: InvitableRole;
  createdBy: PersonRef;
  expiresAt: string;
  createdAt: string;
}

export interface SessionActivity {
  sessions: number;
  open: number;
  lastStartedAt: string | null;
  lastEventAt: string | null;
}

export interface Connection {
  id: string;
  projectId: string;
  client: AgentClient;
  name: string | null;
  status: ConnectionStatus;
  /** When it was last paused or resumed. */
  statusChangedAt: string | null;
  /** `loxo pause` ran on its computer, which has not resumed since. */
  pausedOnComputer: boolean;
  owner: PersonRef;
  lastActivityAt: string | null;
  createdAt: string;
  revokedAt: string | null;
  hooks: SessionActivity;
}

export interface ProjectEvent {
  seq: number;
  type: string;
  at: string;
  data: Record<string, unknown>;
}

export interface ConnectionRecord {
  connection: Omit<Connection, 'hooks'>;
  sessions: SessionActivity;
  works: Work[];
  changedFiles: ChangedPaths;
  events: { total: number; recent: ProjectEvent[] };
}

export interface ConnectCode {
  code: string;
  expiresAt: string;
  command: string;
}

export interface SharedFileEntry {
  path: string;
  size: number;
  sha256: string;
}

export interface ResourceVersion {
  number: number;
  files: SharedFileEntry[];
  totalSize: number;
  commit: string;
  ref: string;
  note: string | null;
  /** Versions of other shared files these were made from. */
  inputs: Array<{ name: string; version: number }>;
  publishedBy: PersonRef | null;
  publishedByAgent: AgentRef | null;
  publishedInWork: { workId: string; branch: string } | null;
  createdAt: string;
}

/** What one work took of a resource. */
export interface ResourceUse {
  work: { workId: string; branch: string; endedAt: string | null };
  owner: PersonRef;
  agent: AgentRef;
  opened: number[];
  used: Array<{ version: number; purpose: string }>;
  published: number[];
  /** The newest version the work took in any way. */
  newest: number;
  /** The version the work's own output depends on: the newest it recorded as used, else `newest`. */
  reliesOn: number;
  lastAt: string;
  /** For an open work that took only older versions: whether the reminder of the latest reached it. */
  reminder: FileReminder | null;
}

export interface FileReminder extends Delivery {
  version: number;
  lastActivityAt: string;
}

/** A set of files the team publishes as numbered versions; the contents live on the team's git remote. */
export interface SharedResource {
  id: string;
  name: string;
  description: string | null;
  latestVersion: number;
  createdBy: PersonRef | null;
  createdAt: string;
  updatedAt: string;
  /** Newest first, at most 20. */
  versions: ResourceVersion[];
  uses: ResourceUse[];
}

export interface ProjectInvitePreview {
  project: { id: string; name: string; repository: string };
  invitedBy: { username: string };
  role: InvitableRole;
  expiresAt: string;
}
