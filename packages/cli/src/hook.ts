import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { inLoxoFolder, LOXO_COMMAND_TOKEN } from '@swarmdev/shared';
import { claudeCodeTrust } from './claude-code';
import { INSTALLED_SCRIPT, loxoHome, readState, type ClientName, type Context, type State, type StoredConnection } from './context';
import { readTextOrNull, writeFileAtomic } from './files';
import { git } from './git';
import { HOOK_CLIENTS, hookOutput, parseClientEvent, type ClientEvent, type HookEventName, type ToolPath } from './hook-clients';
import { loxoCommandLine } from './settings-files';

/**
 * `loxo hook <event> --client <client>`: what a client's hook runs. It reports
 * the event to the server and prints what comes back in the client's format.
 * It never fails the client's action: any error goes to the hook error log,
 * and the hook exits 0 without output.
 *
 * Each session has a small state file: how far the main agent has been told
 * (cursor), the decisions each context was given, whether the context has a
 * briefing, when the last reminder went out, and the files changed in it. The
 * state moves only after the output is written, so a delivery cut short is
 * repeated rather than lost. A lock file serializes the hooks of one session,
 * which a client may run in parallel.
 */

export const HOOK_ERROR_LOG = 'hook-errors.log';
export const DETACHED_BRANCH = '(detached)';
export const REMINDER_INTERVAL_MS = 15_000;

const SERVER_EVENTS: Readonly<Record<HookEventName, string>> = {
  'session-start': 'session_start',
  prompt: 'prompt',
  tool: 'tool',
  permission: 'permission',
  stop: 'stop',
  'session-end': 'session_end',
};
const START_SOURCES = ['startup', 'resume', 'clear', 'compact', 'fork'];

const REQUEST_TIMEOUT_MS = 2_000;
/** Clients give SessionEnd hooks one to two seconds in all. */
const SESSION_END_TIMEOUT_MS = 800;
const LOCK_WAIT_MS = 4_000;
const LOCK_STALE_MS = 10_000;
const STATE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const ERROR_LOG_MAX_BYTES = 256 * 1024;
const MAX_EDITED = 500;
const MAX_GIVEN = 1000;
const MAX_REQUEST_PATHS = 200;

interface MainState {
  cursor: number | null;
  given: number[];
  briefed: boolean;
  lastReminderAt: number;
  /** Files changed in this context by the agent or its subagents. */
  edited: string[];
}

interface SessionState {
  version: 1;
  main: MainState;
  /** Subagents by agent id; each has only the decisions it was given. */
  agents: Record<string, { given: number[] }>;
}

export interface HookReply {
  context: string | null;
  through: number | null;
  given: number[];
  briefing: boolean;
  reminder: boolean;
  block: string | null;
}

const NO_REPLY: HookReply = { context: null, through: null, given: [], briefing: false, reminder: false, block: null };

function freshState(): SessionState {
  return { version: 1, main: { cursor: null, given: [], briefed: false, lastReminderAt: 0, edited: [] }, agents: {} };
}

function numbers(value: unknown): number[] {
  return Array.isArray(value) ? value.filter((n): n is number => Number.isInteger(n) && n > 0) : [];
}

function readSessionState(file: string): SessionState {
  try {
    const parsed = JSON.parse(readTextOrNull(file) ?? '') as Partial<SessionState>;
    if (parsed.version !== 1 || !parsed.main) return freshState();
    const main = parsed.main;
    const agents: SessionState['agents'] = {};
    for (const [id, agent] of Object.entries(parsed.agents ?? {})) agents[id] = { given: numbers(agent?.given) };
    return {
      version: 1,
      main: {
        cursor: Number.isInteger(main.cursor) ? main.cursor : null,
        given: numbers(main.given),
        briefed: main.briefed === true,
        lastReminderAt: typeof main.lastReminderAt === 'number' ? main.lastReminderAt : 0,
        edited: Array.isArray(main.edited) ? main.edited.filter((p): p is string => typeof p === 'string') : [],
      },
      agents,
    };
  } catch {
    // Missing or unreadable: the context starts over, which repeats deliveries rather than losing them.
    return freshState();
  }
}

