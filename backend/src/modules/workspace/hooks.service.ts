import { inLoxoFolder } from '@swarmdev/shared';
import { and, eq, inArray } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../../db/client';
import { badRequest } from '../../http/errors';
import {
  actorOfAgent,
  assertConnectionActive,
  clearPausedOnComputer,
  connectionPaused,
  touchActivity,
  type AgentContext,
} from './connections.service';
import { decisionCounts, decisionsCovering, teamDecisions } from './decisions.service';
import { settleDeliveries } from './deliveries.service';
import { briefingFiles, usesOfWork, type WorkUse } from './files.service';
import { goalSummary } from './goals.service';
import {
  agentLabel,
  briefingText,
  changesText,
  decisionsText,
  fileUpdateLine,
  scopeText,
  stopReason,
  withPlainCommand,
  type CoveringDecision,
  type WorkLine,
} from './hook-text';
import { changeProject, eventsAfter, lastSeqOf, type EventView, type ProjectChange } from './ledger';
import { parseRepoPath, scopeCovers } from './path-scope';
import {
  agentConnections,
  projectDecisions,
  projectWorks,
  sessionDeliveries,
  type AgentClient,
  type DecisionScope,
  type DeliveredFile,
  type DeliveryEvent,
  type DeliveryPart,
} from './schema';
import {
  endSessionIn,
  noteSessionEventIn,
  SESSION_START_SOURCES,
  sessionEndedIn,
  startSessionIn,
  type SessionEventKind,
  type SessionStartSource,
  type SessionView,
} from './sessions.service';
import { WORK_STATUSES } from './work-status';
import {
  listWorks,
  noteWorkCommit,
  noteWorkPaths,
  noteWorkSeen,
  openWorkOn,
  parseBranch,
  workPathsOf,
  workView,
  worksEndedSince,
  type WorkView,
} from './works.service';

/**
 * The hook endpoint: what an agent's local hooks report, and what goes back
 * into the agent's context. The client keeps, per session context, how far it
 * has been told (`cursor`) and which decisions it was given (`given`), and
 * moves them only after showing a reply. What to offer is decided from that
 * report alone, so a reply lost to a timeout is simply offered again; the
 * server's own records of its offers only say which ones the next call
 * confirmed.
 */

export const HOOK_EVENTS = ['session_start', 'prompt', 'tool', 'permission', 'stop', 'session_end'] as const;
export type HookEvent = (typeof HOOK_EVENTS)[number];

const EVENT_KIND: Readonly<Record<Exclude<HookEvent, 'session_start' | 'session_end'>, SessionEventKind>> = {
  prompt: 'prompt',
  tool: 'tool',
  permission: 'permission',
  stop: 'stop',
};

const MAX_PATHS = 200;
const MAX_GIVEN = 1000;
/** Events read per evaluation of changes; the cursor moves past only those read. */
const CHANGES_PAGE = 300;

const hookSchema = z.object({
  event: z.enum(HOOK_EVENTS),
  session: z.object({
    id: z.string(),
    agentId: z.string().nullable().optional(),
    agentType: z.string().nullable().optional(),
  }),
  branch: z.string(),
  source: z.enum(SESSION_START_SOURCES).optional(),
  commit: z.string().nullable().optional(),
  reason: z.string().nullable().optional(),
  paths: z
    .array(z.object({ path: z.string(), action: z.enum(['read', 'edit']) }))
    .max(MAX_PATHS)
    .optional(),
  edited: z.array(z.string()).max(MAX_PATHS).optional(),
  cursor: z.number().int().min(0).nullable().optional(),
  given: z.array(z.number().int().min(1)).max(MAX_GIVEN).optional(),
  wants: z.object({ briefing: z.boolean().optional(), changes: z.boolean().optional() }).optional(),
  stopHookActive: z.boolean().optional(),
});

