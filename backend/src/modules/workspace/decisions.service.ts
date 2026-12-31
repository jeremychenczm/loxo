import { and, asc, count, eq, ilike, or, sql, type SQL } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { db, type Executor, type Tx } from '../../db/client';
import { users } from '../../db/schema';
import { badRequest, HttpError } from '../../http/errors';
import { actorOfAgent, assertConnectionActive, type AgentContext } from './connections.service';
import { changeProject, StateConflict, type ProjectChange } from './ledger';
import { lockRoleFor } from './members.service';
import { parseRepoPath, parseScopePatterns, scopeCovers, scopeReaches } from './path-scope';
import {
  agentConnections,
  DECISION_STATUSES,
  projectDecisions,
  projectWorks,
  type AgentClient,
  type DecisionScope,
  type DecisionStatus,
  type ProjectDecision,
} from './schema';
import { openWorkOn, type WorkChangeSet } from './works.service';

/**
 * The project's public context: decisions and conventions. Members with
 * write, or their agents, propose; a maintainer confirms or withdraws on the
 * web. Changing a decision means proposing one that replaces it. Only
 * confirmed decisions are selected for delivery to agents as rules; drafts
 * and history are found only by searching, labeled with their status.
 */

const MAX_TEXT_LENGTH = 300;
const MAX_REASON_LENGTH = 600;
const MAX_WITHDRAW_REASON_LENGTH = 300;
const MAX_QUERY_LENGTH = 200;
const COMMIT = /^[0-9a-f]{7,40}$/i;
/** Line breaks are fine in written text; other control characters are not. */
const UNPRINTABLE = /[\u0000-\u0009\u000b-\u001f\u007f]/;
const STATUS_ORDER: Readonly<Record<DecisionStatus, number>> = { confirmed: 0, draft: 1, superseded: 2, withdrawn: 3 };

export interface DecisionView {
  id: string;
  number: number;
  text: string;
  reason: string | null;
  scope: DecisionScope;
  /** Path patterns; empty for the whole team. */
  paths: string[];
  status: DecisionStatus;
  replaces: number | null;
  replacedBy: number | null;
  proposedBy: { userId: string; username: string } | null;
  /** Set when an agent proposed it for its owner. */
  proposedByAgent: { connectionId: string; client: AgentClient; name: string | null } | null;
  proposedInWork: { workId: string; branch: string } | null;
  commit: string | null;
  /** Who confirmed it, or who withdrew it once withdrawn. */
  decidedBy: { userId: string; username: string } | null;
  decidedAt: Date | null;
  withdrawReason: string | null;
  createdAt: Date;
}

export interface DecisionProposal {
  text: string;
  reason: string | null;
  scope: DecisionScope;
  paths: string[];
  replaces: number | null;
  commit: string | null;
}

export interface DecisionQuery {
  text: string | null;
  path: string | null;
  status: DecisionStatus | 'any';
}

export const decisionNotFound = (message = 'Decision not found') => new HttpError(404, 'decision_not_found', message);

function writtenText(value: unknown, field: string, max: number, required: boolean): string | null {
  if (value === undefined || value === null) {
    if (required) throw badRequest('invalid_input', `${field} is required`);
    return null;
  }
  if (typeof value !== 'string') throw badRequest('invalid_input', `${field} must be text`);
  const text = value.trim();
  if (!text) {
    if (required) throw badRequest('invalid_input', `${field} must not be empty`);
    return null;
  }
  if (text.length > max) throw badRequest('invalid_input', `${field} can be at most ${max} characters`);
  if (UNPRINTABLE.test(text)) throw badRequest('invalid_input', `${field} must be plain text`);
  return text;
}

