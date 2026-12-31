import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { writeFileAtomic } from './files';

/** Everything a command reads from its surroundings, so tests can run commands in-process. */
export interface Context {
  cwd: string;
  env: NodeJS.ProcessEnv;
  /** The running bundle; `connect` installs a copy of it. Null when running from source. */
  scriptPath: string | null;
  out: (line: string) => void;
  err: (line: string) => void;
  /** All of stdin; hooks read the client's event from it. */
  readInput?: () => Promise<string>;
  /** Writes to stdout and resolves once the text is handed to the OS. */
  write?: (text: string) => Promise<void>;
  /** Whether a person is at the terminal; a command never waits for anyone otherwise. */
  interactive?: boolean;
  /** Waits between checks; tests make it instant. */
  sleep?: (ms: number) => Promise<void>;
}

/** A failure to report to the person and exit with status 1. */
export class CliError extends Error {
  override name = 'CliError';
}

export const STATE_FILE = 'connections.json';
export const INSTALLED_SCRIPT = path.join('bin', 'loxo.mjs');

/**
 * Where Loxo keeps tokens and the installed script: LOXO_HOME, else the home
 * the running script was installed into, else ~/.loxo. The installed copy finds
 * its own home, so the commands written into client settings need no flags.
 */
export function loxoHome(ctx: Pick<Context, 'env' | 'scriptPath'>): string {
  if (ctx.env.LOXO_HOME) return path.resolve(ctx.env.LOXO_HOME);
  if (ctx.scriptPath) {
    const binDir = path.dirname(ctx.scriptPath);
    const home = path.dirname(binDir);
    if (path.basename(binDir) === 'bin' && fs.existsSync(path.join(home, STATE_FILE))) return home;
  }
  return path.join(os.homedir(), '.loxo');
}

/** Lines Loxo added to a checkout, so `disconnect` removes exactly those. */
export interface AddedConfig {
  /** Repository-relative files Loxo created. */
  files: string[];
  /** Repository-relative directories Loxo created. */
  dirs: string[];
  /**
   * Settings keys Loxo created in files the person already had, as
   * `file#dotted.key`, so disconnect removes them once they are empty and
   * keeps empty ones the person wrote.
   */
  keys: string[];
  /** Lines appended to the repository's info/exclude. */
  excludeLines: string[];
  /** Whether Loxo created the info/exclude file itself. */
  excludeFileCreated: boolean;
}

export function emptyAdded(): AddedConfig {
  return { files: [], dirs: [], keys: [], excludeLines: [], excludeFileCreated: false };
}

export type ClientName = 'claude-code' | 'codex';

export const CLIENT_NAMES: readonly ClientName[] = ['claude-code', 'codex'];
export const CLIENT_LABEL: Readonly<Record<ClientName, string>> = { 'claude-code': 'Claude Code', codex: 'Codex' };

export interface StoredConnection {
  id: string;
  server: string;
  mcpUrl: string;
  token: string;
  /** SHA-256 of the code that created it, so running the same connect again changes nothing. */
  codeHash: string;
  client: ClientName;
  repoRoot: string;
  project: { id: string; name: string; repository: string };
  member: { username: string };
  /** Set by `loxo pause`, cleared by `loxo resume` once the owner resumed on the web; hooks then send and print nothing. */
  paused: boolean;
  /** When the server first said the connection was revoked; commands then pick another connection unless told otherwise. */
  revokedAt?: string;
  connectedAt: string;
  added: AddedConfig;
}

export interface State {
  version: 1;
  connections: StoredConnection[];
}

export function readState(home: string): State {
  const file = path.join(home, STATE_FILE);
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { version: 1, connections: [] };
    throw error;
  }
  const parsed = JSON.parse(text) as Partial<State>;
  if (parsed.version !== 1 || !Array.isArray(parsed.connections)) {
    throw new CliError(`${file} is not a Loxo state file this version understands`);
  }
  return parsed as State;
}

/** Readable by the current user only where the OS supports it. */
export function writeState(home: string, state: State): void {
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  writeFileAtomic(path.join(home, STATE_FILE), `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
}

/** Paths compare without regard to separators, and to case on Windows. */
export function samePath(a: string, b: string): boolean {
  const normalize = (p: string) => {
    const resolved = path.resolve(p).replace(/\\/g, '/');
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  return normalize(a) === normalize(b);
}

export function connectionsIn(state: State, repoRoot: string): StoredConnection[] {
  return state.connections.filter((connection) => samePath(connection.repoRoot, repoRoot));
}

/** "Claude Code", or "Claude Code and Codex". */
export function clientList(connections: readonly StoredConnection[]): string {
  return [...new Set(connections.map((connection) => CLIENT_LABEL[connection.client]))].join(' and ');
}

/**
 * What to tell whoever ran a command for a connection the server says was
 * revoked. The connection is marked here, so the next command picks another.
 */
export function revokedMessage(connection: StoredConnection, others: readonly StoredConnection[]): string {
  const label = CLIENT_LABEL[connection.client];
  const other = others.find((candidate) => !candidate.revokedAt);
  if (!other) {
    return `This repository's Loxo connection (${label}) was revoked on the web. Run loxo disconnect, then connect again with a new code from the project page.`;
  }
  return [
    `The ${label} connection in this repository was revoked on the web.`,
    `${CLIENT_LABEL[other.client]} is still connected here and loxo uses it from now on: run the command again, or add --client ${other.client}.`,
    `To remove the revoked connection, run loxo disconnect --client ${connection.client}.`,
  ].join(' ');
}
