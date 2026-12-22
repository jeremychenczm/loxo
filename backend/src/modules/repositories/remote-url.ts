import { config } from '../../config';
import { badRequest } from '../../http/errors';

/** A validated remote repository address. */
export interface RemoteLocation {
  /** Credential-free URL the platform clones from and stores. */
  url: string;
  /** One key per remote repository, however its address was spelled. */
  key: string;
  /** The repository's own name, used when none is given. */
  name: string;
}

const GITHUB_PATH = /^\/([A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/;
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1']);
const LOCAL_PATH = /^((?:\/[A-Za-z0-9._-]+)+?)\/?$/;
const EXPECTED = 'Use the repository address https://github.com/<owner>/<repo>';

function invalid(message: string): never {
  throw badRequest('invalid_url', message);
}

/** Comparison key for a stored remote URL. */
export function remoteKey(url: string): string {
  return url.toLowerCase().replace(/\.git$/, '');
}

function location(url: string, name: string): RemoteLocation {
  return { url, key: remoteKey(url), name };
}

/**
 * Accepts only `https://github.com/<owner>/<repo>[.git]`: no other scheme,
 * host, credentials, query or fragment. With local remotes allowed (tests),
 * `http://localhost:<port>/...` and `http://127.0.0.1:<port>/...` too.
 */
export function parseRemoteUrl(input: string): RemoteLocation {
  const raw = input.trim();
  // WHATWG URL parsing treats backslashes as slashes; reject them before anything reads the URL.
  if (!raw || /[\s\\\u0000-\u001f\u007f]/.test(raw)) invalid(EXPECTED);
  const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):\/\//.exec(raw)?.[1]?.toLowerCase();
  if (!scheme) invalid(`${EXPECTED}; ssh addresses and local paths are not supported`);
  if (scheme !== 'https' && scheme !== 'http') invalid(`${scheme}:// addresses are not supported. ${EXPECTED}`);

  const rest = raw.slice(scheme.length + 3);
  const slash = rest.indexOf('/');
  const authority = slash === -1 ? rest : rest.slice(0, slash);
  const pathPart = slash === -1 ? '' : rest.slice(slash);
  if (authority.includes('@')) invalid('The address must not contain credentials; enter the access token in its own field');
  if (/[?#]/.test(raw)) invalid('The address must not include a query or fragment');

  const host = authority.toLowerCase();
  if (scheme === 'https') {
    if (host !== 'github.com') invalid(`Only repositories on github.com can be cloned. ${EXPECTED}`);
    const match = GITHUB_PATH.exec(pathPart);
    if (!match || /^\.+$/.test(match[2]!)) invalid(EXPECTED);
    const [, owner, repo] = match;
    return location(`https://github.com/${owner}/${repo}`, repo!);
  }

  const [hostname = '', port = ''] = host.split(':');
  const local = config.allowLocalRemotes() && LOCAL_HOSTS.has(hostname) && /^\d{1,5}$/.test(port) && Number(port) > 0;
  if (!local) invalid(`Only https:// addresses are accepted. ${EXPECTED}`);
  const match = LOCAL_PATH.exec(pathPart);
  if (!match || match[1]!.split('/').some((segment) => /^\.+$/.test(segment))) invalid(EXPECTED);
  const repoPath = match[1]!;
  const name = repoPath.slice(repoPath.lastIndexOf('/') + 1).replace(/\.git$/, '');
  return location(`http://${hostname}:${Number(port)}${repoPath}`, name || repoPath);
}
