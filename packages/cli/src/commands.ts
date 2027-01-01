import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseGithubRepository } from '@swarmdev/shared';
import { api, callWhoami, normalizeServer, runHeaderHelper, ServerError } from './api';
import { applyClaudeCode, checkClaudeCode, claudeCodeConfigured, claudeCodeTrust, removeClaudeCode } from './claude-code';
import { applyCodex, checkCodex, codexConfigured, codexTrust, removeCodex } from './codex';
import {
  CLIENT_LABEL,
  CLIENT_NAMES,
  clientList,
  CliError,
  connectionsIn,
  emptyAdded,
  INSTALLED_SCRIPT,
  loxoHome,
  readState,
  samePath,
  writeState,
  type AddedConfig,
  type ClientName,
  type Context,
  type StoredConnection,
} from './context';
import { cleanUpFiles, LOXO_DIR_EXCLUDE } from './file-store';
import { readTextOrNull, writeFileAtomic } from './files';
import { mainCheckoutOf, remoteUrls, repoRoot } from './git';
import { HOOK_ERROR_LOG, sessionsDir } from './hook';
import { EXCLUDE_HEADER, excludeFromGit, loxoCommandLine } from './settings-files';
import { compareVersions, VERSION } from './version';

const DEFAULT_SERVER = 'http://localhost:4000';
const LOXO_DIR = '.loxo/';
const EXCLUDE_FILE_LABEL = '.git/info/exclude';

interface ConnectedProject {
  id: string;
  name: string;
  repository: string;
}

interface ConnectionInfo {
  id: string;
  client: ClientName;
  name: string | null;
  status: 'active' | 'paused' | 'revoked';
  lastActivityAt: string | null;
}

