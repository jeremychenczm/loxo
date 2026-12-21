import type { HumanRequestKind, RepositoryRole } from '../../db/schema';
import type { ControlPlaneTool } from '../control-plane/names';

/**
 * The permission tables. Anything not listed here is refused: a route without
 * a rule, a request choice without a requirement, an unknown tool or frame.
 */

export type RepositoryAction =
  | 'view'
  | 'create_task'
  | 'speak'
  | 'advance_task'
  | 'review'
  | 'edit_task'
  | 'manage_task'
  | 'approve_merge'
  | 'pool_own_agent'
  | 'change_default_branch'
  | 'change_settings'
  | 'manage_members'
  | 'delete_repository';

/**
 * What a person needs. A task's creator counts only while they still hold at
 * least write; the merge threshold is the repository's `merge_min_role`, which
 * the owner always meets.
 */
export type Requirement =
  | { role: RepositoryRole }
  | { roleOrCreator: RepositoryRole }
  | { mergeThreshold: true }
  | { agentOwner: true };

export const REPOSITORY_ACTIONS: Readonly<Record<RepositoryAction, Requirement>> = {
  view: { role: 'read' },
  create_task: { role: 'write' },
  speak: { role: 'write' },
  advance_task: { role: 'write' },
  review: { role: 'write' },
  edit_task: { roleOrCreator: 'maintain' },
  manage_task: { roleOrCreator: 'maintain' },
  approve_merge: { mergeThreshold: true },
  pool_own_agent: { role: 'write' },
  change_default_branch: { role: 'maintain' },
  change_settings: { role: 'admin' },
  manage_members: { role: 'admin' },
  delete_repository: { role: 'owner' },
};

const CARRY_ON: Requirement = { role: 'write' };
/** Choices that drop or move someone else's work. */
const SET_ASIDE: Requirement = { roleOrCreator: 'maintain' };

/**
 * Who may answer each request kind with each choice. `*` matches any text (a
 * free-form answer); `reassign:*` matches every reassignment target.
 */
export const REQUEST_CHOICES: Readonly<Record<HumanRequestKind, Readonly<Record<string, Requirement>>>> = {
  input: { '*': CARRY_ON },
  permission: { allow: { agentOwner: true }, deny: { agentOwner: true } },
  retry: { continue: CARRY_ON, discard: SET_ASIDE, stop: SET_ASIDE },
  // Nothing opens budget requests yet; answering one is refused until something does.
  budget: {},
  base_drift: { retry: CARRY_ON, stop: SET_ASIDE },
  member_failed: { retry: CARRY_ON, skip: SET_ASIDE, stop: SET_ASIDE },
  engine_error: { retry: CARRY_ON, stop: SET_ASIDE },
  plan_dispute: { proceed: CARRY_ON, stop: SET_ASIDE },
  package_blocked: { retry: CARRY_ON, proceed: CARRY_ON, skip: SET_ASIDE, stop: SET_ASIDE, 'reassign:*': SET_ASIDE },
  workspace_recovery: { keep: CARRY_ON, discard: SET_ASIDE, stop: SET_ASIDE },
  fix_limit: { another_round: CARRY_ON, sign_off: CARRY_ON, stop: SET_ASIDE },
  approval: { approve: { mergeThreshold: true }, request_changes: CARRY_ON, stop: SET_ASIDE },
};

export function requirementForChoice(kind: HumanRequestKind, choice: string): Requirement | null {
  const table = REQUEST_CHOICES[kind];
  if (!table) return null;
  if (Object.hasOwn(table, choice)) return table[choice]!;
  const prefixed = Object.keys(table).find((key) => key.endsWith(':*') && choice.startsWith(key.slice(0, -1)));
  if (prefixed) return table[prefixed]!;
  return Object.hasOwn(table, '*') ? table['*']! : null;
}

/**
 * How each route is guarded. `repository` and `task` routes take the id in
 * `:id`; `fields` / `body` pick a stricter action from what the request asks
 * to change.
 */
