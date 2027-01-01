import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { LOXO_CHECKOUT_DIR, SHARED_FILES_MAX_BYTES, SHARED_FILES_MAX_COUNT, sharedFilePathProblem } from '@swarmdev/shared';
import { CliError } from './context';
import { readTextOrNull } from './files';
import { updateTextFile } from './settings-files';

/**
 * Shared files on this computer, all under `.loxo/files/` in the checkout,
 * which git ignores through info/exclude; agents' sandboxes usually reach only
 * the project folder.
 *
 *   drafts/<name>/                   files being prepared for the next version
 *   snapshots/<name>/v<version>/     a fetched version, read-only
 *   old-drafts/<name>/<label>/       drafts set aside by `loxo draft --restart`
 *   drafts.json                      which version each draft started from
 */

export const FILES_DIR = path.join(LOXO_CHECKOUT_DIR, 'files');
export const LOXO_DIR_EXCLUDE = `/${LOXO_CHECKOUT_DIR}/`;
/** Files operating systems drop into folders on their own; never published. */
const OS_LITTER = new Set(['.ds_store', 'thumbs.db', 'desktop.ini']);
const RENAME_ATTEMPTS = 6;

export interface FileEntry {
  path: string;
  size: number;
  sha256: string;
}

export interface PendingPublish {
  /** Digest of what is being published; a changed draft gets a new request. */
  digest: string;
  requestId: string;
  commit: string;
}

export interface DraftRecord {
  /** The version the draft started from; 0 for new shared files. */
  base: number;
  startedAt: string;
  /** A publish that was pushed but may not have been registered; a retry reuses it. */
  pending?: PendingPublish;
}

interface DraftsFile {
  version: 1;
  drafts: Record<string, DraftRecord>;
}

export function filesRoot(root: string): string {
  return path.join(root, FILES_DIR);
}

export function draftDir(root: string, name: string): string {
  return path.join(filesRoot(root), 'drafts', ...name.split('/'));
}

export function snapshotDir(root: string, name: string, version: number): string {
  return path.join(filesRoot(root), 'snapshots', ...name.split('/'), `v${version}`);
}

/** As shown to people and agents: relative to the checkout, forward slashes. */
export function shown(root: string, dir: string): string {
  return path.relative(root, dir).split(path.sep).join('/');
}

function draftsFile(root: string): string {
  return path.join(filesRoot(root), 'drafts.json');
}

function parseDrafts(text: string | null, file: string): DraftsFile {
  if (text === null || text.trim() === '') return { version: 1, drafts: {} };
  try {
    const parsed = JSON.parse(text) as Partial<DraftsFile>;
    if (parsed.version === 1 && parsed.drafts && typeof parsed.drafts === 'object') return parsed as DraftsFile;
  } catch {
    // Reported below.
  }
  throw new CliError(`${file} is damaged; fix or delete it (your draft folders stay as they are)`);
}

export function readDrafts(root: string): Record<string, DraftRecord> {
  const file = draftsFile(root);
  return parseDrafts(readTextOrNull(file), file).drafts;
}

export function readDraft(root: string, name: string): DraftRecord | null {
  return readDrafts(root)[name] ?? null;
}

/** Sets or removes (null) one draft's record; other drafts are kept even when another command wrote meanwhile. */
export function writeDraft(root: string, name: string, record: DraftRecord | null): void {
  const file = draftsFile(root);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  updateTextFile(file, (current) => {
    const state = parseDrafts(current, file);
    if (record) state.drafts[name] = record;
    else delete state.drafts[name];
    return `${JSON.stringify(state, null, 2)}\n`;
  });
}

export function sha256(content: Buffer): string {
  return createHash('sha256').update(content).digest('hex');
}

export interface ScannedFile extends FileEntry {
  absolute: string;
}

/**
 * The files of a draft folder, sorted by path. Only plain files count: a
 * symbolic link or other special file is refused, since publishing it could
 * send something from outside the folder.
 */
export function scanDraft(dir: string): ScannedFile[] {
  const files: ScannedFile[] = [];
  const walk = (folder: string, prefix: string) => {
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      const absolute = path.join(folder, entry.name);
      const stat = fs.lstatSync(absolute);
      if (stat.isSymbolicLink()) throw new CliError(`${relative} is a symbolic link; put the file itself in the draft`);
      if (stat.isDirectory()) {
        walk(absolute, relative);
        continue;
      }
      if (!stat.isFile()) throw new CliError(`${relative} is not a plain file`);
      if (OS_LITTER.has(entry.name.toLowerCase())) continue;
      const problem = sharedFilePathProblem(relative);
      if (problem) throw new CliError(problem);
      files.push({ path: relative, absolute, size: stat.size, sha256: '' });
      if (files.length > SHARED_FILES_MAX_COUNT) {
        throw new CliError(`A version can hold at most ${SHARED_FILES_MAX_COUNT} files; this draft has more`);
      }
    }
  };
  walk(dir, '');
  const total = files.reduce((sum, file) => sum + file.size, 0);
  if (total > SHARED_FILES_MAX_BYTES) {
    throw new CliError(`A version can hold at most ${SHARED_FILES_MAX_BYTES / (1024 * 1024)} MB in all; this draft has ${(total / (1024 * 1024)).toFixed(1)} MB`);
  }
  const seen = new Map<string, string>();
  for (const file of files) {
    const other = seen.get(file.path.toLowerCase());
    if (other) throw new CliError(`${other} and ${file.path} differ only in case; Windows and macOS cannot hold both`);
    seen.set(file.path.toLowerCase(), file.path);
  }
  return files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/** Makes every file under `dir` writable again, so it can be removed. */
