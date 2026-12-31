import { useEffect, useState } from 'react';
import { apiFetch, type AuthResponse } from './api';

/** Public facts about this server's sign-up rules. */
export interface ServerInfo {
  signup: 'open' | 'invite';
  operatorExists: boolean;
}

export const fetchServerInfo = () => apiFetch<ServerInfo>('/auth/server');

export const setupOperator = (input: { token: string; email: string; password: string; username?: string }) =>
  apiFetch<AuthResponse>('/auth/setup', { method: 'POST', body: JSON.stringify(input) });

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
