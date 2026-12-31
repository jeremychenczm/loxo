import { badRequest } from '../../http/errors';

/**
 * Path scopes of decisions. Patterns and paths are relative to the repository
 * root with forward slashes. `*` and `?` match within one file or folder name,
 * `**` matches any number of folders, and every other character is literal,
 * so folders such as `app/[id]` need no escaping. A pattern that matches a
 * folder covers everything inside it. Case is ignored: on Windows and macOS
 * checkouts one file can be reported in either case, and a missed decision
 * costs more than an extra one.
 */

export const MAX_SCOPE_PATTERNS = 10;
const MAX_PATTERN_LENGTH = 200;
const MAX_PATH_LENGTH = 1000;
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;
const PATTERN_EXAMPLE = 'such as backend/src/orders/** or **/*.sql';

/** Splits a repository-relative path into names, or explains what is wrong with it. */
function namesOf(raw: string, what: string): string[] {
  let value = raw.trim().replace(/\\/g, '/');
  while (value.startsWith('./')) value = value.slice(2);
  value = value.replace(/\/+$/, '');
  if (!value) throw badRequest('invalid_input', `${what} is empty`);
  if (CONTROL_CHARACTERS.test(value)) throw badRequest('invalid_input', `${what} must be one line of text`);
  if (value.startsWith('/') || /^[A-Za-z]:/.test(value)) {
    throw badRequest('invalid_input', `${what} must be relative to the repository root, not ${raw.trim()}`);
  }
  const names = value.split('/');
  if (names.some((name) => name === '' || name === '.' || name === '..')) {
    throw badRequest('invalid_input', `${what} must not contain empty, "." or ".." parts`);
  }
  return names;
}

function parsePattern(raw: unknown, position: number): string {
  const what = `Path pattern ${position}`;
  if (typeof raw !== 'string') throw badRequest('invalid_input', `${what} must be text, ${PATTERN_EXAMPLE}`);
  if (raw.length > MAX_PATTERN_LENGTH) {
    throw badRequest('invalid_input', `${what} can be at most ${MAX_PATTERN_LENGTH} characters`);
  }
  const names: string[] = [];
  for (const name of namesOf(raw, what)) {
    if (name.includes('**') && name !== '**') {
      throw badRequest('invalid_input', `${what}: use ** only as a whole folder name, ${PATTERN_EXAMPLE}`);
    }
    if (name === '**' && names.at(-1) === '**') continue;
    names.push(name);
  }
  if (names.every((name) => name === '**')) {
    throw badRequest('invalid_input', `${what} covers the whole repository; make the decision team-wide instead`);
  }
  return names.join('/');
}

/** Validates and normalizes the path patterns of a decision's scope; duplicates are dropped. */
export function parseScopePatterns(value: unknown): string[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_SCOPE_PATTERNS) {
    throw badRequest('invalid_input', `paths must list 1 to ${MAX_SCOPE_PATTERNS} path patterns, ${PATTERN_EXAMPLE}`);
  }
  const patterns: string[] = [];
  value.forEach((raw, index) => {
    const pattern = parsePattern(raw, index + 1);
    if (!patterns.includes(pattern)) patterns.push(pattern);
  });
  return patterns;
}

/** Normalizes a file or folder path reported or asked about. */
export function parseRepoPath(value: unknown, what = 'path'): string {
  if (typeof value !== 'string' || value.length > MAX_PATH_LENGTH) {
    throw badRequest('invalid_input', `${what} must be a path relative to the repository root, such as backend/src/orders/export.ts`);
  }
  return namesOf(value, what).join('/');
}

/** Whether `name` matches one name pattern with `*` and `?`; greedy with one backtrack point, so linear in practice. */
function nameMatches(pattern: string, name: string): boolean {
  let p = 0;
  let n = 0;
  let star = -1;
  let resume = 0;
  while (n < name.length) {
    if (p < pattern.length && pattern[p] === '*') {
      star = p++;
      resume = n;
    } else if (p < pattern.length && (pattern[p] === '?' || pattern[p] === name[n])) {
      p++;
      n++;
    } else if (star >= 0) {
      p = star + 1;
      n = ++resume;
    } else {
      return false;
    }
  }
  while (p < pattern.length && pattern[p] === '*') p++;
  return p === pattern.length;
}

/** Adds the positions reached by letting a `**` match no folder at all. */
function withSkips(glob: readonly string[], positions: Iterable<number>): Set<number> {
  const reached = new Set<number>();
  for (let position of positions) {
    reached.add(position);
    while (glob[position] === '**') reached.add(++position);
  }
  return reached;
}

/**
 * Reads the path name by name against the pattern, tracking every pattern
 * position still possible, so time grows with the product of their lengths
 * however many `**` the pattern holds. `covers`: the pattern matched the path
 * or a folder above it. `inside`: the path is a folder the pattern can still
 * match something in.
 */
function relate(pattern: string, path: string): { covers: boolean; inside: boolean } {
  const glob = pattern.toLowerCase().split('/');
  let positions = withSkips(glob, [0]);
  for (const name of path.toLowerCase().split('/')) {
    const next: number[] = [];
    for (const position of positions) {
      if (position === glob.length) continue;
      if (glob[position] === '**') next.push(position);
      else if (nameMatches(glob[position]!, name)) next.push(position + 1);
    }
    positions = withSkips(glob, next);
    if (positions.has(glob.length)) return { covers: true, inside: false };
    if (positions.size === 0) return { covers: false, inside: false };
  }
  return { covers: false, inside: positions.size > 0 };
}

/** Whether a normalized pattern covers a normalized path: it matches the path itself or a folder above it. */
export function patternCovers(pattern: string, path: string): boolean {
  return relate(pattern, path).covers;
}

/** Whether a pattern covers the path or, for a folder, anything inside it. */
export function patternReaches(pattern: string, path: string): boolean {
  const { covers, inside } = relate(pattern, path);
  return covers || inside;
}

export function scopeCovers(patterns: readonly string[], path: string): boolean {
  return patterns.some((pattern) => patternCovers(pattern, path));
}

export function scopeReaches(patterns: readonly string[], path: string): boolean {
  return patterns.some((pattern) => patternReaches(pattern, path));
}
