import { apiFetch } from './api';

/** A saved roster of agents, offered as a starting point for a new task's crew. */
export interface Crew {
  id: string;
  name: string;
  description: string;
  agentIds: string[];
}

export const fetchCrews = () => apiFetch<{ crews: Crew[] }>('/api/crews').then((r) => r.crews);