export interface HookInput {
  event: HookEvent;
  session: { clientSessionId: string; agentId: string | null; agentType: string | null };
  branch: string;
  source: SessionStartSource;
  commit: string | null;
  reason: string | null;
  reads: string[];
  edits: string[];
  /** Files changed in this session context, for the end-of-turn check. */
  edited: string[];
  cursor: number | null;
  given: ReadonlySet<number>;
  wantsBriefing: boolean;
  wantsChanges: boolean;
  stopHookActive: boolean;
}

export interface HookReply {
  /** Text for the agent's context, or null when there is nothing to add. */
  context: string | null;
  /** Where the client's cursor moves once the reply is handled; null leaves it where it is. */
  through: number | null;
  /** Decisions this reply gives the agent for the first time in this context. */
  given: number[];
  briefing: boolean;
  /** Whether the context carries a change reminder; the client paces reminders by it. */
  reminder: boolean;
  /** Set at the end of a turn when the agent should not stop yet. */
  block: string | null;
}

/**
 * Repository paths the client reported; malformed ones are dropped rather than
 * failing the hook, and so are Loxo's own drafts and fetched versions under .loxo/.
 */
function repoPaths(values: readonly string[]): string[] {
  const kept: string[] = [];
  for (const value of values) {
    try {
      const path = parseRepoPath(value);
      if (!inLoxoFolder(path) && !kept.includes(path)) kept.push(path);
    } catch {
      // Not a repository path; nothing to deliver or record for it.
    }
  }
  return kept;
}

export function parseHookInput(body: unknown): HookInput {
  const parsed = hookSchema.safeParse(body);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw badRequest('invalid_input', issue ? `${issue.path.join('.') || 'body'}: ${issue.message}` : 'Invalid hook event');
  }
  const input = parsed.data;
  const paths = input.paths ?? [];
  return {
    event: input.event,
    session: {
      clientSessionId: input.session.id,
      agentId: input.session.agentId || null,
      agentType: input.session.agentType || null,
    },
    branch: parseBranch(input.branch),
    source: input.source ?? 'startup',
    commit: input.commit ?? null,
    reason: input.reason ?? null,
    reads: repoPaths(paths.filter((entry) => entry.action === 'read').map((entry) => entry.path)),
    edits: repoPaths(paths.filter((entry) => entry.action === 'edit').map((entry) => entry.path)),
    edited: repoPaths(input.edited ?? []),
    cursor: input.cursor ?? null,
    given: new Set(input.given ?? []),
    wantsBriefing: input.wants?.briefing ?? false,
    wantsChanges: input.wants?.changes ?? false,
    stopHookActive: input.stopHookActive ?? false,
  };
}

interface Recorded {
  session: SessionView | null;
}

async function recordEvent(change: ProjectChange, ctx: AgentContext, input: HookInput): Promise<Recorded> {
  await assertConnectionActive(change.tx, ctx.connection.id);
  const key = { clientSessionId: input.session.clientSessionId, agentId: input.session.agentId };
  if (input.event === 'session_end') {
    return { session: await endSessionIn(change, ctx, { ...key, reason: input.reason }) };
  }
  const start = { ...key, agentType: input.session.agentType, branch: input.branch };
  let session: SessionView | null;
  if (input.event === 'session_start') {
    session = await startSessionIn(change, ctx, { ...start, source: input.source });
  } else {
    const event = { ...key, kind: EVENT_KIND[input.event], branch: input.branch };
    session = await noteSessionEventIn(change, ctx, event);
    if (!session) {
      // A late event after the session ended is dropped. Otherwise its start
      // report was lost, which the client shows by having no briefing yet.
      if (!input.wantsBriefing && (await sessionEndedIn(change, ctx, key))) return { session: null };
      await startSessionIn(change, ctx, { ...start, source: 'startup' });
      session = await noteSessionEventIn(change, ctx, event);
    }
  }
  const workId = session!.workId!;
  if (input.cursor !== null) await noteWorkSeen(change, workId, input.cursor);
  if (input.edits.length > 0) await noteWorkPaths(change, workId, input.edits);
  if (input.commit) await noteWorkCommit(change, workId, input.commit);
  return { session };
}

