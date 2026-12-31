import { useEffect, useState } from 'react';
import { apiFetch, type AuthResponse } from './api';

export type RepositorySource = 'github' | 'directory';

/** Public facts about this server's sign-up and repository rules. */
export interface ServerInfo {
  /** `workspace` serves projects only; `engine` runs agents on the server. */
  mode: 'engine' | 'workspace';
  signup: 'open' | 'invite';
  operatorExists: boolean;
  repositorySources: RepositorySource[];
  repositoryCreators: 'operator' | 'all';
}

export const fetchServerInfo = () => apiFetch<ServerInfo>('/auth/server');

export const setupOperator = (input: { token: string; email: string; password: string; username?: string }) =>
  apiFetch<AuthResponse>('/auth/setup', { method: 'POST', body: JSON.stringify(input) });

export function canAddRepositories(
  user: { isOperator?: boolean } | null | undefined,
  server: Pick<ServerInfo, 'repositoryCreators'> | null | undefined
): boolean {
  if (!user) return false;
  return user.isOperator === true || server?.repositoryCreators === 'all';
}

let cached: Promise<ServerInfo> | null = null;

function loadServerInfo(): Promise<ServerInfo> {
  cached ??= fetchServerInfo().catch((err: unknown) => {
    cached = null;
    throw err;
  });
  return cached;
}

/** Drops the cached server facts, for example once the operator exists. */
export function forgetServerInfo(): void {
  cached = null;
}

/** Server facts, fetched once per page load; `failed` is set when the server could not say. */
export function useServerInfo(): { info: ServerInfo | null; failed: boolean } {
  const [state, setState] = useState<{ info: ServerInfo | null; failed: boolean }>({ info: null, failed: false });
  useEffect(() => {
    let current = true;
    loadServerInfo().then(
      (info) => current && setState({ info, failed: false }),
      () => current && setState({ info: null, failed: true })
    );
    return () => {
      current = false;
    };
  }, []);
  return state;
}
