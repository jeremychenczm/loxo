import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isCommitId, RESOURCE_NAME_EXAMPLE, sharedFilePathProblem, sharedFilesRef } from '@swarmdev/shared';
import { api, ServerError } from './api';
import { checkoutRoot } from './commands';
import {
  CLIENT_LABEL,
  clientList,
  CliError,
  connectionsIn,
  INSTALLED_SCRIPT,
  loxoHome,
  readState,
  revokedMessage,
  writeState,
  type ClientName,
  type Context,
  type State,
  type StoredConnection,
} from './context';
import {
  commitFiles,
  deleteVersionRef,
  ensureVersionCommit,
  FetchFailed,
  hasCommit,
  projectRemote,
  pushVersion,
  readBlobs,
  versionTree,
} from './file-git';
import {
  asideDir,
  draftDir,
  holdsFiles,
  localSnapshots,
  matchesManifest,
  moveDir,
  placeFiles,
  readDraft,
  readDrafts,
  removeTree,
  scanDraft,
  sha256,
  shown,
  snapshotDir,
  writeDraft,
  type DraftRecord,
  type FileEntry,
} from './file-store';
import { currentBranch } from './hook';
import { findSecrets, type SecretFinding } from './secret-scan';
import { excludeFromGit, loxoCommandLine } from './settings-files';

/**
 * `loxo files`, `open`, `draft` and `publish`: shared files on this
 * computer. Agents run these through the exact command line their briefing
 * gives, which connect allowed without asking. Contents travel through the
 * team's git remote; the server keeps only the list of versions.
 */

const AUTHOR_EMAIL = 'noreply@loxo.invalid';
const SHA256_HEX = /^[0-9a-f]{64}$/;
/** `.loxo/` as a path for git: kept out of every commit through info/exclude. */
const LOXO_DIR = '.loxo/';

interface ManifestFile {
  path: string;
  size: number;
  sha256: string;
}

interface VersionInfo {
  number: number;
  files: ManifestFile[];
  totalSize: number;
  commit: string;
  note: string | null;
  inputs: Array<{ name: string; version: number }>;
  publishedBy: { username: string } | null;
  publishedInWork: { branch: string } | null;
  createdAt: string;
}

interface VersionReply {
  resource: { name: string; description: string | null; latestVersion: number };
  version: VersionInfo;
}

interface Listing {
  name: string;
  description: string | null;
  latestVersion: number;
  files: number;
  totalSize: number;
  yours: { opened: number[]; used: Array<{ version: number; purpose: string }>; published: number[] } | null;
}

interface FilesContext {
  root: string;
  home: string;
  state: State;
  connection: StoredConnection;
  branch: string;
  /** How the agent runs loxo here, for the commands this prints. */
  command: string;
}

const PAUSED = 'Loxo is paused in this repository; run loxo resume to use shared files again.';

/**
 * The connection a shared-file command acts for. --client names it;
 * otherwise Claude Code's commands carry CLAUDECODE, anything else goes to
 * Codex when it is connected, and failing that to the one left. Connections
 * the server said were revoked are passed over unless named.
 */
export function chooseConnection(
  connections: readonly StoredConnection[],
  requested: ClientName | null,
  env: NodeJS.ProcessEnv
): StoredConnection {
  if (connections.length === 0) {
    throw new CliError('Loxo is not connected in this repository. Run loxo connect <code> with a code from the project page.');
  }
  if (requested) {
    const named = connections.find((connection) => connection.client === requested);
    if (!named) throw new CliError(`No ${CLIENT_LABEL[requested]} agent is connected in this repository; ${clientList(connections)} is.`);
    if (named.revokedAt) throw new CliError(revokedMessage(named, connections.filter((connection) => connection !== named)));
    if (named.paused) throw new CliError(PAUSED);
    return named;
  }
  const live = connections.filter((connection) => !connection.revokedAt);
  if (live.length === 0) throw new CliError(revokedMessage(connections[0]!, []));
  const active = live.filter((connection) => !connection.paused);
  if (active.length === 0) throw new CliError(PAUSED);
  const preferred: ClientName = env.CLAUDECODE ? 'claude-code' : 'codex';
  return active.find((connection) => connection.client === preferred) ?? active[0]!;
}

