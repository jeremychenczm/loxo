import type { RepositoryRole } from '../../db/schema';

/**
 * The workspace's permission tables. Roles mean the same as on repositories;
 * a route without a rule here is refused.
 */

export type ProjectAction =
  | 'view'
  | 'connect_agent'
  | 'propose'
  | 'decide'
  | 'manage_members'
  | 'revoke_others'
  | 'manage_project'
  | 'delete_project';

/** The lowest role each action needs; every role includes the ones below it. */
export const PROJECT_ACTIONS: Readonly<Record<ProjectAction, RepositoryRole>> = {
  view: 'read',
  connect_agent: 'write',
  /** Drafting a goal or proposing a decision; an agent may do it for its owner. */
  propose: 'write',
  /** Confirming or withdrawing goals and decisions; people only, on the web. */
  decide: 'maintain',
  manage_members: 'admin',
  revoke_others: 'admin',
  manage_project: 'admin',
  delete_project: 'owner',
};

/** The role a connection's owner must keep for the connection to work. */
export const CONNECTION_MIN_ROLE: RepositoryRole = PROJECT_ACTIONS.connect_agent;

export type WorkspaceRouteRule =
  /** No sign-in; the code or invite token in the request is the capability. */
  | { access: 'public' }
  | { access: 'signed_in' }
  /** A member of the project in `:id` with at least the action's role. */
  | { access: 'project'; action: ProjectAction }
  /** The connection in `:connectionId`: its owner, or a member allowed `othersNeed` when given. */
  | { access: 'connection'; othersNeed?: ProjectAction }
  /** The work in `:workId`: the owner of its connection, or a member allowed `othersNeed` when given. */
  | { access: 'work'; othersNeed?: ProjectAction }
  /** An agent's connection token. */
  | { access: 'agent' };

const signedIn: WorkspaceRouteRule = { access: 'signed_in' };
const agent: WorkspaceRouteRule = { access: 'agent' };
const view: WorkspaceRouteRule = { access: 'project', action: 'view' };
const manageMembers: WorkspaceRouteRule = { access: 'project', action: 'manage_members' };

export const WORKSPACE_ROUTE_RULES: Readonly<Record<string, WorkspaceRouteRule>> = {
  'POST /auth/register': { access: 'public' },
  'POST /auth/login': { access: 'public' },
  'POST /auth/setup': { access: 'public' },
  'GET /auth/server': { access: 'public' },
  'GET /auth/me': signedIn,
  'GET /api/workspace/projects': signedIn,
  'POST /api/workspace/projects': signedIn,
  'GET /api/workspace/projects/:id': view,
  'PATCH /api/workspace/projects/:id': { access: 'project', action: 'manage_project' },
  'DELETE /api/workspace/projects/:id': { access: 'project', action: 'delete_project' },
  'GET /api/workspace/projects/:id/events': view,

  'GET /api/workspace/projects/:id/works': view,
  'GET /api/workspace/works/:workId': { access: 'work', othersNeed: 'view' },
  'PATCH /api/workspace/works/:workId': { access: 'work' },
  'GET /api/workspace/projects/:id/goals': view,
  'POST /api/workspace/projects/:id/goals': { access: 'project', action: 'propose' },
  'POST /api/workspace/projects/:id/goals/:goalId/confirm': { access: 'project', action: 'decide' },
  'POST /api/workspace/projects/:id/goals/:goalId/withdraw': { access: 'project', action: 'decide' },
  'GET /api/workspace/projects/:id/decisions': view,
  'POST /api/workspace/projects/:id/decisions': { access: 'project', action: 'propose' },
  'POST /api/workspace/projects/:id/decisions/:decisionId/confirm': { access: 'project', action: 'decide' },
  'POST /api/workspace/projects/:id/decisions/:decisionId/withdraw': { access: 'project', action: 'decide' },
  'GET /api/workspace/projects/:id/files': view,

  'GET /api/workspace/projects/:id/members': view,
  'PATCH /api/workspace/projects/:id/members/:userId': manageMembers,
  'DELETE /api/workspace/projects/:id/members/:userId': manageMembers,
  'POST /api/workspace/projects/:id/leave': view,
  'GET /api/workspace/projects/:id/invites': manageMembers,
  'POST /api/workspace/projects/:id/invites': manageMembers,
  'DELETE /api/workspace/projects/:id/invites/:inviteId': manageMembers,
  // Opened from the link before signing in.
  'GET /api/workspace/invites/:token': { access: 'public' },
  'POST /api/workspace/invites/:token/accept': signedIn,

  'POST /api/workspace/projects/:id/connect-codes': { access: 'project', action: 'connect_agent' },
  'GET /api/workspace/projects/:id/connections': view,
  // What Loxo keeps about an agent: its owner's view, also open to members since every part is shown to them elsewhere.
  'GET /api/workspace/connections/:connectionId/record': { access: 'connection', othersNeed: 'view' },
  'POST /api/workspace/connections/:connectionId/pause': { access: 'connection' },
  'POST /api/workspace/connections/:connectionId/resume': { access: 'connection' },
  'POST /api/workspace/connections/:connectionId/revoke': { access: 'connection', othersNeed: 'revoke_others' },

  // `loxo connect` on the member's computer; the code in the body is the capability.
  'POST /api/workspace/connect/preview': { access: 'public' },
  'POST /api/workspace/connect': { access: 'public' },
  'GET /api/workspace/connection': agent,
  'POST /api/workspace/connection/pause': agent,
  'POST /api/workspace/connection/resume': agent,
  'POST /api/workspace/connection/revoke': agent,
  'POST /api/workspace/hook': agent,
  // Shared files from `loxo files`, `loxo open` and `loxo publish`; a connection already needs write.
  'GET /api/workspace/files': agent,
  'GET /api/workspace/files/version': agent,
  'POST /api/workspace/files/publish': agent,
  'POST /api/workspace/files/uses': agent,
  'POST /api/workspace/mcp': agent,
  'ALL /api/workspace/mcp': agent,
};
