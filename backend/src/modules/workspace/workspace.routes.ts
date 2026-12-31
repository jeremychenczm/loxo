import { Router, type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import { config } from '../../config';
import { packedCli } from '../../http/cli-download';
import { badRequest, HttpError } from '../../http/errors';
import {
  connectionPaused,
  connectionViewOf,
  createConnectCode,
  listConnections,
  previewConnectCode,
  redeemConnectCode,
  resumeOnComputer,
  revokeConnection,
  setConnectionPaused,
} from './connections.service';
import { connectionRecord } from './connection-record';
import { decisionDeliveries, fileReminders, reminderKey } from './deliveries.service';
import {
  affectedWorks,
  confirmDecision,
  decisionNotFound,
  parseDecisionProposal,
  parseDecisionQuery,
  parseWithdrawReason,
  proposeDecisionAsMember,
  searchDecisions,
  withdrawDecision,
} from './decisions.service';
import {
  confirmGoal,
  goalNotFound,
  listGoals,
  parseActiveGoal,
  parseGoalText,
  proposeGoalAsMember,
  withdrawGoal,
} from './goals.service';
import {
  listFilesForAgent,
  parsePublish,
  parseResourceName,
  parseVersionNumber,
  projectFiles,
  publishVersion,
  recordUse,
  resourceVersion,
} from './files.service';
import { accessOf, isUuid, workspaceGuard, type WorkspaceRequest } from './guard';
import { handleHook } from './hooks.service';
import { acceptInvite, createInvite, inviteNotFound, listInvites, parseInviteLifetime, previewInvite, revokeInvite } from './invites.service';
import type { AgentContext } from './connections.service';
import { eventsAfter, parseBaseVersion, parseEventPage, parseRequestId, StateConflict } from './ledger';
import { handleWorkspaceMcp, WORKSPACE_MCP_PATH } from './mcp';
import { changeMemberRole, leaveProject, listMembers, memberNotFound, parseGrantableRole, removeMember } from './members.service';
import {
  createProject,
  deleteProject,
  listProjects,
  parseProjectInput,
  parseProjectName,
  renameProject,
  toProjectView,
} from './projects.service';
import { AGENT_CLIENTS } from './schema';
import { sessionActivityOf, sessionActivityOfConnections } from './sessions.service';
import {
  changedPathsOf,
  listWorks,
  openWorkChanges,
  parseWorkChanges,
  parseWorkListState,
  updateWorkAsOwner,
  parseBranch,
  workView,
} from './works.service';

/**
 * HTTP routes of the shared workspace, mounted at /api/workspace. Every route
 * passes the workspace guard, whose rules live in ./policy. Code in this module
 * must not import the engine's modules; test/workspace/boundaries.test.ts
 * enforces it.
 */
export const workspaceRouter = Router();

type Handler = (req: WorkspaceRequest, res: Response) => Promise<void>;

function handle(fn: Handler) {
  return (req: Request, res: Response, next: NextFunction) => {
    fn(req as WorkspaceRequest, res).catch(next);
  };
}

function bodyOf(req: Request): Record<string, unknown> {
  return req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
}

function uuidParam(req: Request, name: string, missing: () => HttpError): string {
  const value = String(req.params[name] ?? '');
  if (!isUuid(value)) throw missing();
  return value;
}

const redeemSchema = z.object({
  code: z.string().min(1).max(200),
  client: z.enum(AGENT_CLIENTS),
  name: z.string().trim().max(60).optional(),
});

/**
 * The command the web shows for a new code. It installs the CLI from this
 * server; without a packed CLI it names the registry package it will become.
 */
function connectCommand(req: Request, code: string): string {
  const server = config.publicUrl() ?? `${req.protocol}://${req.get('host')}`;
  const cli = packedCli();
  return `${cli ? `npx --yes ${server}/cli/${cli}` : 'npx loxo'} connect ${code} --server ${server}`;
}

// Projects

workspaceRouter.get(
  '/projects',
  workspaceGuard,
  handle(async (req, res) => {
    res.json({ projects: await listProjects(accessOf(req).actorId!) });
  })
);

workspaceRouter.post(
  '/projects',
  workspaceGuard,
  handle(async (req, res) => {
    const project = await createProject(accessOf(req).actorId!, parseProjectInput(bodyOf(req)));
    res.status(201).json({ project });
  })
);

workspaceRouter.get(
  '/projects/:id',
  workspaceGuard,
  handle(async (req, res) => {
    const { project, role } = accessOf(req);
    res.json({ project: toProjectView(project!, role!) });
  })
);

workspaceRouter.patch(
  '/projects/:id',
  workspaceGuard,
  handle(async (req, res) => {
    const { actorId, project, role } = accessOf(req);
    const body = bodyOf(req);
    const renamed = await renameProject(
      project!.id,
      { userId: actorId! },
      role!,
      { name: parseProjectName(body.name), baseVersion: parseBaseVersion(body.baseVersion) },
      parseRequestId(body.requestId)
    );
    res.json({ project: renamed });
  })
);

workspaceRouter.delete(
  '/projects/:id',
  workspaceGuard,
  handle(async (req, res) => {
    await deleteProject(accessOf(req).project!.id);
    res.status(204).end();
  })
);

workspaceRouter.get(
  '/projects/:id/events',
  workspaceGuard,
  handle(async (req, res) => {
    const { after, limit } = parseEventPage(req.query as Record<string, unknown>);
    res.json(await eventsAfter(accessOf(req).project!.id, after, limit));
  })
);

// Current work and the shared goal

workspaceRouter.get(
  '/projects/:id/works',
  workspaceGuard,
  handle(async (req, res) => {
    const state = parseWorkListState(req.query.state);
    const works = await listWorks(accessOf(req).project!.id, state);
    const changed = await changedPathsOf(works.map((work) => work.id));
    res.json({ works: works.map((work) => ({ ...work, changedPaths: changed.get(work.id) ?? { total: 0, recent: [] } })) });
  })
);

workspaceRouter.get(
  '/works/:workId',
  workspaceGuard,
  handle(async (req, res) => {
    res.json({ work: await workView(accessOf(req).work!.id) });
  })
);

workspaceRouter.patch(
  '/works/:workId',
  workspaceGuard,
  handle(async (req, res) => {
    const { actorId, work } = accessOf(req);
    const body = bodyOf(req);
    const updated = await updateWorkAsOwner(
      work!,
      actorId!,
      { baseVersion: parseBaseVersion(body.baseVersion), changes: parseWorkChanges(body) },
      parseRequestId(body.requestId)
    );
    res.json({ work: updated });
  })
);

workspaceRouter.get(
  '/projects/:id/goals',
  workspaceGuard,
  handle(async (req, res) => {
    res.json({ goals: await listGoals(accessOf(req).project!.id) });
  })
);

workspaceRouter.post(
  '/projects/:id/goals',
  workspaceGuard,
  handle(async (req, res) => {
    const { actorId, project } = accessOf(req);
    const body = bodyOf(req);
    const goal = await proposeGoalAsMember(project!.id, actorId!, parseGoalText(body.text), parseRequestId(body.requestId));
    res.status(201).json({ goal });
  })
);

workspaceRouter.post(
  '/projects/:id/goals/:goalId/confirm',
  workspaceGuard,
  handle(async (req, res) => {
    const { actorId, project } = accessOf(req);
    const goalId = uuidParam(req, 'goalId', goalNotFound);
    const goal = await confirmGoal(project!.id, actorId!, goalId, parseActiveGoal(bodyOf(req).activeGoal));
    res.json({ goal });
  })
);

workspaceRouter.post(
  '/projects/:id/goals/:goalId/withdraw',
  workspaceGuard,
  handle(async (req, res) => {
    const { actorId, project } = accessOf(req);
    res.json({ goal: await withdrawGoal(project!.id, actorId!, uuidParam(req, 'goalId', goalNotFound)) });
  })
);

// Decisions and conventions

workspaceRouter.get(
  '/projects/:id/decisions',
  workspaceGuard,
  handle(async (req, res) => {
    const projectId = accessOf(req).project!.id;
    const query = parseDecisionQuery({ text: req.query.q, path: req.query.path, status: req.query.status });
    const decisions = await searchDecisions(projectId, query);
    // Who a draft would reach, and who a rule in force reaches; history reaches nobody.
    const reaching = (status: string) => status === 'draft' || status === 'confirmed';
    const [works, deliveries] = await Promise.all([
      decisions.some((d) => d.scope === 'paths' && reaching(d.status)) ? openWorkChanges(projectId) : [],
      decisionDeliveries(projectId, decisions),
    ]);
    res.json({
      decisions: decisions.map((decision) => ({
        ...decision,
        affectedWorks: reaching(decision.status) ? affectedWorks(decision, works) : null,
        delivery: deliveries.get(decision.id) ?? null,
      })),
    });
  })
);

workspaceRouter.post(
  '/projects/:id/decisions',
  workspaceGuard,
  handle(async (req, res) => {
    const { actorId, project } = accessOf(req);
    const body = bodyOf(req);
    const decision = await proposeDecisionAsMember(
      project!.id,
      actorId!,
      parseDecisionProposal(body),
      parseRequestId(body.requestId)
    );
    res.status(201).json({ decision });
  })
);

workspaceRouter.post(
  '/projects/:id/decisions/:decisionId/confirm',
  workspaceGuard,
  handle(async (req, res) => {
    const { actorId, project } = accessOf(req);
    const decisionId = uuidParam(req, 'decisionId', decisionNotFound);
    res.json({ decision: await confirmDecision(project!.id, actorId!, decisionId) });
  })
);

workspaceRouter.post(
  '/projects/:id/decisions/:decisionId/withdraw',
  workspaceGuard,
  handle(async (req, res) => {
    const { actorId, project } = accessOf(req);
    const decisionId = uuidParam(req, 'decisionId', decisionNotFound);
    const reason = parseWithdrawReason(bodyOf(req).reason);
    res.json({ decision: await withdrawDecision(project!.id, actorId!, decisionId, reason) });
  })
);

// Shared files, as members see them on the web

workspaceRouter.get(
  '/projects/:id/files',
  workspaceGuard,
  handle(async (req, res) => {
    const projectId = accessOf(req).project!.id;
    const resources = await projectFiles(projectId);
    const reminders = await fileReminders(projectId, resources);
    res.json({
      resources: resources.map((resource) => ({
        ...resource,
        uses: resource.uses.map((use) => ({ ...use, reminder: reminders.get(reminderKey(resource.id, use.work.workId)) ?? null })),
      })),
    });
  })
);

// Members and invites

workspaceRouter.get(
  '/projects/:id/members',
  workspaceGuard,
  handle(async (req, res) => {
    res.json({ members: await listMembers(accessOf(req).project!.id) });
  })
);

workspaceRouter.patch(
  '/projects/:id/members/:userId',
  workspaceGuard,
  handle(async (req, res) => {
    const { actorId, project } = accessOf(req);
    const role = parseGrantableRole(bodyOf(req).role);
    const member = await changeMemberRole(project!.id, actorId!, uuidParam(req, 'userId', memberNotFound), role);
    res.json({ member });
  })
);

workspaceRouter.delete(
  '/projects/:id/members/:userId',
  workspaceGuard,
  handle(async (req, res) => {
    const { actorId, project } = accessOf(req);
    await removeMember(project!.id, actorId!, uuidParam(req, 'userId', memberNotFound));
    res.status(204).end();
  })
);

workspaceRouter.post(
  '/projects/:id/leave',
  workspaceGuard,
  handle(async (req, res) => {
    const { actorId, project } = accessOf(req);
    await leaveProject(project!.id, actorId!);
    res.status(204).end();
  })
);

workspaceRouter.get(
  '/projects/:id/invites',
  workspaceGuard,
  handle(async (req, res) => {
    res.json({ invites: await listInvites(accessOf(req).project!.id) });
  })
);

workspaceRouter.post(
  '/projects/:id/invites',
  workspaceGuard,
  handle(async (req, res) => {
    const { actorId, project } = accessOf(req);
    const body = bodyOf(req);
    const created = await createInvite(project!.id, actorId!, parseGrantableRole(body.role), parseInviteLifetime(body.expiresInDays));
    res.status(201).json(created);
  })
);

workspaceRouter.delete(
  '/projects/:id/invites/:inviteId',
  workspaceGuard,
  handle(async (req, res) => {
    const { actorId, project } = accessOf(req);
    await revokeInvite(project!.id, actorId!, uuidParam(req, 'inviteId', inviteNotFound));
    res.status(204).end();
  })
);

workspaceRouter.get(
  '/invites/:token',
  workspaceGuard,
  handle(async (req, res) => {
    res.json(await previewInvite(String(req.params.token ?? '')));
  })
);

workspaceRouter.post(
  '/invites/:token/accept',
  workspaceGuard,
  handle(async (req, res) => {
    res.json(await acceptInvite(String(req.params.token ?? ''), accessOf(req).actorId!));
  })
);

// Connections, as members manage them on the web

workspaceRouter.post(
  '/projects/:id/connect-codes',
  workspaceGuard,
  handle(async (req, res) => {
    const { actorId, project } = accessOf(req);
    const { code, expiresAt } = await createConnectCode(project!.id, actorId!);
    res.status(201).json({ code, expiresAt, command: connectCommand(req, code) });
  })
);

workspaceRouter.get(
  '/projects/:id/connections',
  workspaceGuard,
  handle(async (req, res) => {
    const includeRevoked = req.query.include === 'revoked';
    const connections = await listConnections(accessOf(req).project!.id, { includeRevoked });
    const activity = await sessionActivityOfConnections(connections.map((connection) => connection.id));
    res.json({
      connections: connections.map((connection) => ({
        ...connection,
        hooks: activity.get(connection.id) ?? { sessions: 0, open: 0, lastStartedAt: null, lastEventAt: null },
      })),
    });
  })
);

workspaceRouter.get(
  '/connections/:connectionId/record',
  workspaceGuard,
  handle(async (req, res) => {
    res.json(await connectionRecord(accessOf(req).connection!.id));
  })
);

for (const [action, paused] of [
  ['pause', true],
  ['resume', false],
] as const) {
  workspaceRouter.post(
    `/connections/:connectionId/${action}`,
    workspaceGuard,
    handle(async (req, res) => {
      const { actorId, connection } = accessOf(req);
      res.json({ connection: await setConnectionPaused(connection!.id, paused, { userId: actorId! }) });
    })
  );
}

workspaceRouter.post(
  '/connections/:connectionId/revoke',
  workspaceGuard,
  handle(async (req, res) => {
    const { actorId, connection } = accessOf(req);
    res.json({ connection: await revokeConnection(connection!.id, { userId: actorId! }) });
  })
);

// The agent's side: `loxo connect`, the CLI's own calls, and MCP

workspaceRouter.post(
  '/connect/preview',
  workspaceGuard,
  handle(async (req, res) => {
    res.json(await previewConnectCode(bodyOf(req).code));
  })
);

workspaceRouter.post(
  '/connect',
  workspaceGuard,
  handle(async (req, res) => {
    const parsed = redeemSchema.safeParse(bodyOf(req));
    if (!parsed.success) throw badRequest('invalid_input', parsed.error.issues[0]?.message ?? 'Invalid input');
    const { code, client, name } = parsed.data;
    const redeemed = await redeemConnectCode(code, { client, name: name || null });
    res.status(201).json({ ...redeemed, mcpPath: WORKSPACE_MCP_PATH });
  })
);

workspaceRouter.get(
  '/connection',
  workspaceGuard,
  handle(async (req, res) => {
    const { connection, project, owner } = accessOf(req).agent!;
    res.json({
      connection: await connectionViewOf(connection.id),
      project: { id: project.id, name: project.name, repository: project.repository },
      member: { username: owner.username, role: owner.role },
      hooks: await sessionActivityOf(connection.id),
    });
  })
);

workspaceRouter.post(
  '/connection/pause',
  workspaceGuard,
  handle(async (req, res) => {
    const { connection, owner } = accessOf(req).agent!;
    const actor = { userId: owner.userId, connectionId: connection.id };
    res.json({ connection: await setConnectionPaused(connection.id, true, actor, { fromComputer: true }) });
  })
);

/** Where the owner resumes a connection; the CLI prints it for `loxo resume`. */
function connectionPageUrl(req: Request, projectId: string, connectionId: string): string {
  const web = config.webUrl() ?? `${req.protocol}://${req.get('host')}`;
  return `${web}/projects/${projectId}/connections?connection=${connectionId}`;
}

workspaceRouter.post(
  '/connection/resume',
  workspaceGuard,
  handle(async (req, res) => {
    const { connection, project } = accessOf(req).agent!;
    const view = await resumeOnComputer(connection.id);
    if (view.status !== 'active') {
      res.status(403).json({
        code: 'resume_on_web',
        message: 'Only the owner can resume this connection, on the Loxo web page',
        url: connectionPageUrl(req, project.id, connection.id),
      });
      return;
    }
    res.json({ connection: view });
  })
);

workspaceRouter.post(
  '/connection/revoke',
  workspaceGuard,
  handle(async (req, res) => {
    const { connection, owner } = accessOf(req).agent!;
    res.json({ connection: await revokeConnection(connection.id, { userId: owner.userId, connectionId: connection.id }) });
  })
);

workspaceRouter.post(
  '/hook',
  workspaceGuard,
  handle(async (req, res) => {
    res.json(await handleHook(accessOf(req).agent!, req.body));
  })
);

/** A paused connection shares and receives nothing, shared files included. */
function activeAgent(req: WorkspaceRequest): AgentContext {
  const agent = accessOf(req).agent!;
  if (agent.connection.status === 'paused') throw connectionPaused();
  return agent;
}

function requiredRequestId(value: unknown): string {
  const id = parseRequestId(value);
  if (!id) throw badRequest('invalid_input', 'requestId is required: generate one, and send it again when retrying');
  return id;
}

workspaceRouter.get(
  '/files',
  workspaceGuard,
  handle(async (req, res) => {
    const branch = req.query.branch === undefined ? null : parseBranch(req.query.branch);
    res.json({ resources: await listFilesForAgent(activeAgent(req), branch) });
  })
);

workspaceRouter.get(
  '/files/version',
  workspaceGuard,
  handle(async (req, res) => {
    const agent = activeAgent(req);
    const version = req.query.version === undefined ? null : parseVersionNumber(req.query.version);
    res.json(await resourceVersion(agent.project.id, parseResourceName(req.query.name), version));
  })
);

workspaceRouter.post(
  '/files/publish',
  workspaceGuard,
  handle(async (req, res) => {
    const body = bodyOf(req);
    res.status(201).json(await publishVersion(activeAgent(req), parsePublish(body), requiredRequestId(body.requestId)));
  })
);

workspaceRouter.post(
  '/files/uses',
  workspaceGuard,
  handle(async (req, res) => {
    const body = bodyOf(req);
    if (body.kind !== 'opened') {
      throw badRequest('invalid_input', 'kind must be opened; agents record other uses with loxo_record_use');
    }
    const use = await recordUse(
      activeAgent(req),
      {
        name: parseResourceName(body.name),
        version: parseVersionNumber(body.version),
        branch: parseBranch(body.branch),
        kind: 'opened',
        purpose: null,
      },
      parseRequestId(body.requestId)
    );
    res.status(201).json({ use });
  })
);

workspaceRouter
  .route('/mcp')
  .post(
    workspaceGuard,
    handle(async (req, res) => {
      await handleWorkspaceMcp(req, res, accessOf(req).agent!);
    })
  )
  .all(workspaceGuard, (_req, res) => {
    res.status(405).json({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed' }, id: null });
  });

/**
 * MCP clients expect JSON-RPC errors, and a conflict also carries the state it
 * conflicted with; everything else falls through to the app's error handler.
 */
workspaceRouter.use((err: unknown, req: Request, res: Response, next: NextFunction) => {
  if (req.path === '/mcp' && err instanceof HttpError) {
    const data = { code: err.code, ...(err instanceof StateConflict ? err.details : {}) };
    res.status(err.status).json({ jsonrpc: '2.0', error: { code: -32001, message: err.message, data }, id: null });
    return;
  }
  if (err instanceof StateConflict) {
    res.status(err.status).json({ code: err.code, message: err.message, ...err.details });
    return;
  }
  next(err);
});
