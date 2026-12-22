import { execFile } from 'node:child_process';
import { config } from '../../config';
import { childEnv } from '../../lib/child-env';

/** A remote repository and, when it is private, the token that opens it. */
export interface RemoteAccess {
  /** Credential-free URL. */
  url: string;
  token?: string | null;
}

export type RemoteFailureReason =
  | 'authentication_failed'
  | 'repository_not_found'
  | 'network_error'
  | 'other';

/** A git command against a remote failed; `detail` is git's output with the token redacted. */
export class RemoteGitError extends Error {
  constructor(
    readonly reason: RemoteFailureReason,
    readonly detail: string
  ) {
    super(`Remote git command failed: ${reason}`);
    this.name = 'RemoteGitError';
  }
}

const MAX_BUFFER = 16 * 1024 * 1024;

function basicCredential(token: string): string {
  return Buffer.from(`x-access-token:${token}`, 'utf8').toString('base64');
}

/** `scheme://host[:port]/` of the remote. */
function originOf(url: string): string {
  const parsed = new URL(url);
  return `${parsed.protocol}//${parsed.host}/`;
}

/**
 * Environment for one git process that talks to a remote.
 *
 * The token reaches git only as an HTTP header set through this process's
 * config variables: never in the URL, the arguments, or any config file.
 * Git matches the header's URL scope once, against the original URL, and
 * keeps sending it after a redirect, so a command carrying a token follows
 * no redirects; a renamed private repository is cloned by its new address.
 * Inherited GIT_* variables are dropped, since tracing could print the header
 * and overrides could reroute credentials. Credential helpers and prompts are
 * off, so the host's stored credentials are neither read nor written. Only
 * https may be spoken, plus http while local test remotes are allowed; an
 * insteadOf rewrite to ssh or file fails instead of using host keys.
 */
export function remoteGitEnv(access: RemoteAccess): Record<string, string> {
  const entries: Array<[string, string]> = [
    ['credential.helper', ''],
    ['core.askPass', ''],
    ['protocol.allow', 'never'],
    ['protocol.https.allow', 'always'],
  ];
  if (config.allowLocalRemotes()) entries.push(['protocol.http.allow', 'always']);
  if (access.token) {
    entries.push(
      [`http.${originOf(access.url)}.extraHeader`, `Authorization: Basic ${basicCredential(access.token)}`],
      ['http.followRedirects', 'false']
    );
  }
  const extra: Record<string, string> = {
    GIT_TERMINAL_PROMPT: '0',
    GIT_ASKPASS: '',
    GIT_CONFIG_COUNT: String(entries.length),
  };
  entries.forEach(([key, value], index) => {
    extra[`GIT_CONFIG_KEY_${index}`] = key;
    extra[`GIT_CONFIG_VALUE_${index}`] = value;
  });
  return childEnv('tool', extra);
}

/** Replaces the token, and the header value derived from it, wherever it appears. */
export function redactToken(text: string, token: string | null | undefined): string {
  if (!token) return text;
  return [token, basicCredential(token)].reduce((out, secret) => out.split(secret).join('[redacted]'), text);
}

/** Buckets git's error output into a reason that is safe to show. */
export function classifyRemoteFailure(output: string): RemoteFailureReason {
  if (
    /authentication failed|could not read (username|password)|terminal prompts disabled|invalid username or password|access denied|returned error: 40[13]/i.test(
      output
    )
  ) {
    return 'authentication_failed';
  }
  if (/repository not found|repository '.*' not found|returned error: (404|30\d)|does not appear to be a git repository/i.test(output)) {
    return 'repository_not_found';
  }
  if (
    /could not resolve|failed to connect|couldn't connect|connection (refused|reset|timed out)|timed out|network is unreachable|empty reply|recv failure|ssl|tls|unable to access/i.test(
      output
    )
  ) {
    return 'network_error';
  }
  return 'other';
}

/**
 * Runs one git command that contacts `access.url`. Arguments are fixed by the
 * caller and never carry the token; failures surface as RemoteGitError.
 */
export function runRemoteGit(
  cwd: string,
  args: string[],
  access: RemoteAccess,
  timeoutMs: number
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      'git',
      args,
      {
        cwd,
        env: remoteGitEnv(access),
        timeout: timeoutMs,
        maxBuffer: MAX_BUFFER,
        windowsHide: true,
        encoding: 'utf8',
      },
      (error, stdout, stderr) => {
        if (!error) {
          resolve(stdout);
          return;
        }
        const detail = redactToken(String(stderr ?? '').trim(), access.token).slice(-2000);
        const e = error as NodeJS.ErrnoException & { killed?: boolean };
        if (e.code === 'ENOENT') {
          reject(new RemoteGitError('other', 'Git executable not found on PATH'));
        } else if (e.killed) {
          reject(new RemoteGitError('network_error', `git ${args[0] ?? ''} timed out`));
        } else {
          reject(new RemoteGitError(classifyRemoteFailure(detail), detail));
        }
      }
    );
    child.stdin?.on('error', () => {});
    child.stdin?.end();
  });
}