export type RouteRule =
  | { access: 'public' }
  /** The agent control plane: a per-run token, then the tool table. */
  | { access: 'run_token' }
  /** The signed-in person's own account and personal resources: agents, providers, crews. */
  | { access: 'self' }
  /**
   * Joining through an invite link: any signed-in account. The token in the
   * path is the capability; the handler checks it is still valid.
   */
  | { access: 'invite_link' }
  /**
   * Creating a repository: the server operator, or any signed-in account when
   * LOXO_REPOSITORY_CREATORS=all.
   */
  | { access: 'repository_create' }
  /** Returns only what the person may view. */
  | { access: 'listing' }
  | { access: 'repository'; action: RepositoryAction; fields?: Readonly<Record<string, RepositoryAction>> }
  | {
      access: 'task';
      action: RepositoryAction;
      body?: { field: string; values: Readonly<Record<string, RepositoryAction>> };
    }
  /** Creating a task: create_task on the repository named in the body, or a personal task. */
  | { access: 'task_create' }
  /** A run: view on its task, or the owner of its agent. */
  | { access: 'run' }
  /** Answering a request: the kind and choice table. */
  | { access: 'request' };

const self: RouteRule = { access: 'self' };
const viewTask: RouteRule = { access: 'task', action: 'view' };
const advanceTask: RouteRule = { access: 'task', action: 'advance_task' };
const manageTask: RouteRule = { access: 'task', action: 'manage_task' };

export const ROUTE_RULES: Readonly<Record<string, RouteRule>> = {
  'GET /health': { access: 'public' },
  'POST /mcp': { access: 'run_token' },
  'ALL /mcp': { access: 'run_token' },

  'POST /auth/register': { access: 'public' },
  'POST /auth/login': { access: 'public' },
  'POST /auth/setup': { access: 'public' },
  // Sign-up and invite pages read these settings before anyone signs in.
  'GET /auth/server': { access: 'public' },
  'GET /auth/me': self,

  'GET /api/providers': self,
  'GET /api/providers/runtime-health': self,
  'POST /api/providers': self,
  'PATCH /api/providers/:id': self,
  'DELETE /api/providers/:id': self,

  // Embedded through <img>, which cannot send credentials; the agent id is the capability.
  'GET /api/agents/:id/avatar': { access: 'public' },
  'GET /api/agents': self,
  'POST /api/agents': self,
  'GET /api/agents/:id': self,
  'PATCH /api/agents/:id': self,
  'PATCH /api/agents/:id/config': self,
  'DELETE /api/agents/:id': self,
  'POST /api/agents/:id/avatar': self,
  'GET /api/agents/:id/diagnostics': self,

  'GET /api/crews': self,
  'POST /api/crews': self,
  'GET /api/crews/:id': self,
  'PATCH /api/crews/:id': self,
  'DELETE /api/crews/:id': self,

  'GET /api/repositories': { access: 'listing' },
  'POST /api/repositories': { access: 'repository_create' },
  'GET /api/repositories/:id': { access: 'repository', action: 'view' },
  'PATCH /api/repositories/:id': {
    access: 'repository',
    action: 'change_settings',
    fields: { defaultBranch: 'change_default_branch' },
  },
  'POST /api/repositories/:id/inspect': { access: 'repository', action: 'view' },
  'DELETE /api/repositories/:id': { access: 'repository', action: 'delete_repository' },

  'GET /api/tasks': { access: 'listing' },
  'GET /api/tasks/board': { access: 'listing' },
  'POST /api/tasks': { access: 'task_create' },
  'GET /api/tasks/:id': viewTask,
  'PATCH /api/tasks/:id': { access: 'task', action: 'edit_task' },
  'DELETE /api/tasks/:id': manageTask,
  'POST /api/tasks/:id/move': {
    access: 'task',
    action: 'advance_task',
    body: { field: 'status', values: { cancelled: 'manage_task', done: 'manage_task' } },
  },
  'POST /api/tasks/:id/start': advanceTask,
  'POST /api/tasks/:id/stop': manageTask,
  'POST /api/tasks/:id/wake': { access: 'task', action: 'speak' },
  'GET /api/tasks/:id/workshop': viewTask,
  'GET /api/tasks/:id/workshop/diff': viewTask,
  'GET /api/tasks/:id/turns': viewTask,
  'POST /api/tasks/:id/turns': { access: 'task', action: 'speak' },
  'GET /api/tasks/:id/approvals': viewTask,
  'POST /api/tasks/:id/approvals': {
    access: 'task',
    action: 'review',
    body: { field: 'decision', values: { approved: 'approve_merge' } },
  },
  'GET /api/tasks/:id/workspace': viewTask,
  'GET /api/tasks/:id/changes': viewTask,
  'POST /api/tasks/:id/workspace/prepare': advanceTask,
  'POST /api/tasks/:id/workspace/reconcile': advanceTask,
  'POST /api/tasks/:id/workspaces/:workspaceId/reconcile': advanceTask,
  'POST /api/tasks/:id/workspace/merge': { access: 'task', action: 'approve_merge' },
  'POST /api/tasks/:id/workspace/keep-branch': manageTask,
  'POST /api/tasks/:id/workspace/abandon': manageTask,

  'GET /api/runs': { access: 'listing' },
  'GET /api/runs/:id': { access: 'run' },
  'GET /api/runs/:id/events': { access: 'run' },

  'GET /api/human-requests': { access: 'listing' },
  'POST /api/human-requests/:id/answer': { access: 'request' },

  // Members and invites; the role limits on top of manage_members live in the members service.
  'GET /api/repositories/:id/members': { access: 'repository', action: 'view' },
  'PATCH /api/repositories/:id/members/:userId': { access: 'repository', action: 'manage_members' },
  'DELETE /api/repositories/:id/members/:userId': { access: 'repository', action: 'manage_members' },
  'POST /api/repositories/:id/leave': { access: 'repository', action: 'view' },
  'GET /api/repositories/:id/invites': { access: 'repository', action: 'manage_members' },
  'POST /api/repositories/:id/invites': { access: 'repository', action: 'manage_members' },
  'DELETE /api/repositories/:id/invites/:inviteId': { access: 'repository', action: 'manage_members' },
  // Opened from the link before signing in; the token is the capability.
  'GET /api/invites/:token': { access: 'public' },
  'POST /api/invites/:token/accept': { access: 'invite_link' },
};

