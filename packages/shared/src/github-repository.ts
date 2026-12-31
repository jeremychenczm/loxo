/** A repository on github.com, named the way GitHub shows it. */
export interface GithubRepository {
  owner: string;
  name: string;
  /** `owner/name` as spelled. */
  slug: string;
  /** Lowercased slug; GitHub matches owner and repository names without regard to case. */
  key: string;
}

const OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/;
const NAME = /^[A-Za-z0-9._-]{1,100}$/;
const URL_SCHEMES = new Set(['https:', 'http:', 'ssh:', 'git:', 'git+ssh:', 'ssh+git:']);
const SCP_STYLE = /^(?:[A-Za-z0-9._-]+@)?github\.com:(.+)$/i;

function pathOf(raw: string): string | null {
  if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(raw)) {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      return null;
    }
    const host = url.hostname.toLowerCase();
    if (!URL_SCHEMES.has(url.protocol) || (host !== 'github.com' && host !== 'www.github.com')) return null;
    if (url.search || url.hash) return null;
    return url.pathname;
  }
  const scp = SCP_STYLE.exec(raw);
  if (scp) return scp[1]!;
  if (raw.includes(':')) return null;
  return raw.replace(/^(?:www\.)?github\.com\//i, '');
}

/**
 * Reads `owner/name`, `github.com/owner/name`, an https or ssh URL, or an
 * scp-style address such as `git@github.com:owner/name.git`. Credentials in a
 * URL are ignored. Returns null for other hosts and anything malformed.
 */
export function parseGithubRepository(input: string): GithubRepository | null {
  const raw = input.trim();
  if (!raw || /[\s\\]/.test(raw)) return null;
  const path = pathOf(raw);
  if (path === null) return null;
  const parts = path.replace(/^\/+/, '').replace(/\/+$/, '').replace(/\.git$/i, '').split('/');
  if (parts.length !== 2) return null;
  const [owner, name] = parts as [string, string];
  if (!OWNER.test(owner) || !NAME.test(name) || /^\.+$/.test(name)) return null;
  const slug = `${owner}/${name}`;
  return { owner, name, slug, key: slug.toLowerCase() };
}