function makeWritable(dir: string): void {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const absolute = path.join(dir, entry.name);
    if (entry.isDirectory()) makeWritable(absolute);
    else if (entry.isFile()) fs.chmodSync(absolute, 0o644);
  }
}

export function removeTree(dir: string): void {
  if (!fs.existsSync(dir)) return;
  makeWritable(dir);
  fs.rmSync(dir, { recursive: true, force: true });
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Renames a folder, retrying while Windows holds it for a moment (indexers, antivirus). */
export function moveDir(from: string, to: string): void {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  for (let attempt = 1; ; attempt += 1) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (attempt >= RENAME_ATTEMPTS || !['EPERM', 'EACCES', 'EBUSY'].includes(code ?? '')) throw error;
      sleepSync(20 * 2 ** attempt);
    }
  }
}

/** Whether `dir` holds exactly the listed files with their sizes and checksums. */
export function matchesManifest(dir: string, manifest: FileEntry[]): boolean {
  if (!fs.existsSync(dir)) return false;
  let found: ScannedFile[];
  try {
    found = scanDraft(dir);
  } catch {
    return false;
  }
  if (found.length !== manifest.length) return false;
  const byPath = new Map(manifest.map((file) => [file.path, file]));
  return found.every((file) => {
    const wanted = byPath.get(file.path);
    return wanted !== undefined && wanted.size === file.size && sha256(fs.readFileSync(file.absolute)) === wanted.sha256;
  });
}

/**
 * Writes the files into `dir` all at once: into a folder beside it first,
 * then renamed into place, so `dir` never holds part of a version. Files are
 * read-only when `readOnly` is set.
 */
export function placeFiles(dir: string, files: Array<{ path: string; content: Buffer }>, readOnly: boolean): void {
  const incoming = `${dir}.incoming-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  fs.mkdirSync(incoming, { recursive: true });
  try {
    for (const file of files) {
      const target = path.join(incoming, ...file.path.split('/'));
      if (!target.startsWith(incoming + path.sep)) throw new CliError(`${file.path} would land outside its folder`);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, file.content);
      if (readOnly) fs.chmodSync(target, 0o444);
    }
    removeTree(dir);
    moveDir(incoming, dir);
  } catch (error) {
    removeTree(incoming);
    throw error;
  }
}

/** Snapshots present on this computer, by resource name. */
export function localSnapshots(root: string): Map<string, number[]> {
  const base = path.join(filesRoot(root), 'snapshots');
  const found = new Map<string, number[]>();
  const walk = (dir: string, parts: string[]) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const version = /^v([0-9]+)$/.exec(entry.name);
      if (version && parts.length > 0) {
        const name = parts.join('/');
        found.set(name, [...(found.get(name) ?? []), Number(version[1])].sort((a, b) => b - a));
      } else if (!entry.name.includes('.incoming-')) {
        walk(path.join(dir, entry.name), [...parts, entry.name]);
      }
    }
  };
  walk(base, []);
  return found;
}

/** Where `loxo draft --restart` sets a draft aside: named by its base version, when known, and the time. */
export function asideDir(root: string, name: string, base: number | null, now = new Date()): string {
  const stamp = now.toISOString().replace(/[:.]/g, '-');
  return path.join(filesRoot(root), 'old-drafts', ...name.split('/'), base === null ? `unrecorded-${stamp}` : `from-v${base}-${stamp}`);
}

function isEmptyDir(dir: string): boolean {
  try {
    return fs.readdirSync(dir).length === 0;
  } catch {
    return true;
  }
}

/** Whether `dir` holds at least one file, in it or below. */
export function holdsFiles(dir: string): boolean {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return false;
  }
  return entries.some((entry) => !entry.isDirectory() || holdsFiles(path.join(dir, entry.name)));
}

/**
 * What `loxo disconnect` leaves of shared files: snapshots go, since any
 * computer can fetch them again; drafts and drafts set aside stay, since they
 * may hold work not published yet. Returns whether `.loxo` is still there.
 */
export function cleanUpFiles(root: string): boolean {
  const files = filesRoot(root);
  removeTree(path.join(files, 'snapshots'));
  if (!holdsFiles(path.join(files, 'drafts')) && !holdsFiles(path.join(files, 'old-drafts'))) removeTree(files);
  const loxoDir = path.dirname(files);
  if (fs.existsSync(loxoDir) && isEmptyDir(loxoDir)) fs.rmdirSync(loxoDir);
  return fs.existsSync(loxoDir);
}