/** One evaluation of the log for what concerns this agent. */
interface Changes {
  from: number;
  through: number;
  lines: string[];
  /** Decisions the lines give the agent. */
  given: number[];
  /** Newer versions of shared files the work uses that the lines name. */
  files: DeliveredFile[];
  /** More events followed than were read. */
  more: boolean;
}

interface WorkAgent {
  connectionId: string;
  client: AgentClient;
  name: string | null;
}

function text(data: Record<string, unknown>, field: string): string | null {
  const value = data[field];
  return typeof value === 'string' ? value : null;
}

function number(data: Record<string, unknown>, field: string): number | null {
  const value = data[field];
  return typeof value === 'number' ? value : null;
}

function ownerName(data: Record<string, unknown>): string {
  const owner = data.owner as { username?: unknown } | undefined;
  return typeof owner?.username === 'string' ? owner.username : 'a former member';
}

const END_REASON_TEXT: Readonly<Record<string, string>> = {
  connection_revoked: ' (its connection was revoked)',
  member_removed: ' (its owner was removed from the project)',
  member_left: ' (its owner left the project)',
};

/**
 * Events after `after` that concern the agent of `ctx`: the shared goal,
 * decisions for the whole team, decisions covering files its work changed or
 * replacing and withdrawing ones it was given, teammates' works starting and
 * ending, and newer versions of shared files its work uses. Its own events,
 * drafts and summary edits are left out.
 */
