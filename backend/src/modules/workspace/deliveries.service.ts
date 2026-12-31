import { and, asc, count, eq, inArray, isNull, sql } from 'drizzle-orm';
import { db } from '../../db/client';
import type { DecisionView } from './decisions.service';
import type { ResourceView, WorkUse } from './files.service';
import { scopeCovers } from './path-scope';
import {
  agentSessions,
  projectEvents,
  projectWorks,
  sessionDeliveries,
  type AgentClient,
  type DeliveredFile,
  type DeliveryEvent,
} from './schema';
import type { WorkStatus } from './work-status';
import { listWorks, openWorkChanges, type WorkView } from './works.service';

/**
 * Whether what the hooks hand out actually reached each agent. Every hook
 * call reports how far the client's session context has been told and which
 * decisions it holds; the client moves both only after showing a reply. The
 * session's next call therefore settles each offer: confirmed when the report
 * covers it, otherwise lost and offered again later. Being delivered says
 * nothing about whether the agent follows it.
 */

/** What a hook call reports about its session context. */
export interface ContextReport {
  cursor: number | null;
  given: ReadonlySet<number>;
}

/**
 * Settles the session's earlier offers with the report of its next hook call.
 * A session start brings a fresh context, which confirms nothing; offers it
 * finds unsettled stay unconfirmed.
 */
export async function settleDeliveries(sessionId: string, report: ContextReport | null): Promise<void> {
  const confirmed = report
    ? sql`(${sessionDeliveries.throughSeq} is null or ${sessionDeliveries.throughSeq} <= ${report.cursor ?? -1})
        and ${sessionDeliveries.decisions} <@ ${JSON.stringify([...report.given])}::jsonb`
    : sql`false`;
  await db
    .update(sessionDeliveries)
    .set({ settled: true, ackedAt: sql`case when ${confirmed} then now() end` })
    .where(and(eq(sessionDeliveries.sessionId, sessionId), eq(sessionDeliveries.settled, false)));
}

export type DeliveryState = 'delivered' | 'pending' | 'unreachable' | 'later';

/** Why an item has not reached a work yet, which also says when it will. */
export type PendingReason =
  /** In the latest reply to its session; the session's next hook call confirms it. */
  | 'handed_over'
  | 'paused'
  /** No session is open; the briefing of the next one carries it. */
  | 'next_session'
  /** A path decision: added when the agent next reads or edits a file it covers. */
  | 'on_touch'
  | 'working'
  | 'turn_done'
  | 'waiting'
  | 'silent';

export interface Delivery {
  state: DeliveryState;
  /** Delivered: when it was put into the session. Handed over: when it was handed over. */
  at: Date | null;
  /** Delivered: the hook event it went out with; null for offers recorded before this was kept. */
  moment: DeliveryEvent | null;
  reason: PendingReason | null;
}

/** An offer to one of a work's sessions that carried the item. */
export interface ItemOffer {
  event: DeliveryEvent | null;
  createdAt: Date;
  settled: boolean;
  ackedAt: Date | null;
}

export interface DeliveryInput {
  /** Oldest first. */
  offers: readonly ItemOffer[];
  /** Whether any client session ever reported for the work; without one, hooks cannot reach it. */
  hasSessions: boolean;
  openSessions: number;
  paused: boolean;
  status: WorkStatus;
  /** Whether the work should have it now, offers aside. */
  needed: boolean;
  /** Whether the work's cursor already went past the change, so no reminder of it is coming in this context. */
  passed: boolean;
  /** When it comes once no session is open. */
  whenClosed: PendingReason;
  /** When it comes once the change was passed; null when the status decides. */
  whenPassed: PendingReason | null;
}

const STATUS_REASON: Readonly<Record<WorkStatus, PendingReason>> = {
  working: 'working',
  turn_done: 'turn_done',
  waiting: 'waiting',
  silent: 'silent',
  ended: 'next_session',
};

