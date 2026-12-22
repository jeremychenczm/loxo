import { apiFetch } from './api';
import type { RepositoryRole } from './members';
import type { RepositorySource } from './server';

export interface RepositoryCheck {
  name: string;
  command: string;
  timeoutSeconds: number;
}

export interface Repository {
  id: string;
  name: string;
  /** Where the server keeps the checkout. */
  rootPath: string;
  source: RepositorySource;
  remoteUrl: string | null;
  hasRemoteToken: boolean;
  /** The viewer's own role; null only when creating it for another owner. */
  role: RepositoryRole | null;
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

export interface CloneRepositoryInput {
  source: 'github';
  url: string;
  token?: string;
  name?: string;
  defaultBranch?: string;
  ownerEmail?: string;
}

export interface RegisterDirectoryInput {
  source: 'directory';
  rootPath: string;
  name?: string;
  defaultBranch?: string;
}

export const createRepository = (input: CloneRepositoryInput | RegisterDirectoryInput) =>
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

export type GithubUrlCheck =
  | { ok: true; url: string; owner: string; name: string }
  /** `problem` is null while the field is empty. */
  | { ok: false; problem: string | null };

const GITHUB_EXAMPLE = 'https://github.com/owner/name';
const GITHUB_REPOSITORY = /^https:\/\/github\.com\/([a-z0-9](?:[a-z0-9-]{0,38}))\/([a-z0-9._-]{1,100})$/i;

/**
 * Client-side check of a clone address before it goes to the server, which
 * accepts only `https://github.com/<owner>/<repo>` with an optional `.git`.
 * A trailing slash is dropped and the host is lowercased.
 */
export function checkGithubUrl(input: string): GithubUrlCheck {
  const text = input.trim().replace(/\/$/, '');
  if (!text) return { ok: false, problem: null };
  if (/^(git@|ssh:\/\/)/i.test(text)) {
    return { ok: false, problem: `SSH addresses are not supported. Use the https address, like ${GITHUB_EXAMPLE}.` };
  }
  if (/^http:\/\//i.test(text)) return { ok: false, problem: `Use the https address, like ${GITHUB_EXAMPLE}.` };
  const match = GITHUB_REPOSITORY.exec(text);
  const repo = match?.[2] ?? '';
  const name = repo.replace(/\.git$/i, '');
  if (!match || !name || /^\.+$/.test(name)) {
    return /^https:\/\/github\.com\//i.test(text)
      ? { ok: false, problem: `Use the repository's own address, like ${GITHUB_EXAMPLE}, without extra parts.` }
      : { ok: false, problem: `Only GitHub repositories can be cloned. Enter an address like ${GITHUB_EXAMPLE}.` };
  }
  return { ok: true, url: `https://github.com/${match[1]}/${repo}`, owner: match[1]!, name };
}

/** The repository name a clone address implies, for prefilling the Name field. */
export function repoNameFromGithubUrl(input: string): string | null {
  const check = checkGithubUrl(input);
  return check.ok ? check.name : null;
}

/** "github.com/owner/name" for a cloned repository; the server path for a registered directory. */
export function repositoryOrigin(repository: Pick<Repository, 'source' | 'remoteUrl' | 'rootPath'>): string {
  if (repository.source === 'github' && repository.remoteUrl) {
    return repository.remoteUrl.replace(/^https:\/\//i, '').replace(/\.git$/i, '');
  }
  return repository.rootPath;
}

/** The remote as a link target, only when it is a plain https address. */
export function remoteHref(repository: Pick<Repository, 'remoteUrl'>): string | null {
  const url = repository.remoteUrl;
  return url && /^https:\/\/[^\s@]+$/i.test(url) ? url : null;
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
