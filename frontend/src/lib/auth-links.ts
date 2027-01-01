export const HOME_PATH = '/projects';

export function invitePath(token: string): string {
  return `/invite/${encodeURIComponent(token)}`;
}

/**
 * A post-sign-in destination taken from the query string, kept only when it
 * is a path on this site. Anything that a browser could resolve to another
 * origin (`//host`, `/\host`, a scheme) or that carries control characters
 * is dropped.
 */
export function safeNextPath(value: string | null | undefined): string | null {
  if (!value || value.length > 2048) return null;
  if (!value.startsWith('/') || value.startsWith('//')) return null;
  if (/[\\\u0000-\u001f\u007f]/.test(value)) return null;
  try {
    const resolved = new URL(value, 'http://loxo.invalid');
    if (resolved.origin !== 'http://loxo.invalid') return null;
    return `${resolved.pathname}${resolved.search}${resolved.hash}`;
  } catch {
    return null;
  }
}

/** The invite token when a path is an invite page. */
export function inviteTokenFromPath(path: string | null | undefined): string | null {
  const match = path ? /^\/invite\/([^/?#]+)$/.exec(path) : null;
  if (!match) return null;
  try {
    return decodeURIComponent(match[1]!);
  } catch {
    return null;
  }
}

export function signInHref(next?: string | null): string {
  const safe = safeNextPath(next);
  return safe && safe !== HOME_PATH ? `/login?next=${encodeURIComponent(safe)}` : '/login';
}

export function signUpHref(inviteToken?: string | null): string {
  return inviteToken ? `/register?invite=${encodeURIComponent(inviteToken)}` : '/register';
}

/** Where a sign-in or sign-up lands: the invite being accepted, a safe `next`, or the projects. */
export function afterAuthPath({ invite, next }: { invite?: string | null; next?: string | null }): string {
  if (invite) return invitePath(invite);
  return safeNextPath(next) ?? HOME_PATH;
}