/** Where one item stands for one work. */
export function deliveryOf(input: DeliveryInput): Delivery {
  const acked = input.offers.find((offer) => offer.ackedAt !== null);
  if (acked) return { state: 'delivered', at: acked.createdAt, moment: acked.event, reason: null };
  const none = { at: null, moment: null, reason: null };
  if (!input.hasSessions) return { state: 'unreachable', ...none };
  if (!input.needed && input.offers.length === 0) return { state: 'later', ...none };
  const pending = (reason: PendingReason): Delivery => ({ state: 'pending', at: null, moment: null, reason });
  const handed = [...input.offers].reverse().find((offer) => !offer.settled);
  if (handed) return { ...pending('handed_over'), at: handed.createdAt };
  if (input.paused) return pending('paused');
  if (input.openSessions === 0) return pending(input.whenClosed);
  if (input.passed && input.whenPassed) return pending(input.whenPassed);
  return pending(STATUS_REASON[input.status]);
}

export interface WorkDelivery extends Delivery {
  workId: string;
  branch: string;
  owner: { userId: string; username: string };
  agent: { connectionId: string; client: AgentClient; name: string | null };
  lastActivityAt: Date;
}

export interface DecisionDelivery {
  /** Works that should have it now: those it reached and those it has not yet. */
  needed: number;
  delivered: number;
  /** Not yet delivered first, then delivered, unreachable, and not needed yet. */
  works: WorkDelivery[];
}

/** A reminder of a shared file's newer version, for a work that uses an older one. */
export interface FileReminder extends Delivery {
  version: number;
  lastActivityAt: Date;
}

interface OpenWork {
  view: WorkView;
  hasSessions: boolean;
  openSessions: number;
  /** Files it changed. */
  paths: string[];
  offers: Array<ItemOffer & { decisions: number[]; files: DeliveredFile[] }>;
}

async function openWorksWithOffers(projectId: string): Promise<Map<string, OpenWork>> {
  const views = await listWorks(projectId, 'open');
  const works = new Map<string, OpenWork>();
  if (views.length === 0) return works;
  const ids = views.map((view) => view.id);
  const [flags, sessions, changes, offers] = await Promise.all([
    db.select({ id: projectWorks.id, hasSessions: projectWorks.hasSessions }).from(projectWorks).where(inArray(projectWorks.id, ids)),
    db
      .select({ workId: agentSessions.workId, open: count() })
      .from(agentSessions)
      .where(and(inArray(agentSessions.workId, ids), isNull(agentSessions.endedAt)))
      .groupBy(agentSessions.workId),
    openWorkChanges(projectId),
    db
      .select({
        workId: agentSessions.workId,
        decisions: sessionDeliveries.decisions,
        files: sessionDeliveries.files,
        event: sessionDeliveries.event,
        createdAt: sessionDeliveries.createdAt,
        settled: sessionDeliveries.settled,
        ackedAt: sessionDeliveries.ackedAt,
      })
      .from(sessionDeliveries)
      .innerJoin(agentSessions, eq(agentSessions.id, sessionDeliveries.sessionId))
      .where(
        and(
          inArray(agentSessions.workId, ids),
          sql`(${sessionDeliveries.decisions} <> '[]'::jsonb or ${sessionDeliveries.files} <> '[]'::jsonb)`
        )
      )
      .orderBy(asc(sessionDeliveries.createdAt)),
  ]);
  const hasSessions = new Map(flags.map((row) => [row.id, row.hasSessions]));
  const open = new Map(sessions.map((row) => [row.workId, Number(row.open)]));
  const paths = new Map(changes.map((set) => [set.workId, set.paths.map((entry) => entry.path)]));
  for (const view of views) {
    works.set(view.id, {
      view,
      hasSessions: hasSessions.get(view.id) ?? false,
      openSessions: open.get(view.id) ?? 0,
      paths: paths.get(view.id) ?? [],
      offers: [],
    });
  }
  for (const { workId, ...offer } of offers) {
    if (workId) works.get(workId)?.offers.push(offer);
  }
  return works;
}

/** The sequence number of each event of `type`, keyed by `keyOf` of its data. */
async function eventSeqs(
  projectId: string,
  type: 'decision.confirmed' | 'file.published',
  keyOf: (data: Record<string, unknown>) => string | null
): Promise<Map<string, number>> {
  const rows = await db
    .select({ seq: projectEvents.seq, data: projectEvents.data })
    .from(projectEvents)
    .where(and(eq(projectEvents.projectId, projectId), eq(projectEvents.type, type)));
  const seqs = new Map<string, number>();
  for (const row of rows) {
    const key = keyOf(row.data);
    if (key !== null) seqs.set(key, row.seq);
  }
  return seqs;
}