/** The actions a repository or task route needs for this request body: its own, plus any a field or value calls for. */
export function actionsForRoute(rule: RouteRule, body: Record<string, unknown> = {}): RepositoryAction[] {
  if (rule.access === 'repository') {
    const fields = Object.keys(body);
    const picked = fields.map((field) => rule.fields?.[field] ?? rule.action);
    return [...new Set(picked.length > 0 ? picked : [rule.action])];
  }
  if (rule.access === 'task') {
    if (!rule.body) return [rule.action];
    const value = body[rule.body.field];
    return [typeof value === 'string' && rule.body.values[value] ? rule.body.values[value]! : rule.action];
  }
  return [];
}

/** Control plane tools: each is allowed only when the run's phase offers it. */
export const CONTROL_PLANE_TOOL_RULES: Readonly<Record<ControlPlaneTool, 'when_offered'>> = {
  get_task: 'when_offered',
  comment_on_task: 'when_offered',
  ask_blocker: 'when_offered',
  submit_result: 'when_offered',
  submit_exploration: 'when_offered',
  submit_plan: 'when_offered',
  submit_plan_review: 'when_offered',
  submit_verification: 'when_offered',
  submit_triage: 'when_offered',
  submit_sign_off: 'when_offered',
};

/** WebSocket frames a client may send. */
export const FRAME_RULES: Readonly<Record<string, 'any' | { task: RepositoryAction }>> = {
  ping: 'any',
  // Leaving only affects the sender's own socket.
  'task.unsubscribe': 'any',
  'task.subscribe': { task: 'view' },
};
