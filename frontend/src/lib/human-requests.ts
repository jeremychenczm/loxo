import { apiFetch } from './api';

export type HumanRequestKind =
  | 'input'
  | 'permission'
  | 'retry'
  | 'budget'
  | 'base_drift'
  | 'member_failed'
  | 'engine_error'
  | 'plan_dispute'
  | 'package_blocked'
  | 'workspace_recovery'
  | 'fix_limit'
  | 'approval';
export type HumanRequestStatus = 'open' | 'answered' | 'expired' | 'cancelled';

export interface HumanRequest {
  id: string;
  taskId: string;
  runId: string | null;
  kind: HumanRequestKind;
  payload: Record<string, unknown>;
  /** Allowed answers; empty means free text. */
  choices: string[];
  status: HumanRequestStatus;
  /** Set once answered: the choice and an optional note. */
  answer: { choice?: string; note?: string } | null;
  expiresAt: string | null;
  createdAt: string;
  answeredAt: string | null;
}

export function fetchOpenRequests(taskId: string) {
  return apiFetch<{ requests: HumanRequest[] }>(`/api/human-requests?taskId=${taskId}&status=open`);
}

/** Every request on a task, answered or not, newest first. */
export function fetchTaskRequests(taskId: string) {
  return apiFetch<{ requests: HumanRequest[] }>(`/api/human-requests?taskId=${taskId}`);
}

/** Every open request across the user's tasks: the "Needs you" inbox. */
export function fetchAllOpenRequests() {
  return apiFetch<{ requests: HumanRequest[] }>('/api/human-requests?status=open').then((r) => r.requests);
}

export function answerRequest(requestId: string, choice: string, note?: string) {
  return apiFetch<{ request: HumanRequest }>(`/api/human-requests/${requestId}/answer`, {
    method: 'POST',
    body: JSON.stringify({ choice, ...(note ? { note } : {}) }),
  });
}
