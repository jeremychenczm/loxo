import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  type AnyPgColumn,
} from 'drizzle-orm/pg-core';

export const users = pgTable('users', {
  id: uuid('id').primaryKey().defaultRandom(),
  email: text('email').notNull().unique(),
  username: text('username').notNull().unique(),
  passwordHash: text('password_hash').notNull(),
  /** Monotonic per-user task number source; incremented inside the create-task transaction. */
  taskCounter: integer('task_counter').notNull().default(0),
  /** Last authenticated activity; drives presence for other members. */
  lastSeenAt: timestamp('last_seen_at', { withTimezone: true }),
  /** The server operator, who creates repositories; at most one account. */
  isOperator: boolean('is_operator').notNull().default(false),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [uniqueIndex('users_one_operator').on(t.isOperator).where(sql`${t.isOperator}`)]);

export type User = typeof users.$inferSelect;

/**
 * One-time tokens for creating the operator account, printed in the server
 * log while no operator exists. Only the hash is stored; all are deleted once
 * the operator exists.
 */
export const operatorSetupTokens = pgTable('operator_setup_tokens', {
  id: uuid('id').primaryKey().defaultRandom(),
  tokenHash: text('token_hash').notNull().unique(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

/**
 * Model provider credentials, scoped per user. `apiKeyEncrypted` holds an
 * AES-256-GCM envelope, never plaintext.
 */
export const providers = pgTable('providers', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: uuid('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  vendor: text('vendor').notNull(), // anthropic | openai
  apiKeyEncrypted: text('api_key_encrypted').notNull(),
  baseUrl: text('base_url'),
  models: jsonb('models').$type<string[]>().notNull().default([]),
  isDefault: boolean('is_default').notNull().default(false),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export type Provider = typeof providers.$inferSelect;

/** Runtime-specific settings that do not warrant their own columns. */
export interface AgentManifest {
  /** API-hosted agents only. */
  api?: {
    systemPrompt?: string;
  };
}

export type AgentPermissionLevel = 'read_only' | 'edit' | 'full';

/**
 * Workspace/baseline/state paths are derived from (userId, agentId) via the
 * storage layout and intentionally not stored.
 */
export const agents = pgTable('agents', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: uuid('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  description: text('description').notNull().default(''),
  runtime: text('runtime').notNull(), // claude-code | codex | api
  manifest: jsonb('manifest').$type<AgentManifest>().notNull().default({}),
  tags: jsonb('tags').$type<string[]>().notNull().default([]),
  providerId: uuid('provider_id').references(() => providers.id, { onDelete: 'set null' }),
  model: text('model'),
  avatarFile: text('avatar_file'),
  status: text('status').notNull().default('idle'), // idle | busy | error | offline
  /** Where turns execute: on this server or via provider API. */
  execution: text('execution').notNull().default('server'), // server | api
  /**
   * Ceiling for code-execution runs. A run may resolve lower (review runs are
   * forced to read_only) but never higher; raising to full requires explicit
   * user confirmation and imported agents always reset to edit.
   */
  permissionLevel: text('permission_level').$type<AgentPermissionLevel>().notNull().default('edit'),
  lastActiveAt: timestamp('last_active_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export type Agent = typeof agents.$inferSelect;

/** Saved roster of agents; a task copies its members from a crew when it is created. */
export const crews = pgTable('crews', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: uuid('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  description: text('description').notNull().default(''),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export type Crew = typeof crews.$inferSelect;

export const crewMembers = pgTable(
  'crew_members',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    crewId: uuid('crew_id')
      .notNull()
      .references(() => crews.id, { onDelete: 'cascade' }),
    agentId: uuid('agent_id')
      .notNull()
      .references(() => agents.id, { onDelete: 'cascade' }),
    /** Roster order; deleting a member agent can leave gaps. */
    position: integer('position').notNull(),
  },
  (t) => [
    uniqueIndex('crew_members_crew_agent').on(t.crewId, t.agentId),
    uniqueIndex('crew_members_crew_position').on(t.crewId, t.position),
  ]
);

export type CrewMember = typeof crewMembers.$inferSelect;

/** A command the platform runs in a workspace to verify it; runs through the system shell. */
export interface RepositoryCheck {
  name: string;
  command: string;
  timeoutSeconds: number;
}

/**
 * A git repository on the host, registered by the root of its primary
 * checkout. Loxo adds worktrees and branches beside it and writes to the
 * primary checkout only during an explicit merge. The activeMerge* columns
 * form a compare-and-set lock: at most one workspace may mutate the primary
 * checkout. Its holder renews a lease while the merge runs; the lock counts
 * as stale only once that lease has expired, whichever instance looks, and
 * even then the persisted operation id and pre-merge HEAD let recovery prove
 * whether the interrupted merge never started, aborted, or completed.
 */
export const repositories = pgTable(
  'repositories',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    /** Primary checkout root as reported by git. */
    rootPath: text('root_path').notNull(),
    /** Must resolve to a local branch under refs/heads/; the only valid merge target. */
    defaultBranch: text('default_branch').notNull().default('main'),
    setupCommand: text('setup_command'),
    checks: jsonb('checks').$type<RepositoryCheck[]>().notNull().default([]),
    /** Stable repo identity (root, common dir, initial commit, remote); a change invalidates workspace reuse. */
    fingerprint: text('fingerprint').notNull(),
    activeMergeWorkspaceId: uuid('active_merge_workspace_id').references(
      (): AnyPgColumn => workspaces.id,
      { onDelete: 'set null' }
    ),
    activeMergeOperationId: text('active_merge_operation_id'),
    activeMergePreHead: text('active_merge_pre_head'),
    activeMergeStartedAt: timestamp('active_merge_started_at', { withTimezone: true }),
    activeMergeOwnerInstance: text('active_merge_owner_instance'),
    /** Lease on the database clock; null on a lock taken before leases counts as expired. */
    activeMergeLeaseExpiresAt: timestamp('active_merge_lease_expires_at', { withTimezone: true }),
    /** Lowest role that may approve and merge; the owner always may. */
    mergeMinRole: text('merge_min_role').$type<MergeMinRole>().notNull().default('maintain'),
    /** `directory`: an existing checkout registered in place; `github`: cloned into platform storage. */
    source: text('source').$type<RepositorySourceKind>().notNull().default('directory'),
    /** The https remote it was cloned from, without credentials. */
    remoteUrl: text('remote_url'),
    /** AES-256-GCM envelope of the access token for a private remote; never returned by the API. */
    remoteTokenEncrypted: text('remote_token_encrypted'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('repositories_user_root').on(t.userId, t.rootPath),
    check('repositories_merge_min_role', sql`${t.mergeMinRole} IN ('write', 'maintain', 'admin')`),
    check('repositories_source', sql`${t.source} IN ('directory', 'github')`),
    check('repositories_github_remote', sql`${t.source} <> 'github' OR ${t.remoteUrl} IS NOT NULL`),
  ]
);

export type RepositorySourceKind = 'directory' | 'github';
export type Repository = typeof repositories.$inferSelect;

/** Ordered from least to most access; each role includes everything below it. */
export const REPOSITORY_ROLES = ['read', 'write', 'maintain', 'admin', 'owner'] as const;
export type RepositoryRole = (typeof REPOSITORY_ROLES)[number];
export type MergeMinRole = Extract<RepositoryRole, 'write' | 'maintain' | 'admin'>;

/**
 * Who may use a repository and how. The owner row mirrors repositories.user_id,
 * which stays the scope owner of the repository's tasks, runs and worktrees.
 */
export const repositoryMembers = pgTable(
  'repository_members',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    repositoryId: uuid('repository_id')
      .notNull()
      .references(() => repositories.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    role: text('role').$type<RepositoryRole>().notNull(),
    addedBy: uuid('added_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('repository_members_repository_user').on(t.repositoryId, t.userId),
    uniqueIndex('repository_members_one_owner').on(t.repositoryId).where(sql`${t.role} = 'owner'`),
    index('repository_members_user').on(t.userId),
    check('repository_members_role', sql`${t.role} IN ('read', 'write', 'maintain', 'admin', 'owner')`),
  ]
);

export type RepositoryMember = typeof repositoryMembers.$inferSelect;

export type InvitableRole = Exclude<RepositoryRole, 'owner'>;

/**
 * A link that adds whoever opens it to a repository with a fixed role, until
 * it expires or is revoked. The link carries the token; only its hash is kept.
 */
export const repositoryInvites = pgTable(
  'repository_invites',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    repositoryId: uuid('repository_id')
      .notNull()
      .references(() => repositories.id, { onDelete: 'cascade' }),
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
    index('repository_invites_repository').on(t.repositoryId),
    check('repository_invites_role', sql`${t.role} IN ('read', 'write', 'maintain', 'admin')`),
  ]
);

export type RepositoryInvite = typeof repositoryInvites.$inferSelect;

export type TaskStatus =
  | 'backlog'
  | 'todo'
  | 'in_progress'
  | 'in_review'
  | 'blocked'
  | 'done'
  | 'cancelled';

/**
 * legacy: status-driven wakes (lead on assignment, peers on review).
 * build / solo: phases advanced by the workshop engine; status is derived.
 */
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

/**
 * Unit of work. Status transitions are enforced by a static transition table
 * in the tasks service, never by direct writes. The lead is always one of
 * the task's active members. number is unique per user and drawn from
 * users.taskCounter.
 */
export const tasks = pgTable(
  'tasks',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** Scope owner: the repository owner for repository tasks, otherwise the creator. */
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** Who created the task; differs from userId when a member works in someone else's repository. */
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    /** Null for tasks that need no code, such as discussions. */
    repositoryId: uuid('repository_id').references((): AnyPgColumn => repositories.id, {
      onDelete: 'set null',
    }),
    number: integer('number').notNull(),
    title: text('title').notNull(),
    /** The requirement as the user wrote it. */
    brief: text('brief').notNull().default(''),
    status: text('status').$type<TaskStatus>().notNull().default('backlog'),
    /** Branch the task builds on; defaults to the repository's default branch. */
    baseRef: text('base_ref'),
    leadAgentId: uuid('lead_agent_id').references(() => agents.id, { onDelete: 'set null' }),
    /** Source for turns.seq; incremented in the same transaction that inserts a turn. */
    turnCounter: integer('turn_counter').notNull().default(0),
    /** Position within a kanban column; fractional values allow reorder without renumbering. */
    boardOrder: doublePrecision('board_order').notNull().default(0),
    playbook: text('playbook').$type<Playbook>().notNull().default('legacy'),
    /** Null until a workshop starts; legacy tasks never have one. */
    phase: text('phase').$type<WorkshopPhase>(),
    /** Fix loops entered so far. */
    cycle: integer('cycle').notNull().default(0),
    /** Repeats within the current phase: revisions, re-asks, re-reviews. */
    round: integer('round').notNull().default(0),
    /** Brief, repository, base commit, checks, roster, lead and signers frozen at start. */
    snapshot: jsonb('snapshot').$type<Record<string, unknown>>(),
    snapshotHash: text('snapshot_hash'),
    planHash: text('plan_hash'),
    /** Upper bound on unfinished agent dispatches at once. */
    parallelism: integer('parallelism'),
    /**
     * Set in the same transaction that ends a run or answers a request; the
     * engine advances in its own transaction and clears it, and the
     * reconciler retries tasks still flagged.
     */
    advancePending: boolean('advance_pending').notNull().default(false),
    /** Consecutive failed advances; the engine asks a person after three. */
    advanceFailures: integer('advance_failures').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    closedAt: timestamp('closed_at', { withTimezone: true }),
  },
  (t) => [
    uniqueIndex('tasks_user_number').on(t.userId, t.number),
    index('tasks_user_status').on(t.userId, t.status),
    index('tasks_repository_status').on(t.repositoryId, t.status),
    index('tasks_lead_agent').on(t.leadAgentId, t.status),
    /** Reconciler scan for advances that did not complete. */
    index('tasks_advance_pending').on(t.id).where(sql`${t.advancePending}`),
  ]
);

export type Task = typeof tasks.$inferSelect;

/** skipped: left out of a running workshop after a person chose to skip them. */
export type TaskMemberState = 'active' | 'removed' | 'skipped';

/**
 * Agents taking part in a task. Removed members keep their row so their
 * turns stay attributable.
 */
export const taskMembers = pgTable(
  'task_members',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    taskId: uuid('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    agentId: uuid('agent_id')
      .notNull()
      .references(() => agents.id, { onDelete: 'cascade' }),
    /** Speaking order among members. */
    position: integer('position').notNull(),
    state: text('state').$type<TaskMemberState>().notNull().default('active'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('task_members_task_agent').on(t.taskId, t.agentId),
    index('task_members_agent').on(t.agentId),
  ]
);

export type TaskMember = typeof taskMembers.$inferSelect;


/**
 * dispatch: created by the workshop engine; what the run may do comes from its dispatch.
 * platform: one execution of a platform operation; no agent.
 */
export type RunTrigger = 'assignment' | 'manual' | 'comment' | 'review' | 'dispatch' | 'platform';

/** platform: a git or check operation the platform runs itself; no agent. */
export type RunActor = 'agent' | 'platform';

/** interrupted: lost its owner with an uncertain outcome; holds the task until a person decides. */
export type RunStatus = 'queued' | 'running' | 'interrupted' | 'succeeded' | 'failed' | 'cancelled';

/** How far recovery of a taken-over run got; each step is redone safely after a crash. */
export type RecoveryStep = 'taken_over' | 'assessed' | 'resolved';

/** What recovery concluded from the run's committed effects and its worktree. */
export type RecoveryClass = 'retry' | 'known' | 'interrupted';

export type SnapshotKind = 'run' | 'recovery';

/**
 * One admitted wake-up of an agent. Every trigger source funnels through the
 * wake admission service, which creates exactly one row per admitted wake-up.
 * Queued rows double as the wait queue for a task's execution lock and are
 * promoted oldest-first when the lock releases.
 */
export const runs = pgTable(
  'runs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    agentId: uuid('agent_id').references(() => agents.id, { onDelete: 'set null' }),
    /** Display snapshot; run history survives agent deletion. */
    agentName: text('agent_name').notNull(),
    taskId: uuid('task_id').references(() => tasks.id, { onDelete: 'set null' }),
    trigger: text('trigger').$type<RunTrigger>().notNull(),
    status: text('status').$type<RunStatus>().notNull().default('queued'),
    /** Why the agent was woken; rendered into the turn prompt. */
    reason: text('reason').notNull().default(''),
    output: text('output').notNull().default(''),
    error: text('error'),
    sessionRef: text('session_ref'),
    model: text('model'),
    /** Usage accounting; populated by lanes that report it. */
    tokensIn: integer('tokens_in'),
    tokensOut: integer('tokens_out'),
    costUsd: doublePrecision('cost_usd'),
    /** How the turn reached the runtime: acp, process, or api. */
    transport: text('transport'),
    /** Runtime-reported reason the turn ended, e.g. end_turn, cancelled, timeout. */
    stopReason: text('stop_reason'),
    /** Backend instance that holds the lease while the run is running. */
    ownerInstance: text('owner_instance'),
    /** Fencing token: incremented on every claim or takeover. */
    ownerEpoch: integer('owner_epoch').notNull().default(0),
    /** Lease deadline on the database clock; renewals never shorten it. */
    leaseExpiresAt: timestamp('lease_expires_at', { withTimezone: true }),
    /** 1 for the first try; automatic retries are new runs with attempt + 1. */
    attempt: integer('attempt').notNull().default(1),
    parentRunId: uuid('parent_run_id').references((): AnyPgColumn => runs.id, { onDelete: 'set null' }),
    /** Earliest time a queued run may be promoted; retries back off with it. */
    notBefore: timestamp('not_before', { withTimezone: true }),
    /**
     * Worktree state pinned at refs/loxo/runs/<id>/before before the agent
     * started; recovery compares against it. Null for runs without a code
     * workspace, or when the owner died before recording it.
     */
    beforeHead: text('before_head'),
    beforeTree: text('before_tree'),
    /** Set when another owner takes the run over; null for runs that never lost one. */
    /**
     * The launcher that started the agent, recorded when the session opens:
     * recovery finds it by pid on this host and confirms it by the tag on its
     * command line before ending it. Null without a launcher.
     */
    launcherPid: integer('launcher_pid'),
    launcherTag: text('launcher_tag'),
    launcherHost: text('launcher_host'),
    recoveryStep: text('recovery_step').$type<RecoveryStep>(),
    recoveryClass: text('recovery_class').$type<RecoveryClass>(),
    actor: text('actor').$type<RunActor>().notNull().default('agent'),
    /** Worktree the run uses, fixed at creation. */
    workspaceId: uuid('workspace_id').references((): AnyPgColumn => workspaces.id, { onDelete: 'set null' }),
    /**
     * Admission exclusion key: ws:<workspace id> for workshop runs, task:<task
     * id> for legacy runs. Follow-up runs copy it.
     */
    gateKey: text('gate_key'),
    /** The engine's request this run serves; follow-up runs copy it. */
    dispatchId: uuid('dispatch_id').references((): AnyPgColumn => dispatches.id, { onDelete: 'set null' }),
    /** The platform operation a platform run executes; retries and follow-ups copy it. */
    opId: uuid('op_id').references((): AnyPgColumn => platformOps.id, { onDelete: 'set null' }),
    startedAt: timestamp('started_at', { withTimezone: true }),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('runs_task_status').on(t.taskId, t.status),
    index('runs_dispatch').on(t.dispatchId),
    index('runs_agent_status').on(t.agentId, t.status),
    index('runs_user_created').on(t.userId, t.createdAt),
    /** Reconciler scan for expired leases. */
    index('runs_running_lease').on(t.leaseExpiresAt).where(sql`${t.status} = 'running'`),
    /**
     * The agent claim and the execution gate: at most one running run per
     * agent, and one running or interrupted run per gate key (a worktree, or
     * a whole task for legacy runs; runs without a gate key share nothing).
     * Admission flips a run to running and a held gate surfaces as a unique
     * violation. Keep the predicates in step with AGENT_GATE_STATUSES and
     * GATE_STATUSES.
     */
    uniqueIndex('runs_one_running_per_agent').on(t.agentId).where(sql`${t.status} = 'running'`),
    uniqueIndex('runs_one_running_per_gate')
      .on(t.gateKey)
      .where(sql`${t.status} IN ('running', 'interrupted')`),
    check(
      'runs_running_has_lease',
      sql`${t.status} <> 'running' OR (${t.ownerInstance} IS NOT NULL AND ${t.leaseExpiresAt} IS NOT NULL)`
    ),
    check(
      'runs_interrupted_by_recovery',
      sql`${t.status} <> 'interrupted' OR (${t.recoveryClass} IS NOT NULL AND ${t.recoveryClass} = 'interrupted' AND ${t.leaseExpiresAt} IS NULL)`
    ),
  ]
);

export type Run = typeof runs.$inferSelect;

export type DispatchPurpose =
  | 'explore'
  | 'plan'
  | 'plan_review'
  | 'build'
  | 'resolve'
  | 'verify'
  | 'triage'
  | 'fix'
  | 'sign_off';

export type DispatchStatus =
  | 'pending'
  | 'running'
  | 'reported'
  | 'no_report'
  | 'failed'
  | 'cancelled'
  | 'skipped';

/**
 * One piece of work the engine asks a member for. Retries, handoffs and
 * continue decisions are further runs of the same dispatch; a repeat the
 * engine asks for is a new dispatch with the next round.
 */
export const dispatches = pgTable(
  'dispatches',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    taskId: uuid('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    phase: text('phase').$type<WorkshopPhase>().notNull(),
    purpose: text('purpose').$type<DispatchPurpose>().notNull(),
    /** Work package key; empty when the dispatch belongs to no package. */
    packageKey: text('package_key').notNull().default(''),
    cycle: integer('cycle').notNull(),
    round: integer('round').notNull(),
    agentId: uuid('agent_id').references(() => agents.id, { onDelete: 'set null' }),
    workspaceId: uuid('workspace_id').references((): AnyPgColumn => workspaces.id, { onDelete: 'set null' }),
    status: text('status').$type<DispatchStatus>().notNull().default('pending'),
    /** Time budget counted from the first run start, excluding paused spans. */
    timeoutMs: integer('timeout_ms').notNull(),
    /** Start of the current running span; cleared on pause, reset on resume. */
    startedAt: timestamp('started_at', { withTimezone: true }),
    /** Set while the dispatch waits on a person; the clock stops. */
    pausedAt: timestamp('paused_at', { withTimezone: true }),
    /** Running time banked before the current span. */
    elapsedMs: integer('elapsed_ms').notNull().default(0),
    /** Read back by the lease holder's renewal; the holder stops the run. */
    cancelRequestedAt: timestamp('cancel_requested_at', { withTimezone: true }),
    endedAt: timestamp('ended_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('dispatches_key').on(t.taskId, t.purpose, t.cycle, t.round, t.agentId, t.packageKey),
    index('dispatches_task_status').on(t.taskId, t.status),
  ]
);

export type Dispatch = typeof dispatches.$inferSelect;

export type PlatformOpStatus = 'wanted' | 'running' | 'done' | 'failed' | 'cancelled';

/**
 * A git or check operation the platform carries out for a task. Each
 * execution is a platform run under the gate of the worktree it touches, so
 * it never overlaps an agent writing there; a retry is a new run of the same
 * operation. op_key makes asking for the same operation twice harmless.
 */
export const platformOps = pgTable(
  'platform_ops',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    taskId: uuid('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    opKey: text('op_key').notNull(),
    kind: text('kind').notNull(),
    args: jsonb('args').$type<Record<string, unknown>>().notNull().default({}),
    workspaceId: uuid('workspace_id').references((): AnyPgColumn => workspaces.id, { onDelete: 'set null' }),
    status: text('status').$type<PlatformOpStatus>().notNull().default('wanted'),
    attempts: integer('attempts').notNull().default(0),
    /** The workshop phase and cycle the operation belongs to; a later phase makes it stale. */
    phase: text('phase').$type<WorkshopPhase>(),
    cycle: integer('cycle'),
    result: jsonb('result').$type<Record<string, unknown>>(),
    error: text('error'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('platform_ops_key').on(t.taskId, t.opKey),
    index('platform_ops_task_status').on(t.taskId, t.status),
  ]
);

export type PlatformOp = typeof platformOps.$inferSelect;

/**
 * The single report a dispatch accepts. Terminal tools only insert here, so
 * a report never needs the task row; a second report for the same dispatch
 * returns the first.
 */
export const dispatchReports = pgTable(
  'dispatch_reports',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    dispatchId: uuid('dispatch_id')
      .notNull()
      .references(() => dispatches.id, { onDelete: 'cascade' }),
    runId: uuid('run_id').references(() => runs.id, { onDelete: 'set null' }),
    /** Owner epoch the report was fenced under. */
    epoch: integer('epoch').notNull(),
    tool: text('tool').notNull(),
    report: jsonb('report').$type<Record<string, unknown>>().notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('dispatch_reports_dispatch').on(t.dispatchId)]
);

export type DispatchReport = typeof dispatchReports.$inferSelect;

/** Append-only history of phase changes, written by the advancing transaction. */
export const phaseTransitions = pgTable(
  'phase_transitions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    taskId: uuid('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    fromPhase: text('from_phase').$type<WorkshopPhase>(),
    toPhase: text('to_phase').$type<WorkshopPhase>().notNull(),
    cycle: integer('cycle').notNull(),
    round: integer('round').notNull(),
    /** What satisfied the exit condition: dispatches, an answer, a check, a person. */
    cause: jsonb('cause').$type<Record<string, unknown>>().notNull().default({}),
    /**
     * The task's last timeline seq when the phase began. A blind phase shows
     * its participants nothing after it; null on rows from before it was kept.
     */
    turnSeq: integer('turn_seq'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('phase_transitions_task').on(t.taskId, t.createdAt)]
);

export type PhaseTransition = typeof phaseTransitions.$inferSelect;

/**
 * lead: the lead's report; degraded: one package for the lead, after the lead
 * gave no acceptable plan; solo: the one package of a solo workshop.
 */
export type PlanSource = 'lead' | 'degraded' | 'solo';

/**
 * Plan versions within a cycle: the first, and at most one revision. The
 * content is the normalized plan report; hash is over its canonical JSON, and
 * the version that goes ahead is pinned on the task (tasks.plan_hash).
 */
export const plans = pgTable(
  'plans',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    taskId: uuid('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    cycle: integer('cycle').notNull(),
    version: integer('version').notNull(),
    /** The task round when the plan was recorded: the plan-phase instance it came out of. */
    round: integer('round').notNull(),
    source: text('source').$type<PlanSource>().notNull(),
    dispatchId: uuid('dispatch_id').references(() => dispatches.id, { onDelete: 'set null' }),
    content: jsonb('content').$type<Record<string, unknown>>().notNull(),
    hash: text('hash').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('plans_version').on(t.taskId, t.cycle, t.version)]
);

export type Plan = typeof plans.$inferSelect;

/**
 * pending until its branch exists; branched while it is built; built once
 * checkpointed; integrated once merged. A package that conflicts with the
 * integration branch is conflicted, then resolving while its owner merges
 * the integration head into the package branch, and built again after. A
 * person may skip a package that cannot go on; a reassigned one is pending
 * again on its next attempt.
 */
export type WorkPackageStatus = 'pending' | 'branched' | 'built' | 'conflicted' | 'resolving' | 'integrated' | 'skipped';

/**
 * The packages of the pinned plan, one row each, and the fix packages of
 * later cycles; keys are unique within a task.
 */
export const workPackages = pgTable(
  'work_packages',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    taskId: uuid('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    planId: uuid('plan_id')
      .notNull()
      .references(() => plans.id, { onDelete: 'cascade' }),
    key: text('key').notNull(),
    title: text('title').notNull(),
    ownerAgentId: uuid('owner_agent_id').references(() => agents.id, { onDelete: 'set null' }),
    area: text('area').notNull(),
    dependsOn: jsonb('depends_on').$type<string[]>().notNull().default([]),
    /** 0 for the plan's packages; a fix package belongs to the cycle that fixes its findings. */
    cycle: integer('cycle').notNull().default(0),
    /** The accepted findings a fix package fixes. */
    findingIds: jsonb('finding_ids').$type<string[]>().notNull().default([]),
    acceptance: jsonb('acceptance').$type<string[]>().notNull().default([]),
    status: text('status').$type<WorkPackageStatus>().notNull().default('pending'),
    /** Starts at 0; a reassignment continues on a new branch and bumps it. */
    attempt: integer('attempt').notNull().default(0),
    branch: text('branch'),
    /** Where the branch started: the base for a package without dependencies, else the integration head once they were in. */
    startCommit: text('start_commit'),
    /** The branch head after the last checkpoint or resolved merge. */
    headCommit: text('head_commit'),
    /** Conflicts resolved on this branch so far. */
    resolves: integer('resolves').notNull().default(0),
    /** The integration head the package last conflicted with: the second parent of its resolving merge. */
    resolveOnto: text('resolve_onto'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('work_packages_key').on(t.taskId, t.key)]
);

export type WorkPackage = typeof workPackages.$inferSelect;

export type IntegrationOutcome = 'merged' | 'conflicted';

/**
 * One integration of a package, written by the operation that tried it:
 * merged into the integration branch, or refused for a conflict that its
 * owner resolves on the package branch. The integration branch only grows,
 * so merged rows in order are its history.
 */
export const integrations = pgTable(
  'integrations',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    taskId: uuid('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    opId: uuid('op_id')
      .notNull()
      .references(() => platformOps.id, { onDelete: 'cascade' }),
    packageKey: text('package_key').notNull(),
    cycle: integer('cycle').notNull(),
    outcome: text('outcome').$type<IntegrationOutcome>().notNull(),
    /** The integration head the package was merged onto, or conflicted with. */
    ontoCommit: text('onto_commit').notNull(),
    packageHead: text('package_head').notNull(),
    /** Null for a conflict, or when the package head was already in without a merge of its own. */
    mergeCommit: text('merge_commit'),
    conflictFiles: jsonb('conflict_files').$type<string[]>().notNull().default([]),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('integrations_op').on(t.opId), index('integrations_task').on(t.taskId, t.createdAt)]
);

export type Integration = typeof integrations.$inferSelect;

/**
 * checking until its checks have run; passed or failed after; void once the
 * integration branch moved on from it, or the base it is merged into did;
 * merged once it is in the base branch.
 */
export type CandidateStatus = 'checking' | 'passed' | 'failed' | 'void' | 'merged';

/**
 * A commit on the integration branch the platform offers as the result: the
 * integration head once every package is in. Checks, reviews, sign-offs and
 * the person's approval are all pinned to it.
 */
export const candidates = pgTable(
  'candidates',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    taskId: uuid('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    /** The record_candidate operation that wrote it. */
    opId: uuid('op_id')
      .notNull()
      .references(() => platformOps.id, { onDelete: 'cascade' }),
    version: integer('version').notNull(),
    cycle: integer('cycle').notNull(),
    round: integer('round').notNull(),
    commit: text('commit').notNull(),
    treeId: text('tree_id').notNull(),
    /** Hash of the frozen setup command and checks the candidate is checked against. */
    checksDigest: text('checks_digest').notNull(),
    planHash: text('plan_hash'),
    status: text('status').$type<CandidateStatus>().notNull().default('checking'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('candidates_version').on(t.taskId, t.version), uniqueIndex('candidates_op').on(t.opId)]
);

export type Candidate = typeof candidates.$inferSelect;

export type CheckRunStatus = 'passed' | 'failed' | 'timed_out';

/**
 * One check, or the setup before them, run by the platform against a
 * candidate. A result is reused for a later candidate with the same tree,
 * base, command and setup (reuse_key).
 */
export const checkRuns = pgTable(
  'check_runs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    taskId: uuid('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    candidateId: uuid('candidate_id')
      .notNull()
      .references(() => candidates.id, { onDelete: 'cascade' }),
    opId: uuid('op_id')
      .notNull()
      .references(() => platformOps.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    command: text('command').notNull(),
    reuseKey: text('reuse_key').notNull(),
    status: text('status').$type<CheckRunStatus>().notNull(),
    /** Null when it timed out or could not start. */
    exitCode: integer('exit_code'),
    durationMs: integer('duration_ms').notNull(),
    /** The end of its output, cut to a limit. */
    log: text('log').notNull().default(''),
    logTruncated: boolean('log_truncated').notNull().default(false),
    /** The earlier result this one was copied from. */
    reusedFrom: uuid('reused_from').references((): AnyPgColumn => checkRuns.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('check_runs_candidate_name').on(t.candidateId, t.name), index('check_runs_reuse').on(t.taskId, t.reuseKey)]
);

export type CheckRun = typeof checkRuns.$inferSelect;

/** check: a failed check; review: a member's verification; sign_off: raised when refusing to sign; person: a person asking for changes. */
export type FindingSource = 'check' | 'review' | 'sign_off' | 'person';
export type FindingSeverity = 'blocker' | 'major' | 'minor';
/** open until triaged; accepted or rejected by the lead; fixed once a fix for it is in. A failed check's finding is accepted from the start. */
export type FindingStatus = 'open' | 'accepted' | 'rejected' | 'fixed';

/** Something wrong with a candidate, raised by a check, a member, or a person. */
export const findings = pgTable(
  'findings',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    taskId: uuid('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    cycle: integer('cycle').notNull(),
    candidateId: uuid('candidate_id').references(() => candidates.id, { onDelete: 'set null' }),
    source: text('source').$type<FindingSource>().notNull(),
    checkRunId: uuid('check_run_id').references(() => checkRuns.id, { onDelete: 'cascade' }),
    /** The person's request for changes that raised it. */
    requestId: uuid('request_id').references((): AnyPgColumn => humanRequests.id, { onDelete: 'set null' }),
    /** The dispatch whose report raised it; null for checks and people. */
    dispatchId: uuid('dispatch_id').references(() => dispatches.id, { onDelete: 'set null' }),
    authorAgentId: uuid('author_agent_id').references(() => agents.id, { onDelete: 'set null' }),
    /** The package it is about; null for the whole result. */
    packageKey: text('package_key'),
    severity: text('severity').$type<FindingSeverity>().notNull(),
    /** Its place in the report that raised it, so a report is written once. */
    ordinal: integer('ordinal'),
    title: text('title').notNull(),
    body: text('body').notNull().default(''),
    status: text('status').$type<FindingStatus>().notNull().default('open'),
    triageReason: text('triage_reason'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('findings_check_run').on(t.checkRunId),
    uniqueIndex('findings_report_item').on(t.dispatchId, t.ordinal),
    uniqueIndex('findings_request').on(t.requestId),
    index('findings_task_status').on(t.taskId, t.status),
  ]
);

export type Finding = typeof findings.$inferSelect;

/** A member's signature on a candidate; one per member and candidate. */
export const signoffs = pgTable(
  'signoffs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    taskId: uuid('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    candidateId: uuid('candidate_id')
      .notNull()
      .references(() => candidates.id, { onDelete: 'cascade' }),
    agentId: uuid('agent_id').references(() => agents.id, { onDelete: 'set null' }),
    dispatchId: uuid('dispatch_id').references(() => dispatches.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('signoffs_candidate_agent').on(t.candidateId, t.agentId)]
);

export type Signoff = typeof signoffs.$inferSelect;

/** Tools whose effect is final for a run: they take effect at most once per run, whatever the arguments. */
export const TERMINAL_CONTROL_PLANE_TOOLS = [
  'submit_result',
  'submit_review',
  'submit_exploration',
  'submit_plan',
  'submit_plan_review',
  'submit_verification',
  'submit_triage',
  'submit_sign_off',
] as const;

/**
 * Control-plane writes a run committed, in call order. Each row lands in the
 * same transaction as the tool's writes, so a row exists exactly when the
 * effect does; a repeated call returns the stored result instead of writing
 * again.
 */
export const controlPlaneRequests = pgTable(
  'control_plane_requests',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    runId: uuid('run_id')
      .notNull()
      .references(() => runs.id, { onDelete: 'cascade' }),
    /** Owner epoch the call was fenced under. */
    epoch: integer('epoch').notNull(),
    seq: integer('seq').notNull(),
    tool: text('tool').notNull(),
    /** sha256 of the canonical JSON arguments. */
    argsHash: text('args_hash').notNull(),
    result: jsonb('result'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('control_plane_requests_run_seq').on(t.runId, t.seq),
    /** Terminal tools take effect at most once per run. Keep in step with TERMINAL_CONTROL_PLANE_TOOLS. */
    uniqueIndex('control_plane_requests_terminal')
      .on(t.runId, t.tool)
      .where(
        sql`${t.tool} IN ('submit_result', 'submit_review', 'submit_exploration', 'submit_plan', 'submit_plan_review', 'submit_verification', 'submit_triage', 'submit_sign_off')`
      ),
  ]
);

export type ControlPlaneRequest = typeof controlPlaneRequests.$inferSelect;

export type TurnKind = 'agent' | 'human' | 'system';

export type TurnStatus = 'pending' | 'running' | 'completed' | 'failed' | 'cancelled' | 'interrupted';

/** Structured output a turn hands back; shape depends on the reporting tool. */
export type TurnReport = Record<string, unknown>;

/**
 * One contribution to a task, in dispatch order: an agent's work or
 * statement, a person's interjection, or a platform event. seq is drawn from
 * tasks.turnCounter, so the timeline order never depends on clock ties.
 */
export const turns = pgTable(
  'turns',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    taskId: uuid('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    seq: integer('seq').notNull(),
    kind: text('kind').$type<TurnKind>().notNull(),
    agentId: uuid('agent_id').references(() => agents.id, { onDelete: 'set null' }),
    authorUserId: uuid('author_user_id').references(() => users.id, { onDelete: 'set null' }),
    runId: uuid('run_id').references(() => runs.id, { onDelete: 'set null' }),
    /** Owner epoch of the run that wrote the turn; null for human and legacy turns. */
    epoch: integer('epoch'),
    status: text('status').$type<TurnStatus>().notNull().default('pending'),
    report: jsonb('report').$type<TurnReport>(),
    content: text('content').notNull().default(''),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    completedAt: timestamp('completed_at', { withTimezone: true }),
  },
  (t) => [
    uniqueIndex('turns_task_seq').on(t.taskId, t.seq),
    index('turns_run').on(t.runId),
    check(
      'turns_author_matches_kind',
      sql`(${t.kind} = 'agent' OR ${t.agentId} IS NULL) AND (${t.kind} = 'human' OR ${t.authorUserId} IS NULL)`
    ),
  ]
);

export type Turn = typeof turns.$inferSelect;

export type RunEventKind =
  | 'message_delta'
  | 'tool_call'
  | 'tool_update'
  | 'permission'
  | 'usage'
  | 'status'
  | 'error';

/** Streamed runtime activity for one run; payloads are redacted and size-capped before insert. */
export const runEvents = pgTable(
  'run_events',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    runId: uuid('run_id')
      .notNull()
      .references(() => runs.id, { onDelete: 'cascade' }),
    /** Owner epoch the event was written under; null for legacy rows. */
    epoch: integer('epoch'),
    seq: integer('seq').notNull(),
    kind: text('kind').$type<RunEventKind>().notNull(),
    payload: jsonb('payload').$type<Record<string, unknown>>().notNull().default({}),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('run_events_run_seq').on(t.runId, t.seq)]
);

export type RunEvent = typeof runEvents.$inferSelect;

export type ApprovalDecision = 'approved' | 'changes_requested';

/**
 * A person's decision on a task's work; agents never approve, their verdicts
 * are turns. Code approvals pin the workspace fingerprint they were made
 * against, so any later change makes them stale.
 */
export const approvals = pgTable(
  'approvals',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    taskId: uuid('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    decision: text('decision').$type<ApprovalDecision>().notNull(),
    body: text('body').notNull(),
    changeSnapshotId: uuid('change_snapshot_id').references(
      (): AnyPgColumn => changeSnapshots.id,
      { onDelete: 'set null' }
    ),
    /** Null for tasks without a repository. */
    fingerprint: text('fingerprint'),
    /** A workshop approval is pinned to the candidate it approves. */
    candidateId: uuid('candidate_id').references((): AnyPgColumn => candidates.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('approvals_task_created').on(t.taskId, t.createdAt)]
);

export type Approval = typeof approvals.$inferSelect;

export type WorkspaceStatus =
  | 'preparing'
  | 'ready'
  | 'dirty'
  | 'conflicted'
  | 'merged'
  | 'retained'
  | 'abandoned'
  | 'missing'
  | 'error'
  /** A run that could write here lost its owner; only a person lifts this (reconcile or abandon). */
  | 'quarantined';

export const WORKSPACE_TERMINAL_STATUSES = [
  'merged',
  'retained',
  'abandoned',
] as const satisfies readonly WorkspaceStatus[];

/**
 * integration: the branch the platform merges into and delivers; member: one
 * agent's working branch; review: a read-only checkout for one reviewer;
 * check: where the platform runs a workshop's checks, detached at a candidate.
 */
export type WorkspaceKind = 'integration' | 'member' | 'review' | 'check';

/**
 * Task-scoped git worktree; a task can hold several. Status records only
 * observable filesystem and Git facts — review and approval state live on
 * the task and approvals. merged (landed on base), retained (branch kept,
 * task done) and abandoned (work discarded, task cancelled) are distinct
 * terminal outcomes. Partial unique indexes allow one active integration
 * workspace per task and one active workspace per (task, kind, agent).
 */
export const workspaces = pgTable(
  'workspaces',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    taskId: uuid('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    /** Survives repository removal so terminal rows keep their audit value. */
    repositoryId: uuid('repository_id').references(() => repositories.id, {
      onDelete: 'set null',
    }),
    kind: text('kind').$type<WorkspaceKind>().notNull(),
    /** Owning member for member and review workspaces; null for integration. */
    agentId: uuid('agent_id').references(() => agents.id, { onDelete: 'set null' }),
    /** Generated by the workspace driver; never supplied by the client. */
    worktreePath: text('worktree_path').notNull(),
    /** The branch the worktree was created on; null for detached worktrees (reviews, checks). */
    branchName: text('branch_name'),
    /** What the platform last checked out in the worktree; null when detached. Prepare and reconcile compare against it. */
    currentBranch: text('current_branch'),
    baseRef: text('base_ref').notNull(),
    /** Immutable creation point; cumulative diffs and change fingerprints are relative to it. */
    baseCommit: text('base_commit').notNull(),
    headCommit: text('head_commit'),
    status: text('status').$type<WorkspaceStatus>().notNull().default('preparing'),
    lastRunId: uuid('last_run_id').references(() => runs.id, { onDelete: 'set null' }),
    lastError: text('last_error'),
    preparedAt: timestamp('prepared_at', { withTimezone: true }),
    mergedAt: timestamp('merged_at', { withTimezone: true }),
    retainedAt: timestamp('retained_at', { withTimezone: true }),
    abandonedAt: timestamp('abandoned_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('workspaces_task_integration_active')
      .on(t.taskId)
      .where(
        sql`${t.kind} = 'integration' AND ${t.status} NOT IN ('merged', 'retained', 'abandoned')`
      ),
    uniqueIndex('workspaces_task_agent_active')
      .on(t.taskId, t.kind, t.agentId)
      .where(
        sql`${t.kind} <> 'integration' AND ${t.status} NOT IN ('merged', 'retained', 'abandoned')`
      ),
    index('workspaces_repository_status').on(t.repositoryId, t.status),
    index('workspaces_user_status').on(t.userId, t.status),
  ]
);

export type Workspace = typeof workspaces.$inferSelect;

/** Per-file view of a captured change set; paths are repo-relative. */
export interface ChangeSummary {
  files: { path: string; status: string; additions: number; deletions: number }[];
  untracked: string[];
  /** File lists capped at the summary limit; snapshot totals still reflect the full change set. */
  truncated?: boolean;
}

/**
 * Platform-collected git evidence for one run. The patch is cumulative
 * against the run's starting commit, so commits the agent created itself are
 * covered. changeFingerprint is content-only relative to the workspace base
 * commit (no HEAD, commit ids, or author metadata), so a checkpoint commit
 * of identical content leaves it — and any approval bound to it — unchanged.
 */
export const changeSnapshots = pgTable(
  'change_snapshots',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    runId: uuid('run_id')
      .notNull()
      .references(() => runs.id, { onDelete: 'cascade' }),
    /** run: captured by the run's owner; recovery: captured after the owner was lost. */
    kind: text('kind').$type<SnapshotKind>().notNull().default('run'),
    /** Owner epoch the capture was written under; null for legacy rows. */
    epoch: integer('epoch'),
    /** Nullable so snapshots outlive their workspace row, mirroring runs vs tasks. */
    workspaceId: uuid('workspace_id').references(
      () => workspaces.id,
      { onDelete: 'set null' }
    ),
    beforeHead: text('before_head').notNull(),
    afterHead: text('after_head').notNull(),
    changedFiles: integer('changed_files').notNull().default(0),
    additions: integer('additions').notNull().default(0),
    deletions: integer('deletions').notNull().default(0),
    /** Pre-run state, kept so pre-existing dirt is distinguishable from run output. */
    beforeSummaryJson: jsonb('before_summary_json')
      .$type<ChangeSummary>()
      .notNull()
      .default({ files: [], untracked: [] }),
    afterSummaryJson: jsonb('after_summary_json')
      .$type<ChangeSummary>()
      .notNull()
      .default({ files: [], untracked: [] }),
    changeFingerprint: text('change_fingerprint').notNull(),
    /** Git tree of the worktree at capture, untracked files included; null for captures made before it was recorded. */
    treeId: text('tree_id'),
    patchStorageKey: text('patch_storage_key'),
    patchTruncated: boolean('patch_truncated').notNull().default(false),
    /** A read-only run mutated tracked files; blocks automated verdicts. */
    policyViolation: boolean('policy_violation').notNull().default(false),
    capturedAt: timestamp('captured_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('change_snapshots_run_kind').on(t.runId, t.kind),
    check('change_snapshots_kind', sql`${t.kind} IN ('run', 'recovery')`),
    index('change_snapshots_workspace').on(t.workspaceId),
  ]
);

export type ChangeSnapshot = typeof changeSnapshots.$inferSelect;

export type HumanRequestKind =
  | 'input'
  | 'permission'
  | 'retry'
  | 'budget'
  | 'base_drift'
  | 'member_failed'
  | 'engine_error'
  | 'plan_dispute'
  | 'package_blocked'
  | 'workspace_recovery'
  | 'fix_limit'
  | 'approval';

export type HumanRequestStatus = 'open' | 'answered' | 'expired' | 'cancelled';

/** Something only a person can decide; open requests make up the inbox. */
export const humanRequests = pgTable(
  'human_requests',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    taskId: uuid('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    kind: text('kind').$type<HumanRequestKind>().notNull(),
    payload: jsonb('payload').$type<Record<string, unknown>>().notNull().default({}),
    choices: jsonb('choices').$type<string[]>().notNull().default([]),
    answer: jsonb('answer').$type<Record<string, unknown>>(),
    status: text('status').$type<HumanRequestStatus>().notNull().default('open'),
    /** Run that raised the request; cancelled with it when the run loses its owner. */
    runId: uuid('run_id').references((): AnyPgColumn => runs.id, { onDelete: 'set null' }),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    /**
     * Set on requests the workshop engine opens: kind, cycle, round, package
     * and worktree, so repeated advances reuse the open request.
     */
    dedupeKey: text('dedupe_key'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    answeredAt: timestamp('answered_at', { withTimezone: true }),
    answeredBy: uuid('answered_by').references(() => users.id, { onDelete: 'set null' }),
  },
  (t) => [
    index('human_requests_task_status').on(t.taskId, t.status),
    index('human_requests_run').on(t.runId),
    /** An interrupted run gets exactly one retry decision. */
    uniqueIndex('human_requests_one_retry_per_run').on(t.runId).where(sql`${t.kind} = 'retry'`),
    uniqueIndex('human_requests_open_dedupe')
      .on(t.taskId, t.dedupeKey)
      .where(sql`${t.status} = 'open' AND ${t.dedupeKey} IS NOT NULL`),
  ]
);

export type HumanRequest = typeof humanRequests.$inferSelect;
