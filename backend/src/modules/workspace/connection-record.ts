import { and, count, desc, eq, sql } from 'drizzle-orm';
import { db } from '../../db/client';
import { connectionViewOf, type ConnectionView } from './connections.service';
import { projectEvents, projectWorks, workPaths } from './schema';
import { sessionActivityOfConnections, type SessionActivity } from './sessions.service';
import { openWorksOfConnection, type ChangedPaths, type WorkView } from './works.service';

/**
 * What Loxo keeps about one agent connection, gathered for its owner. Every
 * part is also visible to the project's members elsewhere; code, file
 * contents, prompts and replies never reach Loxo.
 */
export interface ConnectionRecord {
  connection: ConnectionView;
  sessions: SessionActivity;
  /** The connection's open works. */
  works: WorkView[];
  /** Files its works changed, across all of them. */
  changedFiles: ChangedPaths;
  /** Its entries in the project log, newest first. */
  events: { total: number; recent: Array<{ seq: number; type: string; at: Date; data: Record<string, unknown> }> };
}

const RECENT_FILES = 5;
const RECENT_EVENTS = 5;
const NO_SESSIONS: SessionActivity = { sessions: 0, open: 0, lastStartedAt: null, lastEventAt: null };

async function changedFilesOf(connectionId: string): Promise<ChangedPaths> {
  // One row per file across the connection's works; the window count runs after grouping, so it counts files.
  const { rows } = await db.execute<{ path: string; total: string }>(sql`
    select path, total from (
      select min(${workPaths.path}) as path, max(${workPaths.lastAt}) as last_at, count(*) over () as total
      from ${workPaths}
      inner join ${projectWorks} on ${projectWorks.id} = ${workPaths.workId}
      where ${projectWorks.connectionId} = ${connectionId}
      group by ${workPaths.pathKey}
    ) files
    order by last_at desc, path
    limit ${RECENT_FILES}`);
  return { total: Number(rows[0]?.total ?? 0), recent: rows.map((row) => row.path) };
}

async function eventsOf(projectId: string, connectionId: string): Promise<ConnectionRecord['events']> {
  const byConnection = and(eq(projectEvents.projectId, projectId), eq(projectEvents.actorConnectionId, connectionId));
  const [[counted], recent] = await Promise.all([
    db.select({ n: count() }).from(projectEvents).where(byConnection),
    db
      .select({ seq: projectEvents.seq, type: projectEvents.type, at: projectEvents.createdAt, data: projectEvents.data })
      .from(projectEvents)
      .where(byConnection)
      .orderBy(desc(projectEvents.seq))
      .limit(RECENT_EVENTS),
  ]);
  return { total: Number(counted?.n ?? 0), recent };
}

export async function connectionRecord(connectionId: string): Promise<ConnectionRecord> {
  const connection = await connectionViewOf(connectionId);
  const [activity, works, changedFiles, events] = await Promise.all([
    sessionActivityOfConnections([connectionId]),
    openWorksOfConnection(connectionId),
    changedFilesOf(connectionId),
    eventsOf(connection.projectId, connectionId),
  ]);
  return { connection, sessions: activity.get(connectionId) ?? NO_SESSIONS, works, changedFiles, events };
}