/** Validates a proposal: its text, where it applies, and what it replaces. */
export function parseDecisionProposal(body: Record<string, unknown>): DecisionProposal {
  const text = writtenText(body.text, 'text', MAX_TEXT_LENGTH, true)!;
  const reason = writtenText(body.reason, 'reason', MAX_REASON_LENGTH, false);
  const team = body.team === true;
  const hasPaths = body.paths !== undefined && body.paths !== null;
  if (team === hasPaths || (body.team !== undefined && typeof body.team !== 'boolean')) {
    throw badRequest(
      'invalid_input',
      'Say where the decision applies: team: true for the whole team, or paths such as ["backend/src/orders/**"]'
    );
  }
  let replaces: number | null = null;
  if (body.replaces !== undefined && body.replaces !== null) {
    if (typeof body.replaces !== 'number' || !Number.isInteger(body.replaces) || body.replaces < 1) {
      throw badRequest('invalid_input', 'replaces must be the number of the confirmed decision this one replaces');
    }
    replaces = body.replaces;
  }
  let commit: string | null = null;
  if (body.commit !== undefined && body.commit !== null) {
    if (typeof body.commit !== 'string' || !COMMIT.test(body.commit)) {
      throw badRequest('invalid_input', 'commit must be a commit id of 7 to 40 hexadecimal characters');
    }
    commit = body.commit.toLowerCase();
  }
  return {
    text,
    reason,
    scope: team ? 'team' : 'paths',
    paths: team ? [] : parseScopePatterns(body.paths),
    replaces,
    commit,
  };
}

export function parseWithdrawReason(value: unknown): string {
  return writtenText(value, 'reason', MAX_WITHDRAW_REASON_LENGTH, true)!;
}

export function parseDecisionQuery(input: { text?: unknown; path?: unknown; status?: unknown }): DecisionQuery {
  let text: string | null = null;
  if (input.text !== undefined && input.text !== '') {
    if (typeof input.text !== 'string' || input.text.trim().length > MAX_QUERY_LENGTH) {
      throw badRequest('invalid_input', `Search for one piece of text of at most ${MAX_QUERY_LENGTH} characters`);
    }
    text = input.text.trim() || null;
  }
  const path = input.path === undefined || input.path === '' ? null : parseRepoPath(input.path);
  const status = input.status === undefined || input.status === '' ? 'any' : input.status;
  if (status !== 'any' && !DECISION_STATUSES.includes(status as DecisionStatus)) {
    throw badRequest('invalid_input', `status must be any, or one of: ${DECISION_STATUSES.join(', ')}`);
  }
  return { text, path, status: status as DecisionStatus | 'any' };
}

const proposer = alias(users, 'decision_proposer');
const decider = alias(users, 'decision_decider');

async function decisionsWhere(ex: Executor, where: SQL | undefined): Promise<DecisionView[]> {
  const rows = await ex
    .select({
      decision: projectDecisions,
      proposerName: proposer.username,
      deciderName: decider.username,
      client: agentConnections.client,
      agentName: agentConnections.name,
      branch: projectWorks.branch,
    })
    .from(projectDecisions)
    .leftJoin(proposer, eq(proposer.id, projectDecisions.proposedBy))
    .leftJoin(decider, eq(decider.id, projectDecisions.decidedBy))
    .leftJoin(agentConnections, eq(agentConnections.id, projectDecisions.proposedByConnection))
    .leftJoin(projectWorks, eq(projectWorks.id, projectDecisions.proposedInWork))
    .where(where)
    .orderBy(asc(projectDecisions.number));
  return rows.map(({ decision, proposerName, deciderName, client, agentName, branch }) => ({
    id: decision.id,
    number: decision.number,
    text: decision.text,
    reason: decision.reason,
    scope: decision.scope,
    paths: decision.paths,
    status: decision.status,
    replaces: decision.replaces,
    replacedBy: decision.replacedBy,
    proposedBy: decision.proposedBy && proposerName ? { userId: decision.proposedBy, username: proposerName } : null,
    proposedByAgent:
      decision.proposedByConnection && client
        ? { connectionId: decision.proposedByConnection, client, name: agentName }
        : null,
    proposedInWork: decision.proposedInWork && branch ? { workId: decision.proposedInWork, branch } : null,
    commit: decision.commit,
    decidedBy: decision.decidedBy && deciderName ? { userId: decision.decidedBy, username: deciderName } : null,
    decidedAt: decision.decidedAt,
    withdrawReason: decision.withdrawReason,
    createdAt: decision.createdAt,
  }));
}

