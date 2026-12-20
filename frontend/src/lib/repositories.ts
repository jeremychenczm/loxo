import { apiFetch } from './api';

export interface RepositoryCheck {
  name: string;
  command: string;
  timeoutSeconds: number;
}

export interface Repository {
  id: string;
  name: string;
  rootPath: string;
  defaultBranch: string;
  setupCommand: string | null;
  checks: RepositoryCheck[];
  createdAt: string;
  updatedAt: string;
}

export interface RepositoryInspection {
  valid: boolean;
  error?: string;
  currentBranch?: string | null;
  dirty?: boolean;
  sameRepository?: boolean;
}

export interface RepositorySettings {
  name?: string;
  defaultBranch?: string;
  setupCommand?: string | null;
  checks?: RepositoryCheck[];
}

export const fetchRepositories = () => apiFetch<{ repositories: Repository[] }>('/api/repositories').then((r) => r.repositories);

export const fetchRepository = (id: string) =>
  apiFetch<{ repository: Repository }>(`/api/repositories/${id}`).then((r) => r.repository);

export const createRepository = (input: { rootPath: string; name?: string; defaultBranch?: string }) =>
  apiFetch<{ repository: Repository }>('/api/repositories', {
    method: 'POST',
    body: JSON.stringify(input),
  }).then((r) => r.repository);

export const updateRepository = (id: string, input: RepositorySettings) =>
  apiFetch<{ repository: Repository }>(`/api/repositories/${id}`, {
    method: 'PATCH',
    body: JSON.stringify(input),
  }).then((r) => r.repository);

export const inspectRepository = (id: string) =>
  apiFetch<{ inspection: RepositoryInspection }>(`/api/repositories/${id}/inspect`, {
    method: 'POST',
  }).then((r) => r.inspection);

export const deleteRepository = (id: string) => apiFetch<{ ok: boolean }>(`/api/repositories/${id}`, { method: 'DELETE' });

export type RepositoryHealth = { tone: 'ok' | 'warn' | 'bad'; text: string };

/** One line on what Loxo found at the repository's path. */
export function repositoryHealth(inspection: RepositoryInspection): RepositoryHealth {
  if (!inspection.valid) return { tone: 'bad', text: inspection.error || 'Loxo cannot read this repository' };
  if (inspection.sameRepository === false) return { tone: 'bad', text: 'A different repository now lives at this path' };
  const branch = inspection.currentBranch ? `On ${inspection.currentBranch}` : 'Detached HEAD';
  return inspection.dirty ? { tone: 'warn', text: `${branch}, uncommitted changes` } : { tone: 'ok', text: `${branch}, clean` };
}

export const MAX_CHECKS = 20;
export const DEFAULT_CHECK_TIMEOUT_SECONDS = 600;

/** A check as typed in the editor; the timeout stays text until it is saved. */
export interface CheckDraft {
  key: string;
  name: string;
  command: string;
  timeout: string;
}

let draftSerial = 0;

export function checkDraft(check?: RepositoryCheck): CheckDraft {
  draftSerial += 1;
  return {
    key: `check-${draftSerial}`,
    name: check?.name ?? '',
    command: check?.command ?? '',
    timeout: String(check?.timeoutSeconds ?? DEFAULT_CHECK_TIMEOUT_SECONDS),
  };
}

export type CheckDraftErrors = Partial<Record<'name' | 'command' | 'timeout', string>>;

/** Per-row problems, keyed by draft key; empty when the list can be saved. */
export function checkDraftErrors(drafts: CheckDraft[]): Record<string, CheckDraftErrors> {
  const errors: Record<string, CheckDraftErrors> = {};
  const seen = new Set<string>();
  for (const draft of drafts) {
    const row: CheckDraftErrors = {};
    const name = draft.name.trim();
    if (!name) row.name = 'Give the check a name';
    else if (name.length > 64) row.name = 'Keep the name to 64 characters';
    else if (seen.has(name)) row.name = 'Another check has this name';
    seen.add(name);
    if (!draft.command.trim()) row.command = 'Enter the command to run';
    const timeout = Number(draft.timeout);
    if (!/^\d+$/.test(draft.timeout.trim()) || timeout < 1 || timeout > 3600) row.timeout = '1 to 3600 seconds';
    if (Object.keys(row).length > 0) errors[draft.key] = row;
  }
  return errors;
}

export function checksFromDrafts(drafts: CheckDraft[]): RepositoryCheck[] {
  return drafts.map((d) => ({ name: d.name.trim(), command: d.command.trim(), timeoutSeconds: Number(d.timeout) }));
}

export function sameChecks(a: RepositoryCheck[], b: RepositoryCheck[]): boolean {
  return (
    a.length === b.length &&
    a.every((check, i) => {
      const other = b[i]!;
      return check.name === other.name && check.command === other.command && check.timeoutSeconds === other.timeoutSeconds;
    })
  );
}