async function changesFor(
  ctx: AgentContext,
  work: Pick<WorkView, 'id'> | null,
  after: number,
  given: ReadonlySet<number>
): Promise<Changes> {
  const page = await eventsAfter(ctx.project.id, after, CHANGES_PAGE);
  const touched = work ? await workPathsOf(work.id) : [];
  const published = page.events.filter((event) => event.type === 'file.published');
  const uses: Map<string, WorkUse> = work && published.length > 0 ? await usesOfWork(work.id) : new Map();
  // Of several versions published in one stretch, only the newest is worth a line.
  const newestInPage = new Map<string, number>();
  for (const event of published) {
    const id = text(event.data, 'resourceId');
    if (id) newestInPage.set(id, Math.max(newestInPage.get(id) ?? 0, number(event.data, 'number') ?? 0));
  }
  const covers = (paths: unknown) => Array.isArray(paths) && touched.some((path) => scopeCovers(paths as string[], path));

  const workIds = page.events
    .filter((event) => event.type === 'work.started' || event.type === 'work.ended')
    .map((event) => text(event.data, 'workId'))
    .filter((id): id is string => id !== null);
  const agents = new Map<string, WorkAgent>();
  if (workIds.length > 0) {
    const rows = await db
      .select({ id: projectWorks.id, connectionId: projectWorks.connectionId, client: agentConnections.client, name: agentConnections.name })
      .from(projectWorks)
      .innerJoin(agentConnections, eq(agentConnections.id, projectWorks.connectionId))
      .where(inArray(projectWorks.id, workIds));
    for (const row of rows) agents.set(row.id, row);
  }
  const withdrawn = page.events
    .filter((event) => event.type === 'decision.withdrawn')
    .map((event) => number(event.data, 'number'))
    .filter((n): n is number => n !== null);
  const scopes = new Map<number, { scope: DecisionScope; paths: string[] }>();
  if (withdrawn.length > 0) {
    const rows = await db
      .select({ number: projectDecisions.number, scope: projectDecisions.scope, paths: projectDecisions.paths })
      .from(projectDecisions)
      .where(and(eq(projectDecisions.projectId, ctx.project.id), inArray(projectDecisions.number, withdrawn)));
    for (const row of rows) scopes.set(row.number, row);
  }

  const lines: string[] = [];
  const newlyGiven: number[] = [];
  const files: DeliveredFile[] = [];
  const known = new Set(given);
  const by = (event: EventView) => event.actor?.username ?? 'a former member';
  for (const event of page.events) {
    const { data } = event;
    switch (event.type) {
      case 'goal.confirmed':
        lines.push(`The shared goal is now #${number(data, 'number')}, confirmed by ${by(event)}: ${text(data, 'text')}`);
        break;
      case 'goal.withdrawn':
        if (data.from === 'active') {
          lines.push(`Shared goal #${number(data, 'number')} was withdrawn by ${by(event)}; there is no shared goal now.`);
        }
        break;
      case 'decision.confirmed': {
        const n = number(data, 'number')!;
        const supersedes = number(data, 'supersedes');
        const replacesGiven = supersedes !== null && known.has(supersedes);
        const relevant = data.scope === 'team' || replacesGiven || covers(data.paths);
        if (!relevant || (known.has(n) && !replacesGiven)) break;
        const scope = scopeText({ scope: data.scope as DecisionScope, paths: (data.paths as string[]) ?? [] });
        // Member text goes last, so nothing it says can read as part of Loxo's wording.
        const replaced =
          supersedes === null
            ? ''
            : replacesGiven
              ? ` replaces #${supersedes}, which you were given earlier and which no longer applies. It was`
              : ` replaces #${supersedes}. It was`;
        lines.push(`Decision #${n} ${scope}${replaced}${replaced ? ' ' : ', '}confirmed by ${by(event)}: ${text(data, 'text')}`);
        known.add(n);
        newlyGiven.push(n);
        break;
      }
      case 'decision.withdrawn': {
        const n = number(data, 'number')!;
        const scope = scopes.get(n);
        const wasRule =
          data.from === 'confirmed' && scope !== undefined && (scope.scope === 'team' || covers(scope.paths));
        if (!known.has(n) && !wasRule) break;
        lines.push(`Decision #${n} was withdrawn by ${by(event)} and no longer applies. Reason: ${text(data, 'reason')}`);
        break;
      }
      case 'file.published': {
        const resourceId = text(data, 'resourceId') ?? '';
        const n = number(data, 'number') ?? 0;
        const use = uses.get(resourceId);
        if (!use || use.newest >= n || newestInPage.get(resourceId) !== n) break;
        if (text(data, 'connectionId') === ctx.connection.id) break;
        const name = text(data, 'name') ?? 'shared files';
        lines.push(
          fileUpdateLine({
            name,
            number: n,
            by: agentLabel(ownerName(data), data.client as AgentClient, text(data, 'agentName')),
            yours: use.reliesOn,
            purposes: use.used.filter((entry) => entry.version === use.reliesOn).map((entry) => entry.purpose),
            note: text(data, 'note'),
          })
        );
        files.push({ resourceId, version: n });
        break;
      }
      case 'work.started':
      case 'work.ended': {
        const agent = agents.get(text(data, 'workId') ?? '');
        if (!agent || agent.connectionId === ctx.connection.id) break;
        const label = agentLabel(ownerName(data), agent.client, agent.name);
        const branch = text(data, 'branch');
        if (event.type === 'work.started') {
          lines.push(`${label} started work on branch ${branch}.`);
        } else {
          const result = text(data, 'result');
          const why = END_REASON_TEXT[text(data, 'reason') ?? ''] ?? '';
          lines.push(`${label} ended its work on branch ${branch}${why}${result ? `: ${result}` : '.'}`);
        }
        break;
      }
      default:
        break;
    }
  }
  const lastRead = page.events.at(-1)?.seq ?? after;
  return {
    from: after,
    through: page.hasMore ? lastRead : Math.max(page.lastSeq, after),
    lines,
    given: newlyGiven,
    files,
    more: page.hasMore,
  };
}

const STATUS_ORDER = new Map(WORK_STATUSES.map((status, index) => [status, index]));

/** A teammate's ended work stays in briefings this long, with what came of it. */
const ENDED_WORK_BRIEFED_MS = 24 * 60 * 60_000;

function workLineOf(view: WorkView): WorkLine {
  return {
    agent: agentLabel(view.owner.username, view.agent.client, view.agent.name),
    branch: view.branch,
    status: view.status,
    summary: view.summary,
    waitingFor: view.waitingFor,
    result: view.result,
    plan: { steps: view.plan.length, done: view.plan.filter((step) => step.status === 'done').length },
  };
}

interface Briefing {
  text: string;
  through: number;
  given: number[];
  /** Newer versions of shared files the work uses that the briefing names. */
  files: DeliveredFile[];
}

