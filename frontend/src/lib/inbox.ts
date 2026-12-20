import type { HumanRequest } from './human-requests';

export interface InboxGroup {
  taskId: string;
  requests: HumanRequest[];
}

/** One group per task, in the order of each task's first request; expects requests oldest first. */
export function groupByTask(requests: HumanRequest[], hidden: ReadonlySet<string> = new Set()): InboxGroup[] {
  const groups = new Map<string, HumanRequest[]>();
  for (const request of requests) {
    if (hidden.has(request.id)) continue;
    const list = groups.get(request.taskId);
    if (list) list.push(request);
    else groups.set(request.taskId, [request]);
  }
  return [...groups].map(([taskId, list]) => ({ taskId, requests: list }));
}