function merged<T>(current: T[], added: T[], max: number): T[] {
  return [...new Set([...current, ...added])].slice(-max);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Runs `fn` holding the session's lock. A lock left by a crashed hook is taken
 * over once stale; when the lock stays busy, `fn` runs anyway, which can only
 * repeat a delivery.
 */
async function withLock<T>(file: string, fn: () => Promise<T>): Promise<T> {
  const lock = `${file}.lock`;
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  const deadline = Date.now() + LOCK_WAIT_MS;
  let held = false;
  for (;;) {
    try {
      fs.writeFileSync(lock, String(process.pid), { flag: 'wx' });
      held = true;
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') break;
    }
    try {
      if (Date.now() - fs.statSync(lock).mtimeMs > LOCK_STALE_MS) {
        fs.rmSync(lock, { force: true });
        continue;
      }
    } catch {
      continue;
    }
    if (Date.now() >= deadline) break;
    await sleep(20 + Math.random() * 30);
  }
  try {
    return await fn();
  } finally {
    if (held) fs.rmSync(lock, { force: true });
  }
}

/** The stored connection whose checkout contains `dir`; the deepest one when checkouts nest. */
export function connectionFor(state: State, dir: string, client: ClientName): StoredConnection | null {
  let found: StoredConnection | null = null;
  for (const connection of state.connections) {
    if (connection.client !== client || repoRelative(connection.repoRoot, dir) === null) continue;
    if (!found || connection.repoRoot.length > found.repoRoot.length) found = connection;
  }
  return found;
}

/**
 * `file` relative to the checkout at `root` with forward slashes, '' for the
 * root itself, or null when it lies outside, on another drive, or in .git.
 */
export function repoRelative(root: string, file: string, cwd = root): string | null {
  const relative = path.relative(root, path.resolve(cwd, file));
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return null;
  const posix = relative.split(path.sep).join('/');
  const lower = posix.toLowerCase();
  return lower === '.git' || lower.startsWith('.git/') ? null : posix;
}

/**
 * The files a tool call touched, relative to the checkout, as the server takes
 * them. Files outside the checkout are dropped, and so are Loxo's own drafts and
 * fetched versions under .loxo/, which are not changes to the project.
 */
export function reportedPaths(root: string, cwd: string, touched: readonly ToolPath[]): Array<{ path: string; action: ToolPath['action'] }> {
  const kept: Array<{ path: string; action: ToolPath['action'] }> = [];
  for (const entry of touched) {
    const relative = repoRelative(root, entry.path, cwd);
    if (relative && !inLoxoFolder(relative)) kept.push({ path: relative, action: entry.action });
  }
  return kept.slice(0, MAX_REQUEST_PATHS);
}

/** The checked-out branch read from HEAD, or "(detached)". Reads files only; no git process. */
export function currentBranch(root: string): string {
  try {
    let gitDir = path.join(root, '.git');
    if (fs.statSync(gitDir).isFile()) {
      const pointer = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(gitDir, 'utf8'));
      if (!pointer) return DETACHED_BRANCH;
      gitDir = path.resolve(root, pointer[1]!.trim());
    }
    const head = fs.readFileSync(path.join(gitDir, 'HEAD'), 'utf8').trim();
    const ref = /^ref:\s*refs\/heads\/(.+)$/.exec(head);
    return ref?.[1] || DETACHED_BRANCH;
  } catch {
    return DETACHED_BRANCH;
  }
}

async function headCommit(root: string): Promise<string | null> {
  try {
    const result = await git(root, ['rev-parse', '--verify', '-q', 'HEAD']);
    return result.code === 0 ? result.stdout.trim() || null : null;
  } catch {
    // The commit only annotates the event; the hook goes on without it.
    return null;
  }
}

/** Where the hooks keep a connection's session state; disconnect removes it with the connection. */
export function sessionsDir(home: string, connectionId: string): string {
  return path.join(home, 'sessions', connectionId);
}

function sessionStateFile(home: string, connectionId: string, sessionId: string): string {
  const name = createHash('sha256').update(sessionId).digest('hex').slice(0, 32);
  return path.join(sessionsDir(home, connectionId), `${name}.json`);
}