async function decisionView(decisionId: string, ex: Executor = db): Promise<DecisionView> {
  const [view] = await decisionsWhere(ex, eq(projectDecisions.id, decisionId));
  if (!view) throw decisionNotFound();
  return view;
}

function escapeLike(text: string): string {
  return text.replace(/[\\%_]/g, (match) => `\\${match}`);
}

/**
 * Decisions of every status, confirmed first, then drafts, then history;
 * newest first within each. A path selects the decisions that apply to it
 * or, for a folder, to anything inside it, the team-wide ones included.
 */
export async function searchDecisions(projectId: string, query: DecisionQuery): Promise<DecisionView[]> {
  const conditions: SQL[] = [eq(projectDecisions.projectId, projectId)];
  if (query.status !== 'any') conditions.push(eq(projectDecisions.status, query.status));
  if (query.text) {
    const pattern = `%${escapeLike(query.text)}%`;
    conditions.push(or(ilike(projectDecisions.text, pattern), ilike(projectDecisions.reason, pattern))!);
  }
  const found = await decisionsWhere(db, and(...conditions));
  const { path } = query;
  return found
    .filter((decision) => !path || decision.scope === 'team' || scopeReaches(decision.paths, path))
    .sort((a, b) => STATUS_ORDER[a.status] - STATUS_ORDER[b.status] || b.number - a.number);
}

/** Confirmed decisions for the whole team, oldest first: they go into every briefing. */
export function teamDecisions(projectId: string): Promise<DecisionView[]> {
  return decisionsWhere(
    db,
    and(
      eq(projectDecisions.projectId, projectId),
      eq(projectDecisions.status, 'confirmed'),
      eq(projectDecisions.scope, 'team')
    )
  );
}

/**
 * Confirmed path-scoped decisions that cover any of `paths`, each with the
 * paths it covers; what an agent touching those paths is handed as rules.
 * `paths` are normalized repository paths.
 */
export async function decisionsCovering(
  projectId: string,
  paths: readonly string[]
): Promise<Array<{ decision: DecisionView; paths: string[] }>> {
  if (paths.length === 0) return [];
  const scoped = await decisionsWhere(
    db,
    and(
      eq(projectDecisions.projectId, projectId),
      eq(projectDecisions.status, 'confirmed'),
      eq(projectDecisions.scope, 'paths')
    )
  );
  return scoped
    .map((decision) => ({ decision, paths: paths.filter((path) => scopeCovers(decision.paths, path)) }))
    .filter((entry) => entry.paths.length > 0);
}

/** An open work that changed files a decision covers. */
export interface AffectedWork {
  workId: string;
  branch: string;
  owner: { userId: string; username: string };
  agent: { connectionId: string; client: AgentClient; name: string | null };
  /** Covered files, most recently changed first, at most three. */
  paths: string[];
  /** How many of the work's changed files the decision covers. */
  covered: number;
  lastChangedAt: Date;
}

const AFFECTED_PATHS_SHOWN = 3;

/**
 * The open works whose changed files a path-scoped decision covers, most
 * recently changed first; who a draft would reach once confirmed. Null for
 * a team-wide decision, which reaches every agent.
 */
export function affectedWorks(decision: Pick<DecisionView, 'scope' | 'paths'>, works: readonly WorkChangeSet[]): AffectedWork[] | null {
  if (decision.scope === 'team') return null;
  const affected: AffectedWork[] = [];
  for (const work of works) {
    const covered = work.paths.filter((entry) => scopeCovers(decision.paths, entry.path));
    if (covered.length === 0) continue;
    affected.push({
      workId: work.workId,
      branch: work.branch,
      owner: work.owner,
      agent: work.agent,
      paths: covered.slice(0, AFFECTED_PATHS_SHOWN).map((entry) => entry.path),
      covered: covered.length,
      lastChangedAt: covered[0]!.lastAt,
    });
  }
  return affected.sort((a, b) => b.lastChangedAt.getTime() - a.lastChangedAt.getTime() || a.workId.localeCompare(b.workId));
}

