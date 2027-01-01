import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { users, type InvitableRole, type RepositoryRole } from '../../db/schema';

/**
 * A shared space for one GitHub repository. The server never clones the
 * repository; `repository` only lets `loxo connect` check that a checkout
 * belongs here.
 */
export const projects = pgTable(
  'projects',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    name: text('name').notNull(),
    /** `owner/name` on github.com, as entered. */
    repository: text('repository').notNull(),
    /** Lowercased `repository`; one project per GitHub repository on a server. */
    repositoryKey: text('repository_key').notNull(),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    /** Bumped by every change to the project's own fields; writers name the version they read. */
    version: integer('version').notNull().default(1),
    /** Sequence number of the project's latest event; see projectEvents. */
    lastSeq: bigint('last_seq', { mode: 'number' }).notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('projects_repository_key').on(t.repositoryKey),
    check('projects_version', sql`${t.version} >= 1`),
    check('projects_last_seq', sql`${t.lastSeq} >= 0`),
  ]
);

export type Project = typeof projects.$inferSelect;

/** Same roles and ordering as repository members; exactly one owner per project. */
export const projectMembers = pgTable(
  'project_members',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    role: text('role').$type<RepositoryRole>().notNull(),
    addedBy: uuid('added_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('project_members_project_user').on(t.projectId, t.userId),
    uniqueIndex('project_members_one_owner').on(t.projectId).where(sql`${t.role} = 'owner'`),
    index('project_members_user').on(t.userId),
    check('project_members_role', sql`${t.role} IN ('read', 'write', 'maintain', 'admin', 'owner')`),
  ]
);

/** A link that adds whoever opens it with a fixed role until it expires or is revoked; only the hash is kept. */
export const projectInvites = pgTable(
  'project_invites',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    tokenHash: text('token_hash').notNull().unique(),
    role: text('role').$type<InvitableRole>().notNull(),
    createdBy: uuid('created_by')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('project_invites_project').on(t.projectId),
    check('project_invites_role', sql`${t.role} IN ('read', 'write', 'maintain', 'admin')`),
  ]
);

export const AGENT_CLIENTS = ['claude-code', 'codex'] as const;
export type AgentClient = (typeof AGENT_CLIENTS)[number];

export const CONNECTION_STATUSES = ['active', 'paused', 'revoked'] as const;
export type ConnectionStatus = (typeof CONNECTION_STATUSES)[number];

/**
 * One coding agent of one member, connected to one project. The agent
 * authenticates with a bearer token; only its hash is kept. A revoked
 * connection never comes back; connecting again creates a new one.
 */