async function briefing(ctx: AgentContext, work: WorkView): Promise<Briefing> {
  // The log is read before the state, so a change in between is repeated later rather than missed.
  const changes = await changesFor(ctx, work, work.seenSeq, new Set());
  const record = changes.more ? await lastSeqOf(ctx.project.id) : changes.through;
  const [{ active, drafts }, open, ended, team, counts, files] = await Promise.all([
    goalSummary(ctx.project.id),
    listWorks(ctx.project.id, 'open'),
    worksEndedSince(ctx.project.id, new Date(Date.now() - ENDED_WORK_BRIEFED_MS)),
    teamDecisions(ctx.project.id),
    decisionCounts(ctx.project.id),
    briefingFiles(ctx.project.id, work.id),
  ]);
  // An ended work shows only until its agent opens a new one on the branch, and only the latest per branch.
  const branchKey = (view: WorkView) => `${view.agent.connectionId} ${view.branch}`;
  const shown = new Set(open.map(branchKey));
  const latestEnded: WorkView[] = [];
  for (const view of ended) {
    if (shown.has(branchKey(view))) continue;
    shown.add(branchKey(view));
    latestEnded.push(view);
  }
  const peers = [...open, ...latestEnded]
    .filter((view) => view.agent.connectionId !== ctx.connection.id)
    .sort((a, b) => STATUS_ORDER.get(a.status)! - STATUS_ORDER.get(b.status)!);
  // After its work ended, the next activity on the branch starts a new one.
  const own = work.endedAt ? null : (open.find((view) => view.id === work.id) ?? work);
  const lastEnded = own?.summary
    ? null
    : ended.find((view) => view.agent.connectionId === ctx.connection.id && view.branch === work.branch);
  const text = briefingText({
    record,
    agent: { owner: ctx.owner.username, client: ctx.connection.client, name: ctx.connection.name, role: ctx.owner.role },
    repository: ctx.project.repository,
    branch: work.branch,
    goal: active ? { number: active.number, text: active.text, confirmedBy: active.decidedBy?.username ?? null } : null,
    goalDrafts: drafts,
    peers: peers.map(workLineOf),
    own: own ? { version: own.version, summary: own.summary, plan: workLineOf(own).plan } : null,
    lastEnded: lastEnded ? (lastEnded.result ?? lastEnded.summary) : null,
    teamDecisions: team.map((decision) => ({ ...decision, paths: [] })),
    pathDecisionCount: counts.confirmedForPaths,
    decisionDrafts: counts.drafts,
    files,
    changes:
      changes.lines.length > 0 || changes.more
        ? { from: changes.from, through: changes.through, lines: changes.lines, more: changes.more }
        : null,
  });
  const newer = files
    .filter((file) => file.yours !== null && file.yours < file.latestVersion)
    .map((file) => ({ resourceId: file.resourceId, version: file.latestVersion }));
  // Decisions named in the changes are not marked given: the briefing lists them without their scope's files.
  return { text, through: record, given: team.map((decision) => decision.number), files: [...newer, ...changes.files] };
}

async function coveringDecisions(projectId: string, paths: string[], given: ReadonlySet<number>): Promise<CoveringDecision[]> {
  const covering = await decisionsCovering(projectId, paths);
  return covering
    .filter((entry) => !given.has(entry.decision.number))
    .map(({ decision, paths: covers }) => ({ ...decision, covers }));
}

interface Offer {
  event: DeliveryEvent;
  parts: DeliveryPart[];
  files: DeliveredFile[];
}

async function recordDelivery(ctx: AgentContext, sessionId: string, offer: Offer, reply: HookReply): Promise<void> {
  await db.insert(sessionDeliveries).values({
    projectId: ctx.project.id,
    sessionId,
    event: offer.event,
    parts: offer.parts,
    decisions: reply.given,
    throughSeq: reply.through,
    files: offer.files,
    chars: (reply.context?.length ?? 0) + (reply.block?.length ?? 0),
  });
}