/** How many confirmed path-scoped decisions and drafts there are, for the overview. */
export async function decisionCounts(projectId: string): Promise<{ confirmedForPaths: number; drafts: number }> {
  const rows = await db
    .select({ status: projectDecisions.status, scope: projectDecisions.scope, n: count() })
    .from(projectDecisions)
    .where(eq(projectDecisions.projectId, projectId))
    .groupBy(projectDecisions.status, projectDecisions.scope);
  const total = (match: (row: (typeof rows)[number]) => boolean) =>
    rows.filter(match).reduce((sum, row) => sum + Number(row.n), 0);
  return {
    confirmedForPaths: total((row) => row.status === 'confirmed' && row.scope === 'paths'),
    drafts: total((row) => row.status === 'draft'),
  };
}

function refuseReplacing(target: ProjectDecision): never {
  const reasons: Record<Exclude<DecisionStatus, 'confirmed'>, string> = {
    draft: `Decision #${target.number} is still a draft; only a confirmed decision can be replaced`,
    superseded: `Decision #${target.number} was already replaced by #${target.replacedBy}; replace #${target.replacedBy} instead`,
    withdrawn: `Decision #${target.number} was withdrawn; propose a new decision without replaces`,
  };
  throw new StateConflict('cannot_replace', reasons[target.status as Exclude<DecisionStatus, 'confirmed'>], {
    status: target.status,
    replacedBy: target.replacedBy,
  });
}

async function draftDecision(
  { tx, project, record }: ProjectChange,
  proposal: DecisionProposal,
  by: { userId: string; connectionId: string | null; workId: string | null }
): Promise<string> {
  if (proposal.replaces !== null) {
    const [target] = await tx
      .select()
      .from(projectDecisions)
      .where(and(eq(projectDecisions.projectId, project.id), eq(projectDecisions.number, proposal.replaces)));
    if (!target) throw decisionNotFound(`Decision #${proposal.replaces} not found`);
    if (target.status !== 'confirmed') refuseReplacing(target);
  }
  const [next] = await tx
    .select({ number: sql<number>`coalesce(max(${projectDecisions.number}), 0) + 1` })
    .from(projectDecisions)
    .where(eq(projectDecisions.projectId, project.id));
  const [decision] = await tx
    .insert(projectDecisions)
    .values({
      projectId: project.id,
      number: Number(next!.number),
      text: proposal.text,
      reason: proposal.reason,
      scope: proposal.scope,
      paths: proposal.paths,
      replaces: proposal.replaces,
      proposedBy: by.userId,
      proposedByConnection: by.connectionId,
      proposedInWork: by.workId,
      commit: proposal.commit,
    })
    .returning();
  await record('decision.proposed', {
    decisionId: decision!.id,
    number: decision!.number,
    text: decision!.text,
    scope: decision!.scope,
    paths: decision!.paths,
    replaces: decision!.replaces,
  });
  return decision!.id;
}

export function proposeDecisionAsMember(
  projectId: string,
  userId: string,
  proposal: DecisionProposal,
  requestId?: string
): Promise<DecisionView> {
  return changeProject(
    projectId,
    { userId },
    async (change) => {
      await lockRoleFor(change.tx, projectId, userId, 'propose');
      const id = await draftDecision(change, proposal, { userId, connectionId: null, workId: null });
      return decisionView(id, change.tx);
    },
    requestId ? { id: requestId, operation: 'decision.propose', input: proposal } : undefined
  );
}

/** An agent proposes for its owner; naming its branch ties the proposal to its work there. */
export function proposeDecisionAsAgent(
  ctx: AgentContext,
  input: DecisionProposal & { branch: string | null },
  requestId?: string
): Promise<DecisionView> {
  const { branch, ...proposal } = input;
  return changeProject(
    ctx.project.id,
    actorOfAgent(ctx),
    async (change) => {
      await assertConnectionActive(change.tx, ctx.connection.id);
      const work = branch ? await openWorkOn(change.tx, ctx.connection.id, branch) : null;
      const id = await draftDecision(change, proposal, {
        userId: ctx.owner.userId,
        connectionId: ctx.connection.id,
        workId: work?.id ?? null,
      });
      return decisionView(id, change.tx);
    },
    requestId ? { id: requestId, operation: 'decision.propose', input } : undefined
  );
}

