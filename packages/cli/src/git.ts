import { execFile, spawn } from 'node:child_process';
import path from 'node:path';
import { CliError, samePath } from './context';

export interface GitResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** The parts of a child process error that tell a failed start apart. */
interface StartFailure {
  code?: string | number | null;
  syscall?: string;
  message: string;
}

const isSpawnError = (error: StartFailure) => typeof error.syscall === 'string' && error.syscall.startsWith('spawn');

/**
 * git could not be started, so there is no exit code to report. Inside an
 * agent's sandbox the usual cause is a loxo command combined with others:
 * the rule that lets loxo run outside the sandbox matches it only on its own.
 */
export function gitStartError(error: StartFailure): CliError {
  if (error.code === 'ENOENT') return new CliError('git is not installed or not on PATH; install git, then run this again.');
  return new CliError(
    `could not start git (${error.code ?? error.message}). Inside an agent's sandbox, run each loxo command on its own, not combined with other commands, so the rule that allows loxo commands applies.`
  );
}

/** Runs git without a shell. Throws only when git cannot be started; otherwise the exit code tells what happened. */
export function git(cwd: string, args: string[]): Promise<GitResult> {
  return new Promise((resolve, reject) => {
    try {
      execFile('git', args, { cwd, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
        if (error && isSpawnError(error)) return reject(gitStartError(error));
        const code = error ? (typeof error.code === 'number' ? error.code : 1) : 0;
        resolve({ code, stdout: String(stdout), stderr: String(stderr) });
      });
    } catch (error) {
      // Some start failures, EPERM among them, throw instead of reaching the callback.
      reject(gitStartError(error as StartFailure));
    }
  });
}

/**
 * The main checkout's folder when `root` is a linked worktree made by
 * `git worktree add`; null for a main checkout, a clone, or when git cannot tell.
 */
export async function mainCheckoutOf(root: string): Promise<string | null> {
  const result = await git(root, ['rev-parse', '--git-dir', '--git-common-dir']);
  if (result.code !== 0) return null;
  const [gitDir, commonDir] = result.stdout.trim().split(/\r?\n/).map((dir) => path.resolve(root, dir));
  if (!gitDir || !commonDir || samePath(gitDir, commonDir)) return null;
  return path.basename(commonDir) === '.git' ? path.dirname(commonDir) : commonDir;
}

/** The top of the working tree containing `cwd`, or null outside a repository. */
export async function repoRoot(cwd: string): Promise<string | null> {
  const result = await git(cwd, ['rev-parse', '--show-toplevel']);
  return result.code === 0 && result.stdout.trim() ? path.resolve(result.stdout.trim()) : null;
}

export interface RemoteUrl {
  name: string;
  url: string;
}

/**
 * Every remote's URLs, both as configured and as git uses them after the
 * person's insteadOf rewrites, so either spelling can be recognized.
 */
export async function remotes(root: string): Promise<RemoteUrl[]> {
  const found: RemoteUrl[] = [];
  const add = (name: string, url: string) => {
    if (!found.some((entry) => entry.name === name && entry.url === url)) found.push({ name, url });
  };
  const configured = await git(root, ['config', '--get-regexp', '^remote\\..*\\.url$']);
  for (const line of configured.stdout.split(/\r?\n/)) {
    const match = /^remote\.(.+)\.url (.+)$/.exec(line.trim());
    if (match) add(match[1]!, match[2]!);
  }
  const listed = await git(root, ['remote', '-v']);
  for (const line of listed.stdout.split(/\r?\n/)) {
    const [name, url] = line.split(/\s+/);
    if (name && url) add(name, url);
  }
  return found;
}

/** Fetch and push URLs of every remote, without duplicates. */
export async function remoteUrls(root: string): Promise<string[]> {
  return [...new Set((await remotes(root)).map((remote) => remote.url))];
}

/** The repository's info/exclude file; shared by all worktrees of a repository. */
export async function excludeFile(root: string): Promise<string> {
  const result = await git(root, ['rev-parse', '--git-path', 'info/exclude']);
  if (result.code !== 0) throw new Error(`git could not locate info/exclude: ${result.stderr.trim()}`);
  return path.resolve(root, result.stdout.trim());
}

export async function isTracked(root: string, relative: string): Promise<boolean> {
  return (await git(root, ['ls-files', '--error-unmatch', '--', relative])).code === 0;
}

export async function isIgnored(root: string, relative: string): Promise<boolean> {
  return (await git(root, ['check-ignore', '-q', '--', relative])).code === 0;
}

export interface RawGitResult {
  code: number;
  stdout: Buffer;
  stderr: string;
}

export interface RawGitOptions {
  input?: string | Buffer;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}

/**
 * Runs git without a shell, feeding `input` on stdin and returning stdout as
 * bytes, untouched. Throws only when git cannot be started; a timeout reads as 124.
 */
export function gitRaw(cwd: string, args: string[], options: RawGitOptions = {}): Promise<RawGitResult> {
  return new Promise((resolve, reject) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn('git', args, { cwd, env: options.env ?? process.env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (error) {
      return reject(gitStartError(error as StartFailure));
    }
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let settled = false;
    const settle = () => {
      if (settled) return false;
      settled = true;
      if (timer) clearTimeout(timer);
      return true;
    };
    const finish = (code: number) => {
      if (settle()) resolve({ code, stdout: Buffer.concat(out), stderr: Buffer.concat(err).toString('utf8') });
    };
    const timer = options.timeoutMs
      ? setTimeout(() => {
          child.kill();
          finish(124);
        }, options.timeoutMs)
      : null;
    child.stdout!.on('data', (chunk: Buffer) => out.push(chunk));
    child.stderr!.on('data', (chunk: Buffer) => err.push(chunk));
    child.on('error', (error: NodeJS.ErrnoException) => {
      if (settle()) reject(isSpawnError(error) ? gitStartError(error) : error);
    });
    child.on('close', (code) => finish(code ?? 1));
    // git may exit before reading all of stdin; the exit code tells what happened.
    child.stdin!.on('error', () => undefined);
    child.stdin!.end(options.input ?? '');
  });
}
