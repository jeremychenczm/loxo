import type { WebSocket } from 'ws';
import { HttpError } from '../http/errors';
import {
  authorizeFrame,
  authorizeTask,
  currentMembershipVersion,
} from '../modules/access/access.service';
import { runEventBus, type RunEventFrame } from '../modules/runs/run-events.service';

/**
 * Live task activity over the shared /ws socket:
 *   client → task.subscribe   {taskId}
 *   client → task.unsubscribe {taskId}
 *   server → task.subscribed | task.run_event | task.error
 * Events are pushed after they commit, so a client that reconnects can
 * backfill from the REST history by seq and never sees a gap or a reorder.
 * Every frame passes the access policy, and every event is checked against
 * the subscriber's current right to view the task before it goes out.
 */

/**
 * How long a subscriber's right to view is trusted before it is checked
 * again. Membership changes on this instance take effect at once (see
 * noteMembershipChanged); changes made through another instance take effect
 * within this window.
 */
export const VIEW_RECHECK_MS = 2_000;

interface Subscription {
  userId: string;
  checkedAt: number;
  membershipVersion: number;
}

const subscribers = new Map<string, Map<WebSocket, Subscription>>();
const socketTasks = new WeakMap<WebSocket, Set<string>>();
/** Per-socket delivery chain: checks are async, events must still go out in order. */
const deliveries = new WeakMap<WebSocket, Promise<void>>();

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function send(ws: WebSocket, type: string, payload: Record<string, unknown>): void {
  if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ type, payload }));
}

async function stillViewable(taskId: string, sub: Subscription): Promise<boolean> {
  const version = currentMembershipVersion();
  if (sub.membershipVersion === version && Date.now() - sub.checkedAt < VIEW_RECHECK_MS) return true;
  try {
    await authorizeTask(sub.userId, taskId, 'view');
  } catch (error) {
    if (error instanceof HttpError && (error.status === 403 || error.status === 404)) return false;
    throw error;
  }
  sub.checkedAt = Date.now();
  sub.membershipVersion = version;
  return true;
}

function deliver(ws: WebSocket, taskId: string, sub: Subscription, payload: Record<string, unknown>): void {
  const previous = deliveries.get(ws) ?? Promise.resolve();
  const next = previous
    .then(async () => {
      // Left, or was dropped, while this event waited its turn.
      if (subscribers.get(taskId)?.get(ws) !== sub) return;
      if (await stillViewable(taskId, sub)) {
        send(ws, 'task.run_event', payload);
        return;
      }
      unsubscribe(ws, taskId);
      send(ws, 'task.error', { code: 'not_found', message: 'Task not found', taskId });
    })
    .catch((error) => console.error(`Live event for task ${taskId} not delivered:`, error));
  deliveries.set(ws, next);
}

runEventBus.on('event', (frame: RunEventFrame) => {
  if (!frame.taskId) return;
  const subs = subscribers.get(frame.taskId);
  if (!subs) return;
  const { userId: _scopeOwner, ...payload } = frame;
  for (const [ws, sub] of subs) deliver(ws, frame.taskId, sub, payload);
});

function unsubscribe(ws: WebSocket, taskId: string): void {
  const subs = subscribers.get(taskId);
  subs?.delete(ws);
  if (subs && subs.size === 0) subscribers.delete(taskId);
  socketTasks.get(ws)?.delete(taskId);
}

export function releaseTaskSubscriptions(ws: WebSocket): void {
  for (const taskId of [...(socketTasks.get(ws) ?? [])]) unsubscribe(ws, taskId);
}

/** Any frame from a client other than ping; unknown frames are refused. */
export async function handleClientFrame(
  ws: WebSocket,
  userId: string,
  frame: { type: string; payload?: Record<string, unknown> }
): Promise<void> {
  const errorType = frame.type.startsWith('task.') ? 'task.error' : 'error';
  const raw = typeof frame.payload?.taskId === 'string' ? frame.payload.taskId : '';
  const taskId = UUID.test(raw) ? raw : undefined;
  // Read before the check, so a removal during the check forces a recheck on the next event.
  const version = currentMembershipVersion();
  try {
    await authorizeFrame(userId, { type: frame.type, taskId });
  } catch (error) {
    if (!(error instanceof HttpError)) {
      console.error(`Frame ${frame.type} from ${userId} failed:`, error);
      send(ws, errorType, { code: 'internal_error', message: 'Could not handle the frame' });
      return;
    }
    send(ws, errorType, { code: error.code, message: error.message, ...(taskId ? { taskId } : {}) });
    return;
  }
  if (frame.type.startsWith('task.') && !taskId) {
    send(ws, errorType, { code: 'invalid_frame', message: 'taskId is required' });
    return;
  }
  if (frame.type === 'task.unsubscribe') {
    unsubscribe(ws, taskId!);
    return;
  }
  if (frame.type !== 'task.subscribe') return;

  const id = taskId!;
  if (!subscribers.has(id)) subscribers.set(id, new Map());
  subscribers.get(id)!.set(ws, { userId, checkedAt: Date.now(), membershipVersion: version });
  if (!socketTasks.has(ws)) socketTasks.set(ws, new Set());
  socketTasks.get(ws)!.add(id);
  send(ws, 'task.subscribed', { taskId: id });
}
