import { relativeTime } from '@/lib/time';
import type { DecisionDelivery, Delivery, DeliveryMoment, FileReminder, PendingReason } from './types';

/** Copy for where a decision or a new version stands with each agent. */

const MOMENTS: Record<DeliveryMoment, string> = {
  session_start: 'Added to its session when the session started.',
  prompt: 'Added to its session with a prompt.',
  tool: 'Added to its session after a tool call.',
  stop: 'Named at the end of its turn, which it was asked to check against.',
};

/** When it comes, in a sentence; `lastActivityAt` dates a work gone quiet. */
function reasonText(reason: PendingReason, at: string | null, lastActivityAt: string, now: number): string {
  switch (reason) {
    case 'handed_over':
      return `Handed over ${relativeTime(at ?? lastActivityAt, now)}; its next hook call confirms it.`;
    case 'paused':
      return 'Its Loxo connection is paused. It gets this once its owner resumes it.';
    case 'next_session':
      return 'No session is open. It gets this when the next one starts.';
    case 'on_touch':
      return 'It gets this when it next reads or edits one of these files.';
    case 'working':
      return 'It gets this after its next tool call.';
    case 'turn_done':
      return 'Its turn is done. It gets this with the next prompt.';
    case 'waiting':
      return 'It is waiting for a person. It gets this once it goes on.';
    case 'silent':
      return `Gone quiet, last active ${relativeTime(lastActivityAt, now)}. It gets this the next time it runs.`;
  }
}

/** The state on the right of a row: "Delivered 20 min ago", "Not delivered yet". */
export function deliveryStateText(delivery: Delivery, now: number = Date.now()): string {
  switch (delivery.state) {
    case 'delivered':
      return delivery.at ? `Delivered ${relativeTime(delivery.at, now)}` : 'Delivered';
    case 'pending':
      return 'Not delivered yet';
    case 'unreachable':
      return "Can't deliver";
    case 'later':
      return 'Not needed yet';
  }
}

/** The line under a row; null when there is nothing to add. */
export function deliveryWhy(delivery: Delivery & { lastActivityAt: string }, now: number = Date.now()): string | null {
  switch (delivery.state) {
    case 'delivered':
      return delivery.moment ? MOMENTS[delivery.moment] : null;
    case 'pending':
      return delivery.reason ? reasonText(delivery.reason, delivery.at, delivery.lastActivityAt, now) : null;
    case 'unreachable':
      return "Its hooks aren't reporting, so Loxo can't add anything to its sessions. It sees this only if it looks it up.";
    case 'later':
      return "It hasn't touched these paths. It gets this the first time it reads or edits one.";
  }
}

/** "1 of 2 delivered" over the works that should have it now. */
export function deliverySummary(delivery: DecisionDelivery): string | null {
  if (delivery.needed === 0) return null;
  return `${delivery.delivered} of ${delivery.needed} delivered`;
}

/** The hint at the end of a decision's row while some agent that needs it has not got it. */
export function undeliveredHint(delivery: DecisionDelivery | null): string | null {
  if (!delivery) return null;
  const missing = delivery.needed - delivery.delivered;
  return missing > 0 ? `${missing} not delivered` : null;
}

/** "v2 reminder delivered 5 min ago" under a work still on an older version. */
export function reminderText(reminder: FileReminder, now: number = Date.now()): string {
  const name = `v${reminder.version} reminder`;
  switch (reminder.state) {
    case 'delivered':
      return reminder.at ? `${name} delivered ${relativeTime(reminder.at, now)}` : `${name} delivered`;
    case 'unreachable':
      return `${name} can't be delivered: its hooks aren't reporting.`;
    case 'pending':
    case 'later': {
      const why = reminder.reason ? reasonText(reminder.reason, reminder.at, reminder.lastActivityAt, now) : null;
      return why ? `${name} not delivered yet. ${why}` : `${name} not delivered yet.`;
    }
  }
}