/** Drops state files of sessions idle for a week, and leftovers of crashed hooks. */
function pruneSessions(dir: string): void {
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return;
  }
  const now = Date.now();
  for (const name of names) {
    const file = path.join(dir, name);
    try {
      const age = now - fs.statSync(file).mtimeMs;
      if ((name.endsWith('.json') && age > STATE_MAX_AGE_MS) || (name.endsWith('.tmp') && age > LOCK_STALE_MS)) {
        fs.rmSync(file, { force: true });
      }
    } catch {
      // Removed by another hook meanwhile.
    }
  }
}

function parseReply(value: unknown): HookReply {
  const body = (value ?? {}) as Partial<Record<keyof HookReply, unknown>>;
  const text = (field: unknown) => (typeof field === 'string' && field !== '' ? field : null);
  return {
    context: text(body.context),
    through: Number.isInteger(body.through) ? (body.through as number) : null,
    given: numbers(body.given),
    briefing: body.briefing === true,
    reminder: body.reminder === true,
    block: text(body.block),
  };
}

async function send(connection: StoredConnection, body: Record<string, unknown>, timeoutMs: number): Promise<HookReply> {
  const res = await fetch(`${connection.server}/api/workspace/hook`, {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json', Authorization: `Bearer ${connection.token}` },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  if (!res.ok) {
    let code = `http_${res.status}`;
    try {
      code = (JSON.parse(text) as { code?: string }).code ?? code;
    } catch {
      // Not JSON; the status says enough.
    }
    // Paused on the web: Loxo records nothing and has nothing to say.
    if (code === 'connection_paused') return NO_REPLY;
    throw new Error(`the server answered ${res.status} (${code})`);
  }
  return parseReply(JSON.parse(text));
}

function logHookError(home: string, event: string, error: unknown): void {
  try {
    const file = path.join(home, HOOK_ERROR_LOG);
    try {
      if (fs.statSync(file).size > ERROR_LOG_MAX_BYTES) fs.renameSync(file, `${file}.1`);
    } catch {
      // No log yet.
    }
    fs.mkdirSync(home, { recursive: true });
    const message = error instanceof Error ? error.message : String(error);
    fs.appendFileSync(file, `${new Date().toISOString()} ${event}: ${message.replace(/\s+/g, ' ')}\n`);
  } catch {
    // Nowhere left to report it; the client's action goes on regardless.
  }
}

/**
 * The reply with the server's placeholder for the loxo command replaced by
 * the command line this computer's allow rules match; only this computer
 * knows where loxo is installed.
 */
export function withLocalCommand(reply: HookReply, home: string): HookReply {
  if (!reply.context?.includes(LOXO_COMMAND_TOKEN) && !reply.block?.includes(LOXO_COMMAND_TOKEN)) return reply;
  const command = loxoCommandLine(path.join(home, INSTALLED_SCRIPT));
  const put = (text: string | null) => (text === null ? null : text.split(LOXO_COMMAND_TOKEN).join(command));
  return { ...reply, context: put(reply.context), block: put(reply.block) };
}

async function print(ctx: Context, text: string): Promise<void> {
  if (ctx.write) await ctx.write(`${text}\n`);
  else ctx.out(text);
}

interface Invocation {
  ctx: Context;
  home: string;
  event: HookEventName;
  client: ClientName;
  input: ClientEvent;
  connection: StoredConnection;
  /** The folder the client runs the session in. */
  dir: string;
}

/**
 * Added to the start of a Claude Code session in a folder Claude Code has not
 * trusted. Hooks still run there, as in non-interactive sessions, but the
 * header helper does not, so the tools fail with a misleading OAuth error.
 */
export const UNTRUSTED_FOLDER_NOTE =
  "Loxo: the loxo tools will fail in this session. Claude Code has not trusted this folder, so it does not run the helper that adds Loxo's token to their requests, and they report an authorization or client registration error instead. Ask your user to start claude in this folder once and accept the trust prompt. Briefings like this one arrive either way.";

async function deliver({ ctx, home, event, client, input, connection, dir }: Invocation): Promise<void> {
  const root = connection.repoRoot;
  const base = {
    event: SERVER_EVENTS[event],
    session: { id: input.sessionId, agentId: input.agentId, agentType: input.agentType },
    branch: currentBranch(root),
  };
  if (event === 'permission') {
    await send(connection, base, REQUEST_TIMEOUT_MS);
    return;
  }
  const stateFile = sessionStateFile(home, connection.id, input.sessionId);
  if (event === 'session-end') {
    try {
      await send(connection, { ...base, reason: input.reason }, SESSION_END_TIMEOUT_MS);
    } finally {
      fs.rmSync(stateFile, { force: true });
    }
    return;
  }
  if (event === 'session-start') pruneSessions(path.dirname(stateFile));

  await withLock(stateFile, async () => {
    // Every start begins a new context: after compaction or /clear the agent no longer holds what it was given.
    const state = event === 'session-start' ? freshState() : readSessionState(stateFile);
    const subagent = input.agentId !== null;
    const agentState = subagent ? (state.agents[input.agentId!] ??= { given: [] }) : state.main;
    const cwd = input.cwd ?? root;
    const paths = reportedPaths(root, cwd, event === 'tool' ? HOOK_CLIENTS[client].toolPaths(input, cwd) : []);
    const edits = paths.filter((entry) => entry.action === 'edit').map((entry) => entry.path);
    state.main.edited = merged(state.main.edited, edits, MAX_EDITED);

    const now = Date.now();
    const talks = !subagent && (event === 'prompt' || event === 'tool');
    const body: Record<string, unknown> = {
      ...base,
      cursor: subagent ? null : state.main.cursor,
      given: agentState.given.slice(-MAX_GIVEN),
    };
    if (event === 'session-start') body.source = START_SOURCES.includes(input.source ?? '') ? input.source : 'startup';
    if (event === 'session-start' || event === 'stop') body.commit = await headCommit(root);
    if (paths.length > 0) body.paths = paths;
    if (event === 'stop' && !subagent) {
      body.edited = state.main.edited.slice(-MAX_REQUEST_PATHS);
      body.stopHookActive = input.stopHookActive;
    }
    if (talks) {
      body.wants = {
        briefing: !state.main.briefed,
        changes:
          state.main.cursor !== null && (event === 'prompt' || now - state.main.lastReminderAt >= REMINDER_INTERVAL_MS),
      };
    }

    let failure: unknown = null;
    try {
      let reply = withLocalCommand(await send(connection, body, REQUEST_TIMEOUT_MS), home);
      if (event === 'session-start' && client === 'claude-code' && claudeCodeTrust(dir, ctx.env) === 'untrusted') {
        reply = { ...reply, context: reply.context ? `${reply.context}\n\n${UNTRUSTED_FOLDER_NOTE}` : UNTRUSTED_FOLDER_NOTE };
      }
      const output = hookOutput(event, reply);
      if (output) await print(ctx, output);
      if (!subagent && reply.through !== null) state.main.cursor = reply.through;
      agentState.given = merged(agentState.given, reply.given, MAX_GIVEN);
      if (reply.briefing) state.main.briefed = true;
      if (reply.reminder) state.main.lastReminderAt = now;
    } catch (error) {
      failure = error;
    }
    writeFileAtomic(stateFile, `${JSON.stringify(state)}\n`, { mode: 0o600 });
    if (failure) throw failure;
  });
}

/** Runs one hook. Always completes normally; failures are logged, not reported to the client. */
export async function runHook(ctx: Context, event: string, client: string): Promise<void> {
  const home = loxoHome(ctx);
  try {
    if (!(event in SERVER_EVENTS)) throw new Error(`unknown hook event ${event}`);
    if (!(client in HOOK_CLIENTS)) throw new Error(`unknown client ${client}`);
    const input = parseClientEvent((await ctx.readInput?.()) ?? '');
    if (!input) throw new Error('the client sent no session id on stdin');
    // Loxo's own tools: their effects already reach the server directly.
    if (event === 'tool' && input.toolName?.startsWith('mcp__loxo__')) return;
    const typed = client as ClientName;
    const dir = HOOK_CLIENTS[typed].projectDir(input, ctx.env) ?? ctx.cwd;
    const connection = connectionFor(readState(home), dir, typed);
    if (!connection || connection.paused || connection.revokedAt) return;
    await deliver({ ctx, home, event: event as HookEventName, client: typed, input, connection, dir });
  } catch (error) {
    logHookError(home, event, error);
  }
}