export async function checkoutRoot(ctx: Context, command: string): Promise<string> {
  const root = await repoRoot(ctx.cwd);
  if (!root) throw new CliError(`Run loxo ${command} inside the git repository your agent works in.`);
  return root;
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/** The command clients run for the token; it stays the same across Loxo upgrades. */
export function tokenHelperCommand(home: string, connectionId: string): string {
  return `${loxoCommandLine(path.join(home, INSTALLED_SCRIPT))} token ${connectionId}`;
}

const CLIENT_COMMANDS: Record<ClientName, string> = { 'claude-code': 'claude', codex: 'codex' };
const SEARCHED = 'on PATH or in ~/.local/bin';

export interface FoundClient {
  client: ClientName;
  file: string;
}

/**
 * Where each client's command is installed: on PATH, or where installers put
 * it without always adding the folder to PATH (~/.local/bin, and Claude
 * Code's older ~/.claude/local). An agent's shell often has a shorter PATH
 * than the person's terminal.
 */
export function findClients(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): FoundClient[] {
  const home = (platform === 'win32' ? env.USERPROFILE : env.HOME) || os.homedir();
  const onPath = (env.PATH ?? env.Path ?? '').split(path.delimiter).filter(Boolean);
  const found: FoundClient[] = [];
  for (const client of CLIENT_NAMES) {
    const dirs = [...onPath, path.join(home, '.local', 'bin'), ...(client === 'claude-code' ? [path.join(home, '.claude', 'local')] : [])];
    const base = CLIENT_COMMANDS[client];
    const names = platform === 'win32' ? [`${base}.exe`, `${base}.cmd`] : [base];
    const file = dirs.flatMap((dir) => names.map((name) => path.join(dir, name))).find((candidate) => fs.existsSync(candidate));
    if (file) found.push({ client, file });
  }
  return found;
}

/** The client to connect when --client is not given: the only one installed, said out loud. */
function chooseClient(ctx: Context): ClientName {
  const found = findClients(ctx.env);
  if (found.length > 1) {
    const where = found.map(({ client, file }) => `${CLIENT_LABEL[client]} at ${file}`).join(' and ');
    throw new CliError(`Found ${where}. Name the one to connect: add --client claude-code or --client codex.`);
  }
  const [only] = found;
  if (!only) throw new CliError(`Found neither Claude Code nor Codex ${SEARCHED}. Install one, or name it with --client claude-code or --client codex.`);
  const other: ClientName = only.client === 'codex' ? 'claude-code' : 'codex';
  ctx.out(
    `Connecting ${CLIENT_LABEL[only.client]}, found at ${only.file}. ${CLIENT_LABEL[other]} was not found; to connect it instead, add --client ${other}.`
  );
  return only.client;
}

async function assertRemoteMatches(root: string, project: ConnectedProject): Promise<void> {
  const remotes = await remoteUrls(root);
  const wanted = parseGithubRepository(project.repository)?.key;
  if (remotes.some((url) => parseGithubRepository(url)?.key === wanted)) return;
  const found = remotes.length > 0 ? `its remotes point to ${remotes.join(', ')}` : 'it has no git remote';
  throw new CliError(
    `Project "${project.name}" is for github.com/${project.repository}, but ${found}. Run loxo connect in a checkout of that repository.`
  );
}

/** The version a bundle was built as, from the line after its shebang. */
export function bundleVersion(text: string): string | null {
  return /^\/\/ loxo (\d+(?:\.\d+)*)/m.exec(text.slice(0, 200))?.[1] ?? null;
}

/**
 * Copies the running bundle into the Loxo home, where hooks and the token
 * helper run it, unless a newer loxo installed its own there: every
 * repository connected on this computer runs that one copy. Returns its path.
 */
function installScript(ctx: Context, home: string): string {
  if (!ctx.scriptPath) throw new CliError('Run the built loxo bundle; connect installs a copy of it.');
  const target = path.join(home, INSTALLED_SCRIPT);
  if (samePath(ctx.scriptPath, target)) return target;
  const bundle = fs.readFileSync(ctx.scriptPath);
  const installed = fs.existsSync(target) ? fs.readFileSync(target) : null;
  if (installed?.equals(bundle)) return target;
  const installedVersion = installed ? bundleVersion(installed.toString('utf8')) : null;
  if (installedVersion && compareVersions(installedVersion, VERSION) > 0) return target;
  writeFileAtomic(target, bundle);
  return target;
}

function describeAge(iso: string | null): string {
  if (!iso) return 'no activity yet';
  const minutes = Math.floor((Date.now() - new Date(iso).getTime()) / 60_000);
  if (minutes < 1) return 'last activity less than a minute ago';
  if (minutes < 120) return `last activity ${minutes} minute${minutes === 1 ? '' : 's'} ago`;
  return `last activity ${Math.floor(minutes / 60)} hours ago`;
}

async function revokeQuietly(ctx: Context, connection: StoredConnection): Promise<void> {
  try {
    await api(connection.server, 'POST', '/api/workspace/connection/revoke', { token: connection.token });
  } catch (error) {
    if (error instanceof ServerError && error.status === 401) return;
    ctx.err(`Could not revoke connection ${connection.id} on the server (${(error as Error).message}). Revoke it on the web.`);
  }
}

export interface ConnectOptions {
  code: string;
  server?: string;
  client?: ClientName;
  name?: string;
}

function applyClient(client: ClientName, root: string, mcpUrl: string, helper: string, script: string, added: AddedConfig): Promise<string[]> {
  return client === 'codex'
    ? applyCodex(root, { url: mcpUrl, headersHelper: helper }, script, added)
    : applyClaudeCode(root, { url: mcpUrl, headersHelper: helper }, script, added);
}

/** Takes out Loxo's settings; returns the files left because they hold the person's own settings. */
function removeClient(client: ClientName, root: string, added: AddedConfig): Promise<string[]> {
  return client === 'codex' ? removeCodex(root, added) : removeClaudeCode(root, added);
}

/** What `loxo status` and connect say about Codex in a git worktree, whose hooks Codex never loads. */
export function worktreeWarning(mainCheckout: string): string {
  return `This checkout is a git worktree of ${mainCheckout}, and Codex reads a project's hooks only from the main checkout, so Loxo's hooks would never run here. Run Codex in the main checkout and connect it there, or use a separate clone instead of a worktree.`;
}

function clientTrust(client: ClientName, root: string, env: NodeJS.ProcessEnv): 'trusted' | 'untrusted' | 'unknown' {
  return client === 'codex' ? codexTrust(root, env) : claudeCodeTrust(root, env);
}

const TRUST_ADVICE: Record<ClientName, string> = {
  'claude-code':
    'Claude Code has not trusted this folder yet, so it does not run the Loxo token helper and the Loxo tools cannot connect. Start Claude Code here once and accept the trust prompt.',
  codex: 'Codex has not trusted this folder yet, so it ignores the .codex settings. Start Codex here once and trust the folder.',
};

const START_ADVICE: Record<ClientName, string> = {
  'claude-code': 'Start a new Claude Code session here to pick up the Loxo tools and hooks.',
  codex:
    'Start a new Codex session here. Codex runs new hooks only after you approve them: when it says hooks need review, trust the Loxo hooks.',
};

export async function connect(ctx: Context, options: ConnectOptions): Promise<void> {
  const root = await checkoutRoot(ctx, 'connect');
  const home = loxoHome(ctx);
  const state = readState(home);
  const server = normalizeServer(options.server ?? ctx.env.LOXO_SERVER ?? DEFAULT_SERVER);
  const client = options.client ?? chooseClient(ctx);
  if (options.client && !findClients(ctx.env).some((found) => found.client === client)) {
    ctx.out(`Note: ${CLIENT_LABEL[client]} was not found ${SEARCHED}; make sure it is installed on this computer.`);
  }
  // Before the code is redeemed, so a refusal leaves it usable.
  if (client === 'codex') {
    const main = await mainCheckoutOf(root);
    if (main) throw new CliError(worktreeWarning(main));
  }
  await (client === 'codex' ? checkCodex(root) : checkClaudeCode(root));

  const code = options.code.trim();
  const codeHash = sha256(code);
  const previous = connectionsIn(state, root).find((c) => c.client === client);
  let connection: StoredConnection;
  if (previous && previous.codeHash === codeHash && previous.server === server) {
    connection = previous;
    ctx.out(`Already connected with this code. Checking the setup...`);
  } else {
    const preview = await api<{ project: ConnectedProject }>(server, 'POST', '/api/workspace/connect/preview', {
      body: { code },
    });
    await assertRemoteMatches(root, preview.project);
    const redeemed = await api<{
      token: string;
      connection: ConnectionInfo;
      project: ConnectedProject;
      member: { username: string };
      mcpPath: string;
    }>(server, 'POST', '/api/workspace/connect', { body: { code, client, name: options.name } });
    if (previous) await revokeQuietly(ctx, previous);
    connection = {
      id: redeemed.connection.id,
      server,
      mcpUrl: `${server}${redeemed.mcpPath}`,
      token: redeemed.token,
      codeHash,
      client,
      repoRoot: root,
      project: redeemed.project,
      member: { username: redeemed.member.username },
      paused: false,
      connectedAt: new Date().toISOString(),
      added: previous?.added ?? emptyAdded(),
    };
    state.connections = [...state.connections.filter((c) => c !== previous), connection];
    writeState(home, state);
  }

  const script = installScript(ctx, home);
  const helper = tokenHelperCommand(home, connection.id);
  const changed = await applyClient(client, root, connection.mcpUrl, helper, script, connection.added);
  // Shared files live in .loxo; it must never be committed.
  if (await excludeFromGit(root, [LOXO_DIR], connection.added) && !changed.includes(EXCLUDE_FILE_LABEL)) changed.push(EXCLUDE_FILE_LABEL);
  writeState(home, state);

  const who = await callWhoami(connection.mcpUrl, await runHeaderHelper(helper, root, ctx.env));
  ctx.out(
    `Connected ${who.owner.username}'s ${CLIENT_LABEL[client]} to "${who.project.name}" (github.com/${who.project.repository}).`
  );
  ctx.out(changed.length > 0 ? `Updated ${changed.join(', ')}; none of them is committed.` : 'Settings were already in place.');
  if (clientTrust(client, root, ctx.env) !== 'trusted') ctx.out(TRUST_ADVICE[client]);
  ctx.out(START_ADVICE[client]);
}

interface HookActivity {
  sessions: number;
  lastEventAt: string | null;
}

/** The last line of the hook error log when it is from the past day. */
function recentHookError(home: string): string | null {
  const file = path.join(home, HOOK_ERROR_LOG);
  try {
    if (Date.now() - fs.statSync(file).mtimeMs > 24 * 60 * 60 * 1000) return null;
  } catch {
    return null;
  }
  const lines = (readTextOrNull(file) ?? '').trim().split(/\r?\n/);
  return lines.at(-1) || null;
}

export async function status(ctx: Context): Promise<void> {
  const root = await checkoutRoot(ctx, 'status');
  const home = loxoHome(ctx);
  const state = readState(home);
  const connections = connectionsIn(state, root);
  if (connections.length === 0) {
    ctx.out('Loxo is not connected in this repository. Run loxo connect <code> with a code from the project page.');
    return;
  }
  const worktreeOf = await mainCheckoutOf(root);
  for (const stored of connections) {
    ctx.out(`${CLIENT_LABEL[stored.client]} agent of ${stored.member.username}, project "${stored.project.name}" (github.com/${stored.project.repository})`);
    ctx.out(`  Server: ${stored.server}`);
    let hooks: HookActivity | null = null;
    try {
      const reply = await api<{ connection: ConnectionInfo; hooks?: HookActivity }>(
        stored.server,
        'GET',
        '/api/workspace/connection',
        { token: stored.token }
      );
      ctx.out(`  Status: ${reply.connection.status}, ${describeAge(reply.connection.lastActivityAt)}`);
      hooks = reply.hooks ?? null;
    } catch (error) {
      if (error instanceof ServerError && error.code === 'connection_revoked') {
        if (!stored.revokedAt) {
          stored.revokedAt = new Date().toISOString();
          writeState(home, state);
        }
        const others = connections.filter((connection) => connection !== stored);
        ctx.out(
          others.length > 0
            ? `  Status: revoked on the web. Remove it with loxo disconnect --client ${stored.client}; ${clientList(others)} stays connected.`
            : '  Status: revoked on the web. Run loxo disconnect, then connect again with a new code.'
        );
        continue;
      }
      ctx.out(`  Status: unknown (${(error as Error).message})`);
    }
    if (stored.paused) ctx.out('  Paused on this computer: nothing is sent or received.');
    if (stored.client === 'codex' && worktreeOf) {
      ctx.out(`  ${worktreeWarning(worktreeOf)} Remove it here with loxo disconnect --client codex.`);
      continue;
    }
    const configured = stored.client === 'codex' ? codexConfigured(root) : claudeCodeConfigured(root);
    const label = CLIENT_LABEL[stored.client];
    if (!configured) {
      ctx.out(`  Loxo's ${label} settings are missing here; run loxo connect again to restore them.`);
    } else if (clientTrust(stored.client, root, ctx.env) === 'untrusted') {
      ctx.out(`  ${TRUST_ADVICE[stored.client]}`);
    } else if (hooks && hooks.sessions === 0) {
      ctx.out(
        stored.client === 'codex'
          ? '  No hook events have reached Loxo yet. Start a Codex session here and trust the Loxo hooks when it asks (or with /hooks).'
          : '  No hook events have reached Loxo yet. Start a new Claude Code session here, and accept the trust prompt if it asks.'
      );
    }
  }
  ctx.out(`Agents run loxo here as: ${loxoCommandLine(path.join(home, INSTALLED_SCRIPT))}`);
  const problem = recentHookError(home);
  if (problem) ctx.out(`Last hook problem: ${problem}\n  More in ${path.join(home, HOOK_ERROR_LOG)}`);
}

export async function pause(ctx: Context): Promise<void> {
  const root = await checkoutRoot(ctx, 'pause');
  const home = loxoHome(ctx);
  const state = readState(home);
  const connections = connectionsIn(state, root);
  if (connections.length === 0) throw new CliError('Loxo is not connected in this repository.');
  for (const stored of connections) {
    // This computer goes quiet first, whatever the server says.
    stored.paused = true;
    writeState(home, state);
    try {
      await api(stored.server, 'POST', '/api/workspace/connection/pause', { token: stored.token });
    } catch (error) {
      ctx.err(`The server did not record it (${(error as Error).message}); this computer is paused anyway.`);
    }
  }
  ctx.out('Paused. Loxo records nothing from this repository and sends nothing into its sessions until you run loxo resume.');
}

const RESUME_POLL_MS = 2_000;
const RESUME_WAIT_MS = 10 * 60_000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Turns a connection back on from this computer. The server takes that only
 * from the owner on the web, so a paused connection gets the page to do it
 * on; a person at the terminal is then waited for, an agent's tool is not.
 */
async function resumeConnection(ctx: Context, stored: StoredConnection, label: string): Promise<void> {
  const resumeHere = () => api(stored.server, 'POST', '/api/workspace/connection/resume', { token: stored.token });
  const stays = 'This computer stays paused.';
  try {
    await resumeHere();
    return;
  } catch (error) {
    if (!(error instanceof ServerError) || error.code !== 'resume_on_web') throw new CliError(`${(error as Error).message}. ${stays}`);
    const url = typeof error.details.url === 'string' ? error.details.url : null;
    ctx.out(`Only you can resume Loxo for this repository${label}. Open this page and click Resume:`);
    ctx.out(`  ${url ?? `the Connections page of project "${stored.project.name}"`}`);
  }
  if (!ctx.interactive) {
    throw new CliError("Not waiting, because this isn't an interactive terminal. Run loxo resume again after you click Resume.");
  }
  ctx.out('Waiting for you to click Resume... (Ctrl+C to stop)');
  for (let waited = 0; waited < RESUME_WAIT_MS; waited += RESUME_POLL_MS) {
    await (ctx.sleep ?? sleep)(RESUME_POLL_MS);
    let status: string;
    try {
      status = (await api<{ connection: ConnectionInfo }>(stored.server, 'GET', '/api/workspace/connection', { token: stored.token }))
        .connection.status;
    } catch (error) {
      if (error instanceof ServerError) throw new CliError(`${error.message}. ${stays}`);
      // The server was briefly out of reach; keep waiting.
      continue;
    }
    if (status === 'active') {
      try {
        await resumeHere();
      } catch (error) {
        throw new CliError(`${(error as Error).message}. ${stays}`);
      }
      return;
    }
  }
  throw new CliError('Stopped waiting after 10 minutes. Run loxo resume again after you click Resume.');
}

export async function resume(ctx: Context): Promise<void> {
  const root = await checkoutRoot(ctx, 'resume');
  const home = loxoHome(ctx);
  const state = readState(home);
  const connections = connectionsIn(state, root);
  if (connections.length === 0) throw new CliError('Loxo is not connected in this repository.');
  for (const stored of connections) {
    await resumeConnection(ctx, stored, connections.length > 1 ? ` (${CLIENT_LABEL[stored.client]})` : '');
    stored.paused = false;
    writeState(home, state);
  }
  ctx.out('Resumed. Loxo is sharing again.');
}

/**
 * The info/exclude lines all connections in a checkout rely on: .loxo/ and
 * the header above Loxo's lines. A connection that stays takes them over, so
 * the last disconnect removes them; drafts left behind keep them in place.
 */
function keepSharedLines(leaving: StoredConnection, heir: StoredConnection | null, keepsDrafts: boolean): void {
  if (!heir && !keepsDrafts) return;
  const shared = [LOXO_DIR_EXCLUDE, EXCLUDE_HEADER];
  const moving = leaving.added.excludeLines.filter((line) => shared.includes(line));
  leaving.added.excludeLines = leaving.added.excludeLines.filter((line) => !shared.includes(line));
  if (!heir) return;
  heir.added.excludeLines.push(...moving.filter((line) => !heir.added.excludeLines.includes(line)));
  heir.added.excludeFileCreated ||= leaving.added.excludeFileCreated;
  leaving.added.excludeFileCreated = false;
}

function removeIfEmpty(dir: string): void {
  if (fs.existsSync(dir) && fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
}

export async function disconnect(ctx: Context, options: { client?: ClientName } = {}): Promise<void> {
  const root = await checkoutRoot(ctx, 'disconnect');
  const home = loxoHome(ctx);
  const state = readState(home);
  const here = connectionsIn(state, root);
  if (here.length === 0) {
    ctx.out('Loxo is not connected in this repository; nothing to remove.');
    return;
  }
  const leaving = options.client ? here.filter((connection) => connection.client === options.client) : here;
  if (leaving.length === 0) {
    throw new CliError(`No ${CLIENT_LABEL[options.client!]} agent is connected in this repository; ${clientList(here)} is.`);
  }
  const staying = here.filter((connection) => !leaving.includes(connection));
  // Shared files stay while another agent here uses them; drafts may hold unpublished work.
  const keepsDrafts = staying.length === 0 && cleanUpFiles(root);
  const kept: string[] = [];
  for (const stored of leaving) {
    await revokeQuietly(ctx, stored);
    keepSharedLines(stored, staying[0] ?? null, keepsDrafts);
    kept.push(...(await removeClient(stored.client, root, stored.added)));
    fs.rmSync(sessionsDir(home, stored.id), { recursive: true, force: true });
    state.connections = state.connections.filter((connection) => connection !== stored);
    writeState(home, state);
  }
  if (state.connections.length === 0) {
    const script = path.join(home, INSTALLED_SCRIPT);
    fs.rmSync(script, { force: true });
    removeIfEmpty(path.dirname(script));
    removeIfEmpty(path.join(home, 'sessions'));
  }
  ctx.out(
    leaving.length === 1
      ? `Disconnected ${CLIENT_LABEL[leaving[0]!.client]}. Its connection is revoked and its Loxo settings are removed from this repository.`
      : `Disconnected ${clientList(leaving)}. Their connections are revoked and Loxo's settings are removed from this repository.`
  );
  if (staying.length > 0) ctx.out(`${clientList(staying)} stays connected here.`);
  if (kept.length > 0) {
    const one = kept.length === 1;
    ctx.out(`Kept ${kept.join(' and ')}: ${one ? 'it holds' : 'they hold'} settings of your own, and git keeps ignoring ${one ? 'it' : 'them'}.`);
  }
  if (keepsDrafts) ctx.out('Your shared-file drafts stay in .loxo/files, which git keeps ignoring; delete the folder when you no longer need them.');
}

/** Prints the Authorization header for a client's MCP request; clients run it through the settings connect wrote. */
export function token(ctx: Context, connectionId: string): void {
  const stored = readState(loxoHome(ctx)).connections.find((c) => c.id === connectionId);
  if (!stored) throw new CliError(`No Loxo connection ${connectionId} on this computer; run loxo connect again.`);
  ctx.out(JSON.stringify({ Authorization: `Bearer ${stored.token}` }));
}
