import { createHash, randomBytes } from 'node:crypto';

/** Prefixes make a leaked secret recognizable to people and secret scanners. */
export const CONNECTION_TOKEN_PREFIX = 'lxt_';
export const CONNECT_CODE_PREFIX = 'lxc_';

const MAX_SECRET_LENGTH = 200;

export function newSecret(prefix: string, bytes: number): string {
  return prefix + randomBytes(bytes).toString('base64url');
}

export function hashSecret(secret: string): string {
  return createHash('sha256').update(secret).digest('hex');
}

/** The hash of a well-formed secret with the given prefix; null for anything else. */
export function hashIfWellFormed(secret: unknown, prefix: string): string | null {
  if (typeof secret !== 'string') return null;
  const trimmed = secret.trim();
  if (!trimmed.startsWith(prefix) || trimmed.length > MAX_SECRET_LENGTH) return null;
  return hashSecret(trimmed);
}