async function lockDecision(tx: Tx, projectId: string, decisionId: string): Promise<ProjectDecision> {
  const [decision] = await tx
    .select()
    .from(projectDecisions)
    .where(and(eq(projectDecisions.id, decisionId), eq(projectDecisions.projectId, projectId)))
    .for('update');
  if (!decision) throw decisionNotFound();
  return decision;
}

/**
 * Confirms a draft. If it replaces a decision that is still confirmed, that
 * one is superseded in the same change; if a competing replacement got there
 * first, the confirmer is sent to review it. Confirming twice changes nothing.
 */
export function confirmDecision(projectId: string, actorId: string, decisionId: string): Promise<DecisionView> {
  return changeProject(projectId, { userId: actorId }, async ({ tx, record }) => {
    await lockRoleFor(tx, projectId, actorId, 'decide');
    const decision = await lockDecision(tx, projectId, decisionId);
    if (decision.status === 'confirmed') return decisionView(decision.id, tx);
    if (decision.status !== 'draft') {
      throw new HttpError(
        409,
        'decision_not_draft',
        `Decision #${decision.number} is ${decision.status}; only a draft can be confirmed`
      );
    }
    let supersedes: number | null = null;
    if (decision.replaces !== null) {
      const [target] = await tx
        .select()
        .from(projectDecisions)
        .where(and(eq(projectDecisions.projectId, projectId), eq(projectDecisions.number, decision.replaces)))
        .for('update');
      if (target?.status === 'superseded') {
        throw new StateConflict(
          'decision_replaced',
          `Decision #${target.number}, which #${decision.number} replaces, was replaced by #${target.replacedBy} after #${decision.number} was proposed; review #${target.replacedBy} first`,
          { replacedBy: target.replacedBy }
        );
      }
      if (target?.status === 'confirmed') {
        await tx
          .update(projectDecisions)
          .set({ status: 'superseded', replacedBy: decision.number, updatedAt: sql`now()` })
          .where(eq(projectDecisions.id, target.id));
        supersedes = target.number;
      }
    }
    await tx
      .update(projectDecisions)
      .set({ status: 'confirmed', decidedBy: actorId, decidedAt: sql`now()`, updatedAt: sql`now()` })
      .where(eq(projectDecisions.id, decision.id));
    await record('decision.confirmed', {
      decisionId: decision.id,
      number: decision.number,
      text: decision.text,
      scope: decision.scope,
      paths: decision.paths,
      supersedes,
    });
    return decisionView(decision.id, tx);
  });
}

/** Withdraws a draft or a confirmed decision, with a reason; withdrawing twice changes nothing. */
export function withdrawDecision(
  projectId: string,
  actorId: string,
  decisionId: string,
  reason: string
): Promise<DecisionView> {
  return changeProject(projectId, { userId: actorId }, async ({ tx, record }) => {
    await lockRoleFor(tx, projectId, actorId, 'decide');
    const decision = await lockDecision(tx, projectId, decisionId);
    if (decision.status === 'withdrawn') return decisionView(decision.id, tx);
    if (decision.status === 'superseded') {
      throw new HttpError(
        409,
        'decision_superseded',
        `Decision #${decision.number} was already replaced by #${decision.replacedBy}`
      );
    }
    await tx
      .update(projectDecisions)
      .set({
        status: 'withdrawn',
        decidedBy: actorId,
        decidedAt: sql`now()`,
        withdrawReason: reason,
        updatedAt: sql`now()`,
      })
      .where(eq(projectDecisions.id, decision.id));
    await record('decision.withdrawn', {
      decisionId: decision.id,
      number: decision.number,
      from: decision.status,
      reason,
    });
    return decisionView(decision.id, tx);
  });
}