async function compose(ctx: AgentContext, input: HookInput & { event: DeliveryEvent }, session: SessionView): Promise<HookReply> {
  const reply: HookReply = { context: null, through: null, given: [], briefing: false, reminder: false, block: null };
  const subagent = session.agentId !== null;
  const work = await workView(session.workId!);
  const given = new Set(input.given);
  const give = (numbers: number[]) => numbers.forEach((n) => given.add(n));
  const texts: string[] = [];
  const parts: DeliveryPart[] = [];
  const files: DeliveredFile[] = [];

  if (!subagent && (input.event === 'session_start' || input.wantsBriefing)) {
    const brief = await briefing(ctx, work);
    texts.push(brief.text);
    give(brief.given);
    files.push(...brief.files);
    reply.through = brief.through;
    reply.briefing = true;
    parts.push('briefing');
  }
  if (input.event === 'tool') {
    const covering = await coveringDecisions(ctx.project.id, [...input.reads, ...input.edits], given);
    if (covering.length > 0) {
      texts.push(decisionsText(covering));
      give(covering.map((decision) => decision.number));
      parts.push('decisions');
    }
  }
  if (!subagent && !reply.briefing && input.cursor !== null && input.wantsChanges) {
    const changes = await changesFor(ctx, work, input.cursor, given);
    reply.through = changes.through;
    if (changes.lines.length > 0) {
      texts.push(changesText(changes));
      give(changes.given);
      files.push(...changes.files);
      reply.reminder = true;
      parts.push('changes');
    }
  }
  if (!subagent && input.event === 'stop' && !input.stopHookActive) {
    const decisions = await coveringDecisions(ctx.project.id, input.edited, given);
    const summaryMissing =
      !work.summary && !work.endedAt && input.edited.length > 0 ? { branch: work.branch, version: work.version } : null;
    // The cursor stays put: the next prompt still delivers these changes in full.
    const pending = input.cursor === null ? null : await changesFor(ctx, work, input.cursor, given);
    reply.block = stopReason({ decisions, summaryMissing, fileUpdates: (pending?.files.length ?? 0) > 0 });
    if (reply.block) parts.push('stop');
    // The block names them and says where to read them, so later turns do not block on them again.
    give(decisions.map((decision) => decision.number));
  }

  reply.context = texts.length > 0 ? texts.join('\n\n') : null;
  reply.given = [...given].filter((n) => !input.given.has(n));
  if (parts.length > 0) await recordDelivery(ctx, session.id, { event: input.event, parts, files }, reply);
  return reply;
}

const NOTHING: HookReply = { context: null, through: null, given: [], briefing: false, reminder: false, block: null };

/** Records one hook event and answers with what to put into the agent's context. */
export async function handleHook(ctx: AgentContext, body: unknown): Promise<HookReply> {
  const input = parseHookInput(body);
  if (ctx.connection.status === 'paused') throw connectionPaused();
  const { session } = await changeProject(ctx.project.id, actorOfAgent(ctx), (change) => recordEvent(change, ctx, input));
  await touchActivity(ctx.connection.id);
  // Hooks run only while the computer's own switch is on.
  if (ctx.connection.pausedOnComputer) await clearPausedOnComputer(ctx.connection.id);
  const { event } = input;
  if (!session || session.endedAt || event === 'permission' || event === 'session_end') return NOTHING;
  // Before this call's own offer is recorded, so that offer waits for the next call.
  await settleDeliveries(session.id, event === 'session_start' ? null : { cursor: input.cursor, given: input.given });
  return compose(ctx, { ...input, event }, session);
}

/**
 * Changes after `after` for an agent without hooks, through MCP. `branch`
 * names its work, whose changed files make path decisions relevant.
 */
export async function updatesFor(
  ctx: AgentContext,
  after: number,
  branch: string | null
): Promise<{ through: number; lines: string[]; more: boolean }> {
  const work = branch ? await openWorkOn(db, ctx.connection.id, branch) : null;
  const changes = await changesFor(ctx, work, after, new Set());
  return { through: changes.through, lines: changes.lines.map(withPlainCommand), more: changes.more };
}