export const agentConnections = pgTable(
  'agent_connections',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    client: text('client').$type<AgentClient>().notNull(),
    /** Optional label from `loxo connect --name`, to tell several agents apart. */
    name: text('name'),
    tokenHash: text('token_hash').notNull().unique(),
    status: text('status').$type<ConnectionStatus>().notNull().default('active'),
    /** When it was last paused or resumed. */
    statusChangedAt: timestamp('status_changed_at', { withTimezone: true }),
    /**
     * Set when `loxo pause` ran on the agent's computer, whose own switch then
     * keeps its hooks quiet; cleared once that computer runs `loxo resume` or
     * its hooks report again. Resuming on the web leaves it set.
     */
    pausedOnComputer: boolean('paused_on_computer').notNull().default(false),
    lastActivityAt: timestamp('last_activity_at', { withTimezone: true }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    revokedBy: uuid('revoked_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('agent_connections_project').on(t.projectId),
    index('agent_connections_user').on(t.userId),
    check('agent_connections_client', sql`${t.client} IN ('claude-code', 'codex')`),
    check('agent_connections_status', sql`${t.status} IN ('active', 'paused', 'revoked')`),
    check('agent_connections_revoked', sql`(${t.status} = 'revoked') = (${t.revokedAt} IS NOT NULL)`),
  ]
);

export type AgentConnection = typeof agentConnections.$inferSelect;

/**
 * A short-lived, single-use code a member hands to `loxo connect` on their own
 * computer. Redeeming it creates the member's connection; only the hash is kept.
 */
export const connectCodes = pgTable(
  'connect_codes',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    /** The member who asked for the code and will own the connection. */
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    codeHash: text('code_hash').notNull().unique(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    usedAt: timestamp('used_at', { withTimezone: true }),
    connectionId: uuid('connection_id').references(() => agentConnections.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('connect_codes_project').on(t.projectId)]
);

export const PLAN_STEP_STATUSES = ['pending', 'in_progress', 'done'] as const;
export type PlanStepStatus = (typeof PLAN_STEP_STATUSES)[number];

export interface PlanStep {
  text: string;
  status: PlanStepStatus;
}

/**
 * What one agent connection is doing on one branch. A connection has at most
 * one open work per branch; an ended work stays as a record, and later
 * activity on the branch opens a new one. The written fields carry a version
 * that writers name; status is derived, never stored.
 */
export const projectWorks = pgTable(
  'project_works',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    connectionId: uuid('connection_id')
      .notNull()
      .references(() => agentConnections.id, { onDelete: 'cascade' }),
    branch: text('branch').notNull(),
    /** One line on what the agent is doing now. */
    summary: text('summary'),
    plan: jsonb('plan').$type<PlanStep[]>().notNull().default([]),
    /** Set by the agent while it waits on a person; shown as waiting until cleared. */
    waitingFor: text('waiting_for'),
    /** What came of the work, written when it ends. */
    result: text('result'),
    version: integer('version').notNull().default(1),
    /** Whether any client session has reported for this work; without one, status comes from the agent's own writes. */
    hasSessions: boolean('has_sessions').notNull().default(false),
    /** The agent's latest write or session event; the owner's edits on the web do not count. */
    lastActivityAt: timestamp('last_activity_at', { withTimezone: true }).notNull().defaultNow(),
    /** The newest commit a hook read on the branch, at session start or at the end of a turn. */
    lastCommit: text('last_commit'),
    /**
     * The newest project event this work's sessions reported having been
     * given; a new session's "changes since" starts after it. A new work
     * starts at the project's latest event, so it inherits no backlog.
     */
    seenSeq: bigint('seen_seq', { mode: 'number' }).notNull().default(0),
    endedAt: timestamp('ended_at', { withTimezone: true }),
    endedBy: uuid('ended_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('project_works_open_branch').on(t.connectionId, t.branch).where(sql`${t.endedAt} IS NULL`),
    index('project_works_project').on(t.projectId),
    check('project_works_version', sql`${t.version} >= 1`),
  ]
);

export type ProjectWork = typeof projectWorks.$inferSelect;

/**
 * Files an agent changed in a work, as its hooks reported them. Only paths are
 * kept, never content; files it only read are used for delivering decisions
 * and not stored.
 */
export const workPaths = pgTable(
  'work_paths',
  {
    workId: uuid('work_id')
      .notNull()
      .references(() => projectWorks.id, { onDelete: 'cascade' }),
    /** Lowercased path: clients may report one file in different cases. */
    pathKey: text('path_key').notNull(),
    /** Repository-relative path as first reported. */
    path: text('path').notNull(),
    edits: integer('edits').notNull().default(1),
    firstAt: timestamp('first_at', { withTimezone: true }).notNull().defaultNow(),
    lastAt: timestamp('last_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ name: 'work_paths_pkey', columns: [t.workId, t.pathKey] })]
);

export const GOAL_STATUSES = ['draft', 'active', 'superseded', 'withdrawn'] as const;
export type GoalStatus = (typeof GOAL_STATUSES)[number];

/**
 * Versions of the project's shared goal. Anyone with write, or their agent,
 * drafts one; a maintainer confirms it on the web, which supersedes the goal
 * that was active. At most one is active at a time.
 */
export const projectGoals = pgTable(
  'project_goals',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    /** Per project, from 1, in drafting order. */
    number: integer('number').notNull(),
    text: text('text').notNull(),
    status: text('status').$type<GoalStatus>().notNull().default('draft'),
    /** The number of the goal that was active when this one was drafted. */
    basedOn: integer('based_on'),
    proposedBy: uuid('proposed_by').references(() => users.id, { onDelete: 'set null' }),
    /** Set when an agent drafted it. */
    proposedByConnection: uuid('proposed_by_connection').references(() => agentConnections.id, { onDelete: 'set null' }),
    proposedInWork: uuid('proposed_in_work').references(() => projectWorks.id, { onDelete: 'set null' }),
    /** Who confirmed or withdrew it. */
    decidedBy: uuid('decided_by').references(() => users.id, { onDelete: 'set null' }),
    decidedAt: timestamp('decided_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('project_goals_number').on(t.projectId, t.number),
    uniqueIndex('project_goals_one_active').on(t.projectId).where(sql`${t.status} = 'active'`),
    check('project_goals_status', sql`${t.status} IN ('draft', 'active', 'superseded', 'withdrawn')`),
    check('project_goals_number_positive', sql`${t.number} >= 1`),
  ]
);

export type ProjectGoal = typeof projectGoals.$inferSelect;

export const DECISION_STATUSES = ['draft', 'confirmed', 'superseded', 'withdrawn'] as const;
export type DecisionStatus = (typeof DECISION_STATUSES)[number];
export const DECISION_SCOPES = ['team', 'paths'] as const;
export type DecisionScope = (typeof DECISION_SCOPES)[number];

/**
 * Decisions and conventions: the project's public context. Members with
 * write, or their agents, propose; a maintainer confirms on the web. A
 * decision never changes in place: a new one names the decision it replaces,
 * and confirming it marks that one superseded. Only confirmed decisions are
 * handed to agents as the team's rules.
 */
export const projectDecisions = pgTable(
  'project_decisions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    /** Per project, from 1, in proposal order. */
    number: integer('number').notNull(),
    text: text('text').notNull(),
    reason: text('reason'),
    scope: text('scope').$type<DecisionScope>().notNull(),
    /** Normalized path patterns, relative to the repository root; empty for the whole team. */
    paths: jsonb('paths').$type<string[]>().notNull().default([]),
    status: text('status').$type<DecisionStatus>().notNull().default('draft'),
    /** The number of the confirmed decision this one is meant to replace. */
    replaces: integer('replaces'),
    /** Set once a confirmed replacement supersedes this one. */
    replacedBy: integer('replaced_by'),
    proposedBy: uuid('proposed_by').references(() => users.id, { onDelete: 'set null' }),
    /** Set when an agent proposed it. */
    proposedByConnection: uuid('proposed_by_connection').references(() => agentConnections.id, { onDelete: 'set null' }),
    proposedInWork: uuid('proposed_in_work').references(() => projectWorks.id, { onDelete: 'set null' }),
    /** The commit the proposer was on, when given. */
    commit: text('commit'),
    /** Who confirmed or withdrew it. */
    decidedBy: uuid('decided_by').references(() => users.id, { onDelete: 'set null' }),
    decidedAt: timestamp('decided_at', { withTimezone: true }),
    withdrawReason: text('withdraw_reason'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('project_decisions_number').on(t.projectId, t.number),
    index('project_decisions_by_status').on(t.projectId, t.status),
    check('project_decisions_status', sql`${t.status} IN ('draft', 'confirmed', 'superseded', 'withdrawn')`),
    check(
      'project_decisions_scope',
      sql`(${t.scope} = 'team' AND jsonb_array_length(${t.paths}) = 0) OR (${t.scope} = 'paths' AND jsonb_array_length(${t.paths}) BETWEEN 1 AND 10)`
    ),
    check('project_decisions_number_positive', sql`${t.number} >= 1`),
  ]
);

export type ProjectDecision = typeof projectDecisions.$inferSelect;

export const SESSION_TURN_STATES = ['idle', 'working', 'waiting'] as const;
export type SessionTurnState = (typeof SESSION_TURN_STATES)[number];

/**
 * One client session of a connected agent, or one subagent inside it. The
 * client's own session id is reused on resume, so a session can end and start
 * again; compaction keeps the session and only counts. A session belongs to
 * the work of the branch it last reported.
 */
export const agentSessions = pgTable(
  'agent_sessions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    connectionId: uuid('connection_id')
      .notNull()
      .references(() => agentConnections.id, { onDelete: 'cascade' }),
    clientSessionId: text('client_session_id').notNull(),
    /** Set for a subagent, which shares its parent's client session id. */
    agentId: text('agent_id'),
    agentType: text('agent_type'),
    workId: uuid('work_id').references(() => projectWorks.id, { onDelete: 'set null' }),
    branch: text('branch'),
    /** idle: waiting for the owner's next prompt; working: in a turn; waiting: stopped on a permission request. */
    turnState: text('turn_state').$type<SessionTurnState>().notNull().default('idle'),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
    lastEventAt: timestamp('last_event_at', { withTimezone: true }).notNull().defaultNow(),
    endedAt: timestamp('ended_at', { withTimezone: true }),
    endReason: text('end_reason'),
    compactions: integer('compactions').notNull().default(0),
  },
  (t) => [
    unique('agent_sessions_client_key').on(t.connectionId, t.clientSessionId, t.agentId).nullsNotDistinct(),
    index('agent_sessions_project').on(t.projectId),
    index('agent_sessions_work').on(t.workId),
    check('agent_sessions_compactions', sql`${t.compactions} >= 0`),
    check('agent_sessions_turn_state', sql`${t.turnState} IN ('idle', 'working', 'waiting')`),
  ]
);

export type AgentSession = typeof agentSessions.$inferSelect;

export const DELIVERY_PARTS = ['briefing', 'decisions', 'changes', 'stop'] as const;
export type DeliveryPart = (typeof DELIVERY_PARTS)[number];

/** The hook events whose replies can carry text for the agent. */
export const DELIVERY_EVENTS = ['session_start', 'prompt', 'tool', 'stop'] as const;
export type DeliveryEvent = (typeof DELIVERY_EVENTS)[number];

/** A newer version of a shared file that a reply told the agent about. */
export interface DeliveredFile {
  resourceId: string;
  version: number;
}

/**
 * What the hook endpoint handed a session to put into the agent's context.
 * The client moves its cursor and its list of given decisions only after
 * showing a reply, and reports both with every call; the session's next call
 * settles each offer as confirmed or not. What is offered again is still
 * decided by the client's report alone.
 */
export const sessionDeliveries = pgTable(
  'session_deliveries',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    sessionId: uuid('session_id')
      .notNull()
      .references(() => agentSessions.id, { onDelete: 'cascade' }),
    parts: jsonb('parts').$type<DeliveryPart[]>().notNull(),
    /** Numbers of the decisions the text gave the agent. */
    decisions: jsonb('decisions').$type<number[]>().notNull().default([]),
    /** The project event a briefing or a list of changes covers through. */
    throughSeq: bigint('through_seq', { mode: 'number' }),
    /** Newer versions of shared files the text told the agent about. */
    files: jsonb('files').$type<DeliveredFile[]>().notNull().default([]),
    /** The hook event the reply answered; null on offers recorded before it was kept. */
    event: text('event').$type<DeliveryEvent>(),
    chars: integer('chars').notNull(),
    /** Whether the session's next hook call has come since. */
    settled: boolean('settled').notNull().default(false),
    /** When that call showed the reply was put into the session; null when it was not, or not yet. */
    ackedAt: timestamp('acked_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('session_deliveries_session').on(t.sessionId),
    check('session_deliveries_chars', sql`${t.chars} >= 0`),
    check('session_deliveries_event', sql`${t.event} IN ('session_start', 'prompt', 'tool', 'stop')`),
    check('session_deliveries_acked', sql`${t.ackedAt} IS NULL OR ${t.settled}`),
  ]
);

/**
 * The project's append-only log. Sequence numbers are per project, start at 1
 * and have no gaps: each is taken from projects.last_seq under the project's
 * row lock in the same transaction as the change it records, so events also
 * commit in sequence order and a reader can resume after the last one it saw.
 */
export const projectEvents = pgTable(
  'project_events',
  {
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    seq: bigint('seq', { mode: 'number' }).notNull(),
    type: text('type').notNull(),
    /** The person behind the change; for an agent, the connection's owner. */
    actorUserId: uuid('actor_user_id').references(() => users.id, { onDelete: 'set null' }),
    actorConnectionId: uuid('actor_connection_id').references(() => agentConnections.id, { onDelete: 'set null' }),
    sessionId: uuid('session_id').references(() => agentSessions.id, { onDelete: 'set null' }),
    data: jsonb('data').$type<Record<string, unknown>>().notNull().default({}),
    /** Wall-clock time of the append, not of the transaction start, so times follow sequence order. */
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().default(sql`clock_timestamp()`),
  },
  (t) => [
    primaryKey({ name: 'project_events_pkey', columns: [t.projectId, t.seq] }),
    check('project_events_seq', sql`${t.seq} >= 1`),
    check('project_events_type', sql`${t.type} ~ '^[a-z_]+\\.[a-z_]+$'`),
  ]
);

/**
 * A set of files members share, such as an example export and its column
 * list. It is published as numbered versions that never change; the content
 * of each lives on the team's git remote, and Loxo keeps only the list of
 * files with their checksums, the commit, and who published and used it. A
 * resource is created by its first version.
 */
export const sharedResources = pgTable(
  'shared_resources',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    /** Lowercase and path-like, such as orders/export-example; no name is a folder of another. */
    name: text('name').notNull(),
    /** One line on what the files are. */
    description: text('description'),
    latestVersion: integer('latest_version').notNull(),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdByConnection: uuid('created_by_connection').references(() => agentConnections.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('shared_resources_name').on(t.projectId, t.name),
    check('shared_resources_latest_version', sql`${t.latestVersion} >= 1`),
  ]
);

export type SharedResource = typeof sharedResources.$inferSelect;

export interface SharedFileEntry {
  /** Inside the resource, with forward slashes. */
  path: string;
  size: number;
  /** SHA-256 of the exact bytes stored in git, in hex. */
  sha256: string;
}

export interface ResourceInput {
  resourceId: string;
  name: string;
  version: number;
}

/**
 * One published version. A publish succeeds only from the latest version, so
 * version N always started from N - 1.
 */
export const resourceVersions = pgTable(
  'resource_versions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    resourceId: uuid('resource_id')
      .notNull()
      .references(() => sharedResources.id, { onDelete: 'cascade' }),
    number: integer('number').notNull(),
    files: jsonb('files').$type<SharedFileEntry[]>().notNull(),
    totalSize: integer('total_size').notNull(),
    /** The commit holding exactly these files. */
    commit: text('commit').notNull(),
    /** The ref the publisher pushed the commit to on the team's remote. */
    ref: text('ref').notNull(),
    /** What changed, in the publisher's words. */
    note: text('note'),
    /** Versions of other resources the files were made from. */
    inputs: jsonb('inputs').$type<ResourceInput[]>().notNull().default([]),
    publishedBy: uuid('published_by').references(() => users.id, { onDelete: 'set null' }),
    publishedByConnection: uuid('published_by_connection').references(() => agentConnections.id, { onDelete: 'set null' }),
    publishedInWork: uuid('published_in_work').references(() => projectWorks.id, { onDelete: 'set null' }),
    requestId: text('request_id').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('resource_versions_number').on(t.resourceId, t.number),
    index('resource_versions_project').on(t.projectId),
    check('resource_versions_number_positive', sql`${t.number} >= 1`),
    check('resource_versions_total_size', sql`${t.totalSize} >= 0`),
  ]
);

export type ResourceVersion = typeof resourceVersions.$inferSelect;

export const RESOURCE_USE_KINDS = ['opened', 'used', 'published'] as const;
export type ResourceUseKind = (typeof RESOURCE_USE_KINDS)[number];

/**
 * Which work took which version: opened it with `loxo open`, built something
 * on it (the agent says what), or published it. Reading the files in a plain
 * shell leaves no record, so the web shows such use as unknown.
 */
export const resourceUses = pgTable(
  'resource_uses',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    resourceId: uuid('resource_id')
      .notNull()
      .references(() => sharedResources.id, { onDelete: 'cascade' }),
    version: integer('version').notNull(),
    workId: uuid('work_id')
      .notNull()
      .references(() => projectWorks.id, { onDelete: 'cascade' }),
    kind: text('kind').$type<ResourceUseKind>().notNull(),
    /** For a use: what the version went into, such as "import preview". */
    purpose: text('purpose'),
    firstAt: timestamp('first_at', { withTimezone: true }).notNull().defaultNow(),
    lastAt: timestamp('last_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('resource_uses_once').on(t.workId, t.resourceId, t.version, t.kind, t.purpose).nullsNotDistinct(),
    index('resource_uses_resource').on(t.resourceId),
    check('resource_uses_kind', sql`${t.kind} IN ('opened', 'used', 'published')`),
    check('resource_uses_purpose', sql`(${t.kind} = 'used') = (${t.purpose} IS NOT NULL)`),
    check('resource_uses_version_positive', sql`${t.version} >= 1`),
  ]
);

/**
 * Results of writes that carried a request id, so a retried request gets the
 * first answer instead of a second change. Keyed per caller: an agent's ids
 * are its connection's, a person's are their own in the project.
 */
export const requestRecords = pgTable(
  'request_records',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    connectionId: uuid('connection_id').references(() => agentConnections.id, { onDelete: 'cascade' }),
    requestId: text('request_id').notNull(),
    operation: text('operation').notNull(),
    /** SHA-256 of the operation and its input; a reused id with other content is refused. */
    inputHash: text('input_hash').notNull(),
    response: jsonb('response').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('request_records_caller_request')
      .on(t.projectId, t.userId, t.connectionId, t.requestId)
      .nullsNotDistinct(),
  ]
);