function workFields(work: OpenWork): Omit<WorkDelivery, keyof Delivery> {
  const { view } = work;
  return {
    workId: view.id,
    branch: view.branch,
    owner: view.owner,
    agent: { connectionId: view.agent.connectionId, client: view.agent.client, name: view.agent.name },
    lastActivityAt: view.lastActivityAt,
  };
}

function signalsOf(work: OpenWork, since: number | undefined): Pick<DeliveryInput, 'hasSessions' | 'openSessions' | 'paused' | 'status' | 'passed'> {
  return {
    hasSessions: work.hasSessions,
    openSessions: work.openSessions,
    paused: work.view.agent.status === 'paused',
    status: work.view.status,
    passed: since !== undefined && since <= work.view.seenSeq,
  };
}

const STATE_ORDER: Readonly<Record<DeliveryState, number>> = { pending: 0, delivered: 1, unreachable: 2, later: 3 };

/** For each confirmed decision, which open works it reached; other decisions are not in the map. */
export async function decisionDeliveries(projectId: string, decisions: readonly DecisionView[]): Promise<Map<string, DecisionDelivery>> {
  const confirmed = decisions.filter((decision) => decision.status === 'confirmed');
  const result = new Map<string, DecisionDelivery>();
  if (confirmed.length === 0) return result;
  const [works, confirmedAt] = await Promise.all([
    openWorksWithOffers(projectId),
    eventSeqs(projectId, 'decision.confirmed', (data) => (typeof data.number === 'number' ? String(data.number) : null)),
  ]);
  for (const decision of confirmed) {
    const team = decision.scope === 'team';
    const since = confirmedAt.get(String(decision.number));
    const rows: WorkDelivery[] = [];
    for (const work of works.values()) {
      const delivery = deliveryOf({
        ...signalsOf(work, since),
        offers: work.offers.filter((offer) => offer.decisions.includes(decision.number)),
        needed: team || work.paths.some((path) => scopeCovers(decision.paths, path)),
        whenClosed: team ? 'next_session' : 'on_touch',
        whenPassed: team ? null : 'on_touch',
      });
      rows.push({ ...workFields(work), ...delivery });
    }
    rows.sort(
      (a, b) =>
        STATE_ORDER[a.state] - STATE_ORDER[b.state] ||
        b.lastActivityAt.getTime() - a.lastActivityAt.getTime() ||
        a.workId.localeCompare(b.workId)
    );
    const delivered = rows.filter((row) => row.state === 'delivered').length;
    result.set(decision.id, {
      needed: delivered + rows.filter((row) => row.state === 'pending').length,
      delivered,
      works: rows,
    });
  }
  return result;
}

/** The key of a reminder in the map `fileReminders` returns. */
export function reminderKey(resourceId: string, workId: string): string {
  return `${resourceId} ${workId}`;
}

/**
 * Reminders of the latest version for open works that took only older ones,
 * keyed by `reminderKey`. A work that opened, used or published the latest
 * version needs none.
 */
export async function fileReminders(
  projectId: string,
  resources: ReadonlyArray<Pick<ResourceView, 'id' | 'latestVersion'> & { uses: readonly WorkUse[] }>
): Promise<Map<string, FileReminder>> {
  const result = new Map<string, FileReminder>();
  const behind = resources.flatMap((resource) =>
    resource.uses
      .filter((use) => use.work.endedAt === null && use.newest < resource.latestVersion)
      .map((use) => ({ resource, use }))
  );
  if (behind.length === 0) return result;
  const [works, publishedAt] = await Promise.all([
    openWorksWithOffers(projectId),
    eventSeqs(projectId, 'file.published', (data) =>
      typeof data.resourceId === 'string' && typeof data.number === 'number' ? `${data.resourceId} ${data.number}` : null
    ),
  ]);
  for (const { resource, use } of behind) {
    const work = works.get(use.work.workId);
    if (!work) continue;
    const version = resource.latestVersion;
    const delivery = deliveryOf({
      ...signalsOf(work, publishedAt.get(`${resource.id} ${version}`)),
      offers: work.offers.filter((offer) => offer.files.some((file) => file.resourceId === resource.id && file.version >= version)),
      needed: true,
      whenClosed: 'next_session',
      whenPassed: 'next_session',
    });
    result.set(reminderKey(resource.id, use.work.workId), { ...delivery, version, lastActivityAt: work.view.lastActivityAt });
  }
  return result;
}
