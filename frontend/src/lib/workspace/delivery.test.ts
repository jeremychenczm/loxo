import { describe, expect, it } from 'vitest';
import { deliveryStateText, deliverySummary, deliveryWhy, reminderText, undeliveredHint } from './delivery';
import type { DecisionDelivery, Delivery, FileReminder } from './types';

const now = Date.parse('2026-12-26T14:26:00Z');
const ago = (minutes: number) => new Date(now - minutes * 60_000).toISOString();

function row(fields: Partial<Delivery> & Pick<Delivery, 'state'>) {
  return { at: null, moment: null, reason: null, lastActivityAt: ago(120), ...fields };
}

describe('delivery rows', () => {
  it.each([
    [row({ state: 'delivered', at: ago(20), moment: 'tool' }), 'Delivered 20 min ago', 'Added to its session after a tool call.'],
    [row({ state: 'delivered', at: ago(90), moment: 'session_start' }), 'Delivered 1 hour ago', 'Added to its session when the session started.'],
    [row({ state: 'delivered', at: ago(3), moment: null }), 'Delivered 3 min ago', null],
    [
      row({ state: 'pending', reason: 'silent' }),
      'Not delivered yet',
      'Gone quiet, last active 2 hours ago. It gets this the next time it runs.',
    ],
    [row({ state: 'pending', reason: 'turn_done' }), 'Not delivered yet', 'Its turn is done. It gets this with the next prompt.'],
    [row({ state: 'pending', reason: 'working' }), 'Not delivered yet', 'It gets this after its next tool call.'],
    [
      row({ state: 'pending', reason: 'handed_over', at: ago(4) }),
      'Not delivered yet',
      'Handed over 4 min ago; its next hook call confirms it.',
    ],
    [row({ state: 'pending', reason: 'on_touch' }), 'Not delivered yet', 'It gets this when it next reads or edits one of these files.'],
    [
      row({ state: 'unreachable' }),
      "Can't deliver",
      "Its hooks aren't reporting, so Loxo can't add anything to its sessions. It sees this only if it looks it up.",
    ],
    [row({ state: 'later' }), 'Not needed yet', "It hasn't touched these paths. It gets this the first time it reads or edits one."],
  ])('%#: %j', (delivery, state, why) => {
    expect(deliveryStateText(delivery, now)).toBe(state);
    expect(deliveryWhy(delivery, now)).toBe(why);
  });
});

describe('decision summaries', () => {
  const delivery = (needed: number, delivered: number): DecisionDelivery => ({ needed, delivered, works: [] });

  it('count only the works that should have it now', () => {
    expect(deliverySummary(delivery(2, 1))).toBe('1 of 2 delivered');
    expect(deliverySummary(delivery(0, 0))).toBeNull();
  });

  it('hint at the row only while some agent still waits for it', () => {
    expect(undeliveredHint(delivery(2, 1))).toBe('1 not delivered');
    expect(undeliveredHint(delivery(3, 3))).toBeNull();
    expect(undeliveredHint(null)).toBeNull();
  });
});

describe('reminders of a newer version', () => {
  const reminder = (fields: Partial<FileReminder> & Pick<FileReminder, 'state'>): FileReminder => ({
    version: 2,
    at: null,
    moment: null,
    reason: null,
    lastActivityAt: ago(120),
    ...fields,
  });

  it('say whether the reminder reached the work, and when it will', () => {
    expect(reminderText(reminder({ state: 'delivered', at: ago(5), moment: 'prompt' }), now)).toBe('v2 reminder delivered 5 min ago');
    expect(reminderText(reminder({ state: 'pending', reason: 'silent' }), now)).toBe(
      'v2 reminder not delivered yet. Gone quiet, last active 2 hours ago. It gets this the next time it runs.'
    );
    expect(reminderText(reminder({ state: 'pending', reason: 'next_session' }), now)).toBe(
      'v2 reminder not delivered yet. No session is open. It gets this when the next one starts.'
    );
    expect(reminderText(reminder({ state: 'unreachable' }), now)).toBe("v2 reminder can't be delivered: its hooks aren't reporting.");
  });
});
