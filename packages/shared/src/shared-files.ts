/**
 * Rules for shared files that the loxo command and the server both apply. A
 * resource is a set of files published together as numbered versions; each
 * version is one commit on the team's git remote under refs/loxo/files/.
 * Names and paths become folders on members' computers and parts of git ref
 * names, so they are kept to what every OS and git accept.
 */

export const SHARED_FILES_MAX_COUNT = 50;
export const SHARED_FILES_MAX_BYTES = 10 * 1024 * 1024;
export const RESOURCE_NAME_MAX_LENGTH = 100;
export const SHARED_FILE_PATH_MAX_LENGTH = 200;
export const SHARED_FILES_REF_PREFIX = 'refs/loxo/files/';

const NAME_PART = /^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$/;
const NAME_PARTS_MAX = 5;
const VERSION_LIKE = /^v[0-9]+$/;
/** Device names Windows reserves in every folder, with or without an extension. */
const WINDOWS_RESERVED = /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\..*)?$/i;
const PATH_FORBIDDEN = /[\u0000-\u001f\u007f\\:*?"<>|]/;
const COMMIT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

export const RESOURCE_NAME_EXAMPLE = 'orders/export-example';

/** Loxo's folder in a checkout, for drafts and fetched versions; git ignores it, and it is never part of a work's changes. */
export const LOXO_CHECKOUT_DIR = '.loxo';

/** Whether a checkout-relative path with forward slashes lies in Loxo's folder; case-insensitive, as on Windows and macOS. */
export function inLoxoFolder(relativePath: string): boolean {
  const lower = relativePath.toLowerCase();
  return lower === LOXO_CHECKOUT_DIR || lower.startsWith(`${LOXO_CHECKOUT_DIR}/`);
}

/** What is wrong with a resource name, or null when it is valid. Names are lowercase. */
export function resourceNameProblem(name: string): string | null {
  if (name.length === 0) return 'A shared file name must not be empty';
  if (name.length > RESOURCE_NAME_MAX_LENGTH) return `A shared file name can be at most ${RESOURCE_NAME_MAX_LENGTH} characters`;
  const parts = name.split('/');
  if (parts.length > NAME_PARTS_MAX) return `A shared file name can have at most ${NAME_PARTS_MAX} parts separated by /`;
  for (const part of parts) {
    if (!NAME_PART.test(part) || part.includes('..') || part.endsWith('.lock') || WINDOWS_RESERVED.test(part)) {
      return `Use lowercase letters, digits, ".", "-" and "_" in a shared file name, with "/" between parts, such as ${RESOURCE_NAME_EXAMPLE}`;
    }
    // Snapshot folders are named v1, v2, ...; a part named so would read as one.
    if (VERSION_LIKE.test(part)) return `${part} looks like a version number; name the shared files something else, such as ${RESOURCE_NAME_EXAMPLE}`;
  }
  return null;
}

/**
 * Whether one name is a folder of the other, such as `orders` and
 * `orders/export-example`; such names would share folders on disk.
 */
export function resourceNamesOverlap(a: string, b: string): boolean {
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

/** What is wrong with a file's path inside a resource (forward slashes, relative), or null. */
export function sharedFilePathProblem(path: string): string | null {
  if (path.length === 0) return 'A file path must not be empty';
  if (path.length > SHARED_FILE_PATH_MAX_LENGTH) return `${path}: a file path can be at most ${SHARED_FILE_PATH_MAX_LENGTH} characters`;
  if (PATH_FORBIDDEN.test(path)) return `${path}: file names cannot contain control characters or any of \\ : * ? " < > |`;
  if (path.startsWith('/')) return `${path}: give the path inside the shared files, not an absolute path`;
  for (const part of path.split('/')) {
    if (part === '' || part === '.' || part === '..') return `${path}: a path cannot have empty, "." or ".." parts`;
    if (part.toLowerCase() === '.git') return `${path}: a folder or file cannot be named .git`;
    if (/[. ]$/.test(part)) return `${path}: names cannot end with a dot or a space`;
    if (WINDOWS_RESERVED.test(part)) return `${path}: ${part} is a name Windows reserves`;
  }
  return null;
}

export function isCommitId(value: string): boolean {
  return COMMIT_ID.test(value);
}

/** Where a version's commit lives on the team's remote; named by the commit, so pushes never compete for a name. */
export function sharedFilesRef(name: string, commit: string): string {
  return `${SHARED_FILES_REF_PREFIX}${name}/${commit}`;
}

/**
 * Stands for the local loxo command in text the server writes for an agent's
 * hooks; the hook puts in the exact command line this computer allows, which
 * only it knows.
 */
export const LOXO_COMMAND_TOKEN = '{loxo}';
