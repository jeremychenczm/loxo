import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseGithubRepository, sharedFilePathProblem } from '@swarmdev/shared';
import { CliError } from './context';
import { gitRaw, remotes, type RawGitResult } from './git';

/**
 * Git plumbing for shared files. A version is one commit with no parent whose
 * tree holds exactly the version's files, pushed to a ref of its own on the
 * team's remote. Blobs are written and read as raw bytes: no line-ending
 * conversion or filter touches them, so checksums match on every computer.
 */

const NETWORK_TIMEOUT_MS = 120_000;
const LOCAL_TIMEOUT_MS = 60_000;

function gitEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  // A credential prompt would hang an agent's command; failing is better.
  return { ...process.env, GIT_TERMINAL_PROMPT: '0', ...extra };
}

function failure(what: string, result: RawGitResult): CliError {
  const detail = result.code === 124 ? 'it timed out' : result.stderr.trim() || `exit code ${result.code}`;
  return new CliError(`${what} failed: ${detail}`);
}

async function must(root: string, args: string[], what: string, options: Parameters<typeof gitRaw>[2] = {}): Promise<Buffer> {
  const result = await gitRaw(root, args, { timeoutMs: LOCAL_TIMEOUT_MS, env: gitEnv(), ...options });
  if (result.code !== 0) throw failure(what, result);
  return result.stdout;
}

/**
 * The name of the remote that points at the project's GitHub repository,
 * preferring origin. URLs are read both as configured and after the person's
 * insteadOf rewrites, so either spelling is recognized.
 */
export async function projectRemote(root: string, repository: string): Promise<string> {
  const wanted = parseGithubRepository(repository)?.key;
  const names: string[] = [];
  for (const { name, url } of await remotes(root)) {
    // A name starting with "-" would read as an option on git's command line.
    if (parseGithubRepository(url)?.key === wanted && !names.includes(name) && !name.startsWith('-')) names.push(name);
  }
  if (names.length === 0) {
    throw new CliError(`No git remote here points to github.com/${repository}; shared files travel through that repository.`);
  }
  return names.includes('origin') ? 'origin' : names[0]!;
}

export interface FileToCommit {
  /** Inside the resource, with forward slashes. */
  path: string;
  /** Where the bytes are on disk. */
  absolute: string;
}

/** Writes the files as blobs and returns a parentless commit holding exactly them. */
export async function commitFiles(
  root: string,
  files: FileToCommit[],
  message: string,
  author: { name: string; email: string }
): Promise<string> {
  const oids = (
    await must(root, ['hash-object', '-w', '--no-filters', '--stdin-paths'], 'Storing the files in git', {
      input: files.map((file) => `${file.absolute}\n`).join(''),
    })
  )
    .toString('utf8')
    .trim()
    .split(/\r?\n/);
  if (oids.length !== files.length) throw new CliError('Storing the files in git returned an unexpected answer');

  const index = path.join(os.tmpdir(), `loxo-index-${process.pid}-${Math.random().toString(36).slice(2, 10)}`);
  try {
    const env = gitEnv({ GIT_INDEX_FILE: index });
    const entries = files.map((file, i) => `100644 ${oids[i]}\t${file.path}\0`).join('');
    await must(root, ['update-index', '-z', '--index-info'], 'Building the file list', { env, input: entries });
    const tree = (await must(root, ['write-tree'], 'Building the file list', { env })).toString('utf8').trim();
    const identity = {
      GIT_AUTHOR_NAME: author.name,
      GIT_AUTHOR_EMAIL: author.email,
      GIT_COMMITTER_NAME: author.name,
      GIT_COMMITTER_EMAIL: author.email,
    };
    // Unsigned: a signing prompt would hang an agent's command, and the server records the commit id.
    const commit = await must(root, ['commit-tree', '--no-gpg-sign', tree, '-F', '-'], 'Making the version commit', {
      env: gitEnv(identity),
      input: message,
    });
    return commit.toString('utf8').trim();
  } finally {
    fs.rmSync(index, { force: true });
    fs.rmSync(`${index}.lock`, { force: true });
  }
}

/** Where `ref` points on the remote, or null when it does not exist there. */
async function remoteRefValue(root: string, remote: string, ref: string): Promise<string | null> {
  const result = await gitRaw(root, ['ls-remote', '--refs', remote, ref], { env: gitEnv(), timeoutMs: NETWORK_TIMEOUT_MS });
  if (result.code !== 0) throw failure(`Reading ${ref} from ${remote}`, result);
  const line = result.stdout.toString('utf8').split(/\r?\n/).find((entry) => entry.endsWith(`\t${ref}`));
  return line ? line.split('\t')[0]! : null;
}