async function filesContext(ctx: Context, command: string, client: ClientName | null): Promise<FilesContext> {
  const root = await checkoutRoot(ctx, command);
  const home = loxoHome(ctx);
  const state = readState(home);
  const connection = chooseConnection(connectionsIn(state, root), client, ctx.env);
  return { root, home, state, connection, branch: currentBranch(root), command: loxoCommandLine(path.join(home, INSTALLED_SCRIPT)) };
}

/** A call to the Loxo server for the command's connection; a revoked one is marked here and explained. */
async function serverCall<T>(fc: FilesContext, method: 'GET' | 'POST', route: string, body?: unknown): Promise<T> {
  try {
    return await api<T>(fc.connection.server, method, route, { token: fc.connection.token, body });
  } catch (error) {
    if (!(error instanceof ServerError) || error.code !== 'connection_revoked') throw error;
    if (!fc.connection.revokedAt) {
      fc.connection.revokedAt = new Date().toISOString();
      writeState(fc.home, fc.state);
    }
    const others = connectionsIn(fc.state, fc.root).filter((connection) => connection !== fc.connection);
    throw new ServerError(error.status, error.code, revokedMessage(fc.connection, others), error.details);
  }
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

function malformed(name: string): CliError {
  return new CliError(`The server's record of ${name} is malformed; update loxo, or tell whoever runs the Loxo server`);
}

/** The server's answer, checked before any of it becomes a git argument or a path on disk. */
function checkedReply(name: string, reply: VersionReply): VersionReply {
  const { version } = reply;
  if (!Number.isSafeInteger(version?.number) || version.number < 1 || !isCommitId(String(version.commit))) throw malformed(name);
  if (!Array.isArray(version.files)) throw malformed(name);
  for (const file of version.files) {
    const valid =
      typeof file?.path === 'string' &&
      sharedFilePathProblem(file.path) === null &&
      Number.isSafeInteger(file.size) &&
      file.size >= 0 &&
      SHA256_HEX.test(String(file.sha256));
    if (!valid) throw malformed(name);
  }
  return reply;
}

/** A version of `name`, the latest when `version` is null; null when the project has no such shared files. */
async function lookUp(fc: FilesContext, name: string, version: number | null): Promise<VersionReply | null> {
  const query = new URLSearchParams({ name });
  if (version !== null) query.set('version', String(version));
  try {
    const reply = await serverCall<VersionReply>(fc, 'GET', `/api/workspace/files/version?${query}`);
    return checkedReply(name, reply);
  } catch (error) {
    if (error instanceof ServerError && error.code === 'file_not_found') return null;
    throw error;
  }
}

function notFound(fc: FilesContext, name: string): CliError {
  return new CliError(`This project has no shared files named ${name}. See them all with: ${fc.command} files`);
}

/** Keeps `.loxo` out of git; connects made before shared files existed did not. */
async function ensureExcluded(fc: FilesContext): Promise<void> {
  if (await excludeFromGit(fc.root, [LOXO_DIR], fc.connection.added)) writeState(fc.home, fc.state);
}

function sameFiles(a: readonly ManifestFile[], b: readonly ManifestFile[]): boolean {
  if (a.length !== b.length) return false;
  const byPath = new Map(b.map((file) => [file.path, file.sha256]));
  return a.every((file) => byPath.get(file.path) === file.sha256);
}

/**
 * The files of `commit` when they are exactly `manifest`: same paths, sizes
 * and checksums. Null on any difference.
 */
async function filesOfCommit(
  root: string,
  commit: string,
  manifest: readonly ManifestFile[]
): Promise<Array<{ path: string; content: Buffer }> | null> {
  const tree = await versionTree(root, commit);
  const wanted = new Map(manifest.map((file) => [file.path, file]));
  if (tree.length !== wanted.size || tree.some((file) => !wanted.has(file.path))) return null;
  const blobs = await readBlobs(root, tree.map((file) => file.oid));
  const files: Array<{ path: string; content: Buffer }> = [];
  for (const file of tree) {
    const content = blobs.get(file.oid);
    const entry = wanted.get(file.path)!;
    if (!content || content.length !== entry.size || sha256(content) !== entry.sha256) return null;
    files.push({ path: file.path, content });
  }
  return files;
}

/** How this computer gets git access to the project's repository, for messages about a failed fetch or push. */
const GIT_ACCESS_HINT = 'If you use the GitHub CLI, gh auth setup-git lets git use its login.';

/** Fetches a published version and checks it against what the server recorded; nothing is written here. */
async function fetchVersion(fc: FilesContext, name: string, version: VersionInfo): Promise<Array<{ path: string; content: Buffer }>> {
  const ref = sharedFilesRef(name, version.commit);
  const repository = fc.connection.project.repository;
  try {
    await ensureVersionCommit(fc.root, () => projectRemote(fc.root, repository), version.commit, ref);
  } catch (error) {
    if (!(error instanceof FetchFailed)) throw error;
    throw new CliError(
      `${error.message}\nShared files come from github.com/${repository}, so this computer needs read access to it. ${GIT_ACCESS_HINT} Run the same command again once it has.`
    );
  }
  const files = await filesOfCommit(fc.root, version.commit, version.files);
  if (!files) {
    throw new CliError(
      `The files of ${name} v${version.number} in git differ from what was published, so nothing was written. Tell whoever published it.`
    );
  }
  return files;
}

function describeYours(yours: Listing['yours']): string | null {
  if (!yours) return null;
  const versions = (list: number[]) => list.map((n) => `v${n}`).join(', ');
  const parts: string[] = [];
  if (yours.opened.length > 0) parts.push(`opened ${versions(yours.opened)}`);
  for (const use of yours.used) parts.push(`used v${use.version} for ${use.purpose}`);
  if (yours.published.length > 0) parts.push(`published ${versions(yours.published)}`);
  return parts.length > 0 ? parts.join('; ') : null;
}

function printLocal(ctx: Context, fc: FilesContext, only: string | null): void {
  const lines: string[] = [];
  for (const [name, versions] of localSnapshots(fc.root)) {
    if (only !== null && name !== only) continue;
    for (const version of versions) lines.push(`  ${shown(fc.root, snapshotDir(fc.root, name, version))}  (v${version}, read-only)`);
  }
  for (const [name, record] of Object.entries(readDrafts(fc.root))) {
    if ((only !== null && name !== only) || !fs.existsSync(draftDir(fc.root, name))) continue;
    const base = record.base === 0 ? 'new shared files' : `draft from v${record.base}`;
    lines.push(`  ${shown(fc.root, draftDir(fc.root, name))}  (${base})`);
  }
  if (lines.length === 0) return;
  ctx.out('On this computer:');
  for (const line of lines) ctx.out(line);
}

function printVersion(ctx: Context, name: string, reply: VersionReply): void {
  const { resource, version } = reply;
  const when = new Date(version.createdAt).toISOString().slice(0, 16).replace('T', ' ');
  const by = version.publishedBy ? ` by ${version.publishedBy.username}` : '';
  const from = version.publishedInWork ? ` from ${version.publishedInWork.branch}` : '';
  const latest = version.number === resource.latestVersion ? 'the latest' : `v${resource.latestVersion} is the latest`;
  ctx.out(`${name} v${version.number} (${latest}), published${by}${from} at ${when} UTC`);
  if (resource.description) ctx.out(`  ${resource.description}`);
  if (version.note) ctx.out(`  Note: ${version.note}`);
  if (version.inputs.length > 0) ctx.out(`  Made from: ${version.inputs.map((input) => `${input.name} v${input.version}`).join(', ')}`);
  ctx.out(`  ${plural(version.files.length, 'file')}, ${formatSize(version.totalSize)}:`);
  for (const file of version.files) ctx.out(`    ${file.path}  ${formatSize(file.size)}`);
}

/** `loxo files [name]`: the project's shared files, or one of them. */
export async function listFiles(ctx: Context, name: string | null, client: ClientName | null = null): Promise<void> {
  const fc = await filesContext(ctx, 'files', client);
  if (name !== null) {
    const reply = await lookUp(fc, name, null);
    if (!reply) throw notFound(fc, name);
    printVersion(ctx, name, reply);
    printLocal(ctx, fc, name);
    ctx.out(`Open it with: ${fc.command} open ${name}`);
    return;
  }
  const query = new URLSearchParams({ branch: fc.branch });
  const { resources } = await serverCall<{ resources: Listing[] }>(fc, 'GET', `/api/workspace/files?${query}`);
  if (resources.length === 0) {
    ctx.out(`"${fc.connection.project.name}" has no shared files yet. Start some with: ${fc.command} draft <name>, such as ${RESOURCE_NAME_EXAMPLE}`);
    printLocal(ctx, fc, null);
    return;
  }
  ctx.out(`Shared files in "${fc.connection.project.name}":`);
  for (const resource of resources) {
    const description = resource.description ? `. ${resource.description}` : '';
    ctx.out(`  ${resource.name} v${resource.latestVersion}: ${plural(resource.files, 'file')}, ${formatSize(resource.totalSize)}${description}`);
    const yours = describeYours(resource.yours);
    if (yours) ctx.out(`    Your work on ${fc.branch}: ${yours}`);
  }
  printLocal(ctx, fc, null);
  ctx.out(`Open one with: ${fc.command} open <name> [version]`);
}

/** `loxo open <name> [version]`: a read-only copy of a version, recorded as opened by the work on this branch. */
export async function openFiles(ctx: Context, name: string, wanted: number | null, client: ClientName | null = null): Promise<void> {
  const fc = await filesContext(ctx, 'open', client);
  const reply = await lookUp(fc, name, wanted);
  if (!reply) throw notFound(fc, name);
  const { resource, version } = reply;
  const dir = snapshotDir(fc.root, name, version.number);
  await ensureExcluded(fc);
  if (!matchesManifest(dir, version.files)) placeFiles(dir, await fetchVersion(fc, name, version), true);
  try {
    await serverCall(fc, 'POST', '/api/workspace/files/uses', { kind: 'opened', name, version: version.number, branch: fc.branch });
  } catch (error) {
    throw new CliError(
      `The files are in ${shown(fc.root, dir)}, but Loxo could not record that your work opened them (${(error as Error).message}). Run the command again.`
    );
  }
  ctx.out(`Opened ${name} v${version.number} in ${shown(fc.root, dir)} (read-only):`);
  for (const file of version.files) ctx.out(`  ${file.path}  ${formatSize(file.size)}`);
  if (version.note) ctx.out(`Note from the publisher: ${version.note}`);
  if (version.number < resource.latestVersion) ctx.out(`v${resource.latestVersion} is the latest.`);
  ctx.out(
    `If your work relies on these files, record it with the loxo_record_use tool: name ${name}, version ${version.number}, and what you used them for.`
  );
}

function publishHint(fc: FilesContext, name: string, base: number): string {
  return base === 0
    ? `Put the files there, then publish them with: ${fc.command} publish ${name} --description "<what these files are>"`
    : `Change the files there, then publish them with: ${fc.command} publish ${name} --note "<what changed>"`;
}

/** `loxo draft <name> [--restart]`: a writable folder for the next version, starting from the latest. */
export async function startDraft(ctx: Context, name: string, restart: boolean, client: ClientName | null = null): Promise<void> {
  const fc = await filesContext(ctx, 'draft', client);
  const dir = draftDir(fc.root, name);
  const record = readDraft(fc.root, name);
  const latest = await lookUp(fc, name, null);
  const latestNumber = latest?.resource.latestVersion ?? 0;
  await ensureExcluded(fc);

  if (holdsFiles(dir)) {
    if (!restart) {
      if (record) {
        const from = record.base === 0 ? 'as new shared files' : `from v${record.base}`;
        ctx.out(`Your draft of ${name} is in ${shown(fc.root, dir)}, started ${from}.`);
        if (record.base < latestNumber) {
          ctx.out(
            `${name} is at v${latestNumber} now. To start over from v${latestNumber}, run: ${fc.command} draft ${name} --restart (your draft is set aside, not deleted)`
          );
        } else {
          ctx.out(publishHint(fc, name, record.base));
        }
        return;
      }
      if (!latest) {
        writeDraft(fc.root, name, { base: 0, startedAt: new Date().toISOString() });
        ctx.out(`Using the files already in ${shown(fc.root, dir)} as the draft of new shared files ${name}.`);
        ctx.out(publishHint(fc, name, 0));
        return;
      }
      throw new CliError(
        `${shown(fc.root, dir)} already holds files, but Loxo has no record of the version they came from. To set them aside and start from v${latestNumber}, run: ${fc.command} draft ${name} --restart`
      );
    }
    const aside = asideDir(fc.root, name, record?.base ?? null);
    moveDir(dir, aside);
    ctx.out(`Set your previous draft aside in ${shown(fc.root, aside)}.`);
  }

  const startedAt = new Date().toISOString();
  if (!latest) {
    removeTree(dir);
    fs.mkdirSync(dir, { recursive: true });
    writeDraft(fc.root, name, { base: 0, startedAt });
    ctx.out(`Started new shared files ${name} in ${shown(fc.root, dir)}.`);
    ctx.out(publishHint(fc, name, 0));
    return;
  }
  const files = await fetchVersion(fc, name, latest.version);
  placeFiles(dir, files, false);
  writeDraft(fc.root, name, { base: latest.version.number, startedAt });
  ctx.out(`Started a draft of ${name} from v${latest.version.number} in ${shown(fc.root, dir)}: ${plural(files.length, 'file')}.`);
  ctx.out(publishHint(fc, name, latest.version.number));
}

export interface PublishOptions {
  note: string | null;
  description: string | null;
  inputs: Array<{ name: string; version: number }>;
  removeMissing: boolean;
  client?: ClientName | null;
}

interface PublishReply {
  version: { number: number; files: ManifestFile[]; totalSize: number };
  /** The older version the work recorded it relies on; absent from servers before it was added. */
  recordedUse?: { version: number; purposes: string[] } | null;
}

function secretsMessage(name: string, findings: SecretFinding[]): string {
  const lines = findings.map((finding) => `  ${finding.path}:${finding.line}  ${finding.kind}`);
  return [`The draft of ${name} holds what looks like a secret:`, ...lines, 'Take it out of the draft; Loxo does not publish files that hold secrets.'].join('\n');
}

function conflictMessage(fc: FilesContext, name: string, latest: number, base: number, dir: string): string {
  const head =
    base === 0
      ? `${name} was published as v${latest} while you drafted new shared files of that name.`
      : `${name} is at v${latest} now, but your draft was made from v${base}.`;
  return `${head} Your draft stays in ${shown(fc.root, dir)}. To redo your change on v${latest}, run ${fc.command} draft ${name} --restart (your draft is set aside, not deleted), make the change again, and publish.`;
}

function clearPending(root: string, name: string, record: DraftRecord): void {
  writeDraft(root, name, { base: record.base, startedAt: record.startedAt });
}

/**
 * `loxo publish <name>`: the draft becomes the next version. The files are
 * committed and pushed to a ref of their own first; the version exists once
 * the server registers it, which it does only if the draft's base is still
 * the latest. A push or registration cut short is finished by running the
 * same command again, which reuses the same commit and request id.
 */
export async function publishFiles(ctx: Context, name: string, options: PublishOptions): Promise<void> {
  const fc = await filesContext(ctx, 'publish', options.client ?? null);
  const dir = draftDir(fc.root, name);
  let record = readDraft(fc.root, name);
  if (!fs.existsSync(dir)) throw new CliError(`There is no draft of ${name} here. Start one with: ${fc.command} draft ${name}`);
  if (!record) throw new CliError(`Loxo has no record of the version ${shown(fc.root, dir)} came from. Run ${fc.command} draft ${name} to sort it out.`);

  const scanned = scanDraft(dir);
  if (scanned.length === 0) throw new CliError(`The draft of ${name} in ${shown(fc.root, dir)} is empty; put the files there first.`);
  const contents = scanned.map((file) => fs.readFileSync(file.absolute));
  const entries: FileEntry[] = scanned.map((file, i) => ({ path: file.path, size: contents[i]!.length, sha256: sha256(contents[i]!) }));
  const secrets = scanned.flatMap((file, i) => findSecrets(file.path, contents[i]!));
  if (secrets.length > 0) throw new CliError(secretsMessage(name, secrets));

  const latest = await lookUp(fc, name, null);
  if (record.pending && latest?.version.commit === record.pending.commit) {
    record = { base: latest.version.number, startedAt: record.startedAt };
    writeDraft(fc.root, name, record);
    if (sameFiles(entries, latest.version.files)) {
      ctx.out(`Published ${name} v${latest.version.number}: your earlier publish went through.`);
      return;
    }
    ctx.out(`Your earlier publish of ${name} went through as v${latest.version.number}; publishing your newer changes on top of it.`);
  }
  const latestNumber = latest?.resource.latestVersion ?? 0;
  if (!latest && record.base > 0) {
    throw new CliError(
      `This project has no shared files named ${name}, yet your draft was made from v${record.base} of them; it may belong to another project. To start over, run: ${fc.command} draft ${name} --restart`
    );
  }
  if (latestNumber !== record.base) {
    if (record.pending) clearPending(fc.root, name, record);
    throw new CliError(conflictMessage(fc, name, latestNumber, record.base, dir));
  }
  const base = record.base;
  if (latest) {
    const present = new Set(entries.map((entry) => entry.path));
    const missing = latest.version.files.filter((file) => !present.has(file.path)).map((file) => file.path);
    if (missing.length > 0 && !options.removeMissing) {
      throw new CliError(
        `These files of v${base} are not in the draft: ${missing.join(', ')}. Put them back in ${shown(fc.root, dir)}, or, if the new version should drop them, run publish again with --remove-missing.`
      );
    }
    if (sameFiles(entries, latest.version.files)) throw new CliError(`The draft is the same as v${base}; change something before publishing.`);
  } else if (!options.description) {
    throw new CliError(`New shared files need a description; add --description "<what these files are>"`);
  }

  const identity = {
    name,
    base,
    files: entries.map((entry) => [entry.path, entry.sha256]),
    note: options.note,
    description: options.description,
    inputs: options.inputs,
  };
  const digest = sha256(Buffer.from(JSON.stringify(identity)));
  let pending = record.pending?.digest === digest && (await hasCommit(fc.root, record.pending.commit)) ? record.pending : null;
  if (!pending) {
    const message = `${name} v${base + 1}\n${options.note ? `\n${options.note}\n` : ''}`;
    const author = { name: `${fc.connection.member.username} (Loxo)`, email: AUTHOR_EMAIL };
    const commit = await commitFiles(fc.root, scanned, message, author);
    if (!(await filesOfCommit(fc.root, commit, entries))) {
      throw new CliError('A file in the draft changed while it was being published; run the command again once nothing is writing to the draft.');
    }
    pending = { digest, requestId: randomUUID(), commit };
    writeDraft(fc.root, name, { ...record, pending });
  }

  const ref = sharedFilesRef(name, pending.commit);
  const remote = await projectRemote(fc.root, fc.connection.project.repository);
  try {
    await pushVersion(fc.root, remote, pending.commit, ref);
  } catch (error) {
    throw new CliError(
      `${(error as Error).message}\nShared files travel through github.com/${fc.connection.project.repository}, so this computer needs push access to it. ${GIT_ACCESS_HINT} Run the same command again once it has.`
    );
  }
  let reply: PublishReply;
  try {
    reply = await serverCall<PublishReply>(fc, 'POST', '/api/workspace/files/publish', {
      requestId: pending.requestId,
      name,
      baseVersion: base,
      commit: pending.commit,
      files: entries,
      note: options.note,
      description: options.description,
      inputs: options.inputs,
      branch: fc.branch,
    });
  } catch (error) {
    if (error instanceof ServerError && error.status >= 400 && error.status < 500) {
      // Refused, so the commit was never registered; its ref is only clutter. A reused id may have been registered.
      if (error.code !== 'request_id_reused') await deleteVersionRef(fc.root, remote, pending.commit, ref);
      clearPending(fc.root, name, record);
      if (error.code === 'version_conflict') {
        const current = Number(error.details.currentVersion);
        throw new CliError(conflictMessage(fc, name, Number.isSafeInteger(current) ? current : latestNumber, base, dir));
      }
      throw error;
    }
    throw new CliError(
      `${(error as Error).message}\nThe files are pushed but the version is not registered yet. Run the same command again to finish; nothing is lost.`
    );
  }
  const { version, recordedUse } = reply;
  writeDraft(fc.root, name, { base: version.number, startedAt: record.startedAt });
  ctx.out(`Published ${name} v${version.number}: ${plural(version.files.length, 'file')}, ${formatSize(version.totalSize)}.`);
  ctx.out(`Agents whose work uses an earlier version are told the next time Loxo updates them.`);
  if (recordedUse) {
    const purposes = recordedUse.purposes.length > 0 ? ` for ${recordedUse.purposes.join('; ')}` : '';
    ctx.out(
      `Your work on ${fc.branch} is still recorded as using v${recordedUse.version}${purposes}. If it relies on v${version.number} now, record that with loxo_record_use.`
    );
  }
  ctx.out(`Your draft in ${shown(fc.root, dir)} now starts from v${version.number}; keep it for the next version, or delete it.`);
}