/**
 * Pushes the commit to `ref`, which must not exist yet unless it already holds
 * this commit, as after a retry. Pre-push hooks are skipped: they guard code
 * branches, and this ref carries none.
 */
export async function pushVersion(root: string, remote: string, commit: string, ref: string): Promise<void> {
  const result = await gitRaw(
    root,
    ['push', '--porcelain', '--no-verify', `--force-with-lease=${ref}:`, remote, `${commit}:${ref}`],
    { env: gitEnv(), timeoutMs: NETWORK_TIMEOUT_MS }
  );
  if (result.code === 0) return;
  const current = await remoteRefValue(root, remote, ref).catch(() => null);
  if (current === commit) return;
  throw failure(`Pushing the files to ${remote}`, { ...result, stderr: `${result.stdout.toString('utf8')}\n${result.stderr}` });
}

/** Removes a pushed ref the server refused, if it still holds `commit`. Best effort. */
export async function deleteVersionRef(root: string, remote: string, commit: string, ref: string): Promise<void> {
  await gitRaw(root, ['push', '--porcelain', '--no-verify', `--force-with-lease=${ref}:${commit}`, remote, `:${ref}`], {
    env: gitEnv(),
    timeoutMs: NETWORK_TIMEOUT_MS,
  });
}

export async function hasCommit(root: string, commit: string): Promise<boolean> {
  return (await gitRaw(root, ['cat-file', '-e', `${commit}^{commit}`], { env: gitEnv() })).code === 0;
}

/** git could not fetch from the remote: no access, no network, or no such ref. */
export class FetchFailed extends CliError {}

/** Makes `commit` available locally, fetching `ref` from the remote when it is not here yet. */
export async function ensureVersionCommit(root: string, remote: () => Promise<string>, commit: string, ref: string): Promise<void> {
  if (await hasCommit(root, commit)) return;
  const name = await remote();
  const result = await gitRaw(root, ['fetch', '--no-tags', '--no-write-fetch-head', '--quiet', name, ref], {
    env: gitEnv(),
    timeoutMs: NETWORK_TIMEOUT_MS,
  });
  if (result.code !== 0) throw new FetchFailed(failure(`Fetching ${ref} from ${name}`, result).message);
  if (!(await hasCommit(root, commit))) {
    throw new CliError(`${ref} on ${name} no longer holds the published commit ${commit.slice(0, 12)}; the version cannot be verified`);
  }
}

export interface TreeFile {
  path: string;
  oid: string;
}

/** The files of a version commit; anything but plain files, or a path that is not safe to write, is refused. */
export async function versionTree(root: string, commit: string): Promise<TreeFile[]> {
  const out = await must(root, ['ls-tree', '-r', '-z', '--full-tree', commit], 'Reading the version');
  const files: TreeFile[] = [];
  for (const entry of out.toString('utf8').split('\0')) {
    if (!entry) continue;
    const match = /^(\d+) (\w+) ([0-9a-f]+)\t(.+)$/s.exec(entry);
    if (!match || match[2] !== 'blob' || !['100644', '100755'].includes(match[1]!)) {
      throw new CliError('The version holds something other than plain files; it was not written to disk');
    }
    const problem = sharedFilePathProblem(match[4]!);
    if (problem) throw new CliError(`The version holds a file Loxo will not write: ${problem}`);
    files.push({ path: match[4]!, oid: match[3]! });
  }
  return files;
}

/** The contents of blobs, by object id, read in one batch. */
export async function readBlobs(root: string, oids: string[]): Promise<Map<string, Buffer>> {
  const unique = [...new Set(oids)];
  const out = await must(root, ['cat-file', '--batch'], 'Reading the files', { input: unique.map((oid) => `${oid}\n`).join('') });
  const blobs = new Map<string, Buffer>();
  let position = 0;
  for (const oid of unique) {
    const end = out.indexOf(0x0a, position);
    const [found, type, size] = out.subarray(position, end).toString('utf8').split(' ');
    if (found !== oid || type !== 'blob' || size === undefined) throw new CliError(`git could not read file ${oid.slice(0, 12)}`);
    const start = end + 1;
    const length = Number(size);
    blobs.set(oid, out.subarray(start, start + length));
    position = start + length + 1;
  }
  return blobs;
}
