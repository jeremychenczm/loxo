import fs from 'node:fs';
import path from 'node:path';
import { CliError, type AddedConfig } from './context';
import { readTextOrNull, writeFileAtomic } from './files';
import { excludeFile, isIgnored } from './git';

/**
 * Editing the client settings files `loxo connect` shares with the person and
 * their client. Every update re-reads the file just before replacing it and
 * starts over when another program wrote it meanwhile, so neither write is
 * lost; clients write these files too, for example when a person allows a
 * tool for good.
 */

export type JsonObject = Record<string, unknown>;

export function isObject(value: unknown): value is JsonObject {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

const UPDATE_ATTEMPTS = 5;
export const EXCLUDE_HEADER = '# Local agent settings added by loxo connect';

export interface FileUpdate {
  changed: boolean;
  /** The file did not exist before. */
  created: boolean;
}

/** Rewrites a text file through `change`; null from `change` removes the file. */
export function updateTextFile(file: string, change: (current: string | null) => string | null): FileUpdate {
  for (let attempt = 0; attempt < UPDATE_ATTEMPTS; attempt += 1) {
    const before = readTextOrNull(file);
    const next = change(before);
    if (next === before) return { changed: false, created: false };
    if (next === null) {
      if (readTextOrNull(file) !== before) continue;
      fs.rmSync(file, { force: true });
      return { changed: true, created: false };
    }
    if (writeFileAtomic(file, next, { expect: before })) return { changed: true, created: before === null };
  }
  throw new CliError(`${file} kept changing while Loxo updated it; close the program writing it and run the command again`);
}

function parseJsonObject(file: string, text: string | null): JsonObject | null {
  if (text === null) return null;
  let parsed: unknown;
  try {
    parsed = text.trim() ? JSON.parse(text) : {};
  } catch {
    throw new CliError(`${file} is not valid JSON; fix or remove it, then run the command again`);
  }
  if (!isObject(parsed)) throw new CliError(`${file} must hold a JSON object`);
  return parsed;
}

/** The JSON object a settings file holds, null when it does not exist; fails on anything else. */
export function readJsonFile(file: string): JsonObject | null {
  return parseJsonObject(file, readTextOrNull(file));
}

/** Rewrites a JSON settings file through `change`, keeping the file as it was when nothing changes. */
export function updateJsonFile(file: string, change: (current: JsonObject | null) => JsonObject | null): FileUpdate {
  return updateTextFile(file, (text) => {
    const current = parseJsonObject(file, text);
    const next = change(current);
    if (next === null) return null;
    const serialized = `${JSON.stringify(next, null, 2)}\n`;
    // An unchanged object keeps the person's own formatting.
    return current !== null && JSON.stringify(next) === JSON.stringify(current) ? text : serialized;
  });
}

export interface HookGroup {
  matcher?: string;
  hooks: JsonObject[];
}

/** The client events Loxo hooks into; Claude Code and Codex use the same names. */
export const CLIENT_HOOK_EVENTS = ['SessionStart', 'UserPromptSubmit', 'PostToolUse', 'PermissionRequest', 'Stop', 'SessionEnd'] as const;
export type ClientHookEvent = (typeof CLIENT_HOOK_EVENTS)[number];

/** The keys Loxo's hooks occupy, children before their parent. */
export const HOOK_KEYS = [...CLIENT_HOOK_EVENTS.map((event) => `hooks.${event}`), 'hooks'];

/**
 * `container.hooks` without the handlers `isOurs` recognizes, then with the
 * groups in `ours` appended. Other handlers keep their place, so a client
 * that keys approvals by position keeps the person's approvals. Lists left
 * empty stay; `pruneEmptyKeys` removes the ones connect created.
 */
export function mergeHooks(
  container: JsonObject,
  ours: Record<string, HookGroup[]> | null,
  isOurs: (handler: unknown) => boolean
): JsonObject {
  if (!ours && !isObject(container.hooks)) return container;
  const hooks: JsonObject = isObject(container.hooks) ? { ...container.hooks } : {};
  for (const [event, groups] of Object.entries(hooks)) {
    if (!Array.isArray(groups)) continue;
    hooks[event] = groups.flatMap((group) => {
      if (!isObject(group) || !Array.isArray(group.hooks) || !group.hooks.some(isOurs)) return [group];
      const others = group.hooks.filter((handler) => !isOurs(handler));
      return others.length > 0 ? [{ ...group, hooks: others }] : [];
    });
  }
  for (const [event, groups] of Object.entries(ours ?? {})) {
    hooks[event] = [...(Array.isArray(hooks[event]) ? (hooks[event] as unknown[]) : []), ...groups];
  }
  return { ...container, hooks };
}

function hasKey(settings: JsonObject, dotted: string): boolean {
  let node: unknown = settings;
  for (const key of dotted.split('.')) {
    if (!isObject(node) || !(key in node)) return false;
    node = node[key];
  }
  return true;
}

/** Of `keys` (dotted), the ones `settings` lacks; null settings lack them all. */
export function missingKeys(settings: JsonObject | null, keys: readonly string[]): string[] {
  return keys.filter((key) => !settings || !hasKey(settings, key));
}

/** Records the keys connect created in `file`, a file the person already had. */
export function rememberKeys(added: AddedConfig, file: string, keys: string[]): void {
  for (const key of keys) {
    const entry = `${file}#${key}`;
    if (!added.keys.includes(entry)) added.keys.push(entry);
  }
}

/** Whether connect created `key` of `file`, by creating the whole file or the key. */
export function createdKey(added: AddedConfig, file: string): (key: string) => boolean {
  return (key) => added.files.includes(file) || added.keys.includes(`${file}#${key}`);
}

function isEmptyContainer(value: unknown): boolean {
  return Array.isArray(value) ? value.length === 0 : isObject(value) && Object.keys(value).length === 0;
}

function withoutEmpty(settings: JsonObject, [key, ...rest]: string[]): JsonObject {
  if (key === undefined || !(key in settings)) return settings;
  const value = settings[key];
  if (rest.length > 0) {
    if (!isObject(value)) return settings;
    const inner = withoutEmpty(value, rest);
    return inner === value ? settings : { ...settings, [key]: inner };
  }
  if (!isEmptyContainer(value)) return settings;
  const { [key]: _empty, ...others } = settings;
  return others;
}

/**
 * `settings` without the `keys` (dotted, children before their parents) that
 * hold an empty list or object and that `created` says connect added. Copies
 * what it changes, so the object read from disk stays as it was.
 */
export function pruneEmptyKeys(settings: JsonObject, keys: readonly string[], created: (key: string) => boolean): JsonObject {
  return keys.reduce((result, key) => (created(key) ? withoutEmpty(result, key.split('.')) : result), settings);
}

/** `list` with `item` added at the end unless it is there; anything but a list counts as empty. */
export function withItem(list: unknown, item: string): unknown[] {
  const items = Array.isArray(list) ? (list as unknown[]) : [];
  return items.includes(item) ? items : [...items, item];
}

/** Whether `container.hooks` holds a handler `isOurs` recognizes. */
export function hasHook(container: JsonObject | null, isOurs: (handler: unknown) => boolean): boolean {
  const hooks = isObject(container?.hooks) ? container.hooks : {};
  return Object.values(hooks).some(
    (groups) => Array.isArray(groups) && groups.some((group) => isObject(group) && Array.isArray(group.hooks) && group.hooks.some(isOurs))
  );
}

export function readJsonOrNull(file: string): JsonObject | null {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
    return isObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function lineEnding(text: string): string {
  return text.includes('\r\n') ? '\r\n' : '\n';
}

/** Keeps `files` out of git through the repository's info/exclude, recording the lines it added. */
export async function excludeFromGit(root: string, files: string[], added: AddedConfig): Promise<boolean> {
  const missing: string[] = [];
  for (const relative of files) {
    if (!(await isIgnored(root, relative))) missing.push(`/${relative}`);
  }
  if (missing.length === 0) return false;
  const file = await excludeFile(root);
  const update = updateTextFile(file, (current) => {
    const text = current ?? '';
    const eol = lineEnding(text);
    const toAdd = [...(text.split(eol).includes(EXCLUDE_HEADER) ? [] : [EXCLUDE_HEADER]), ...missing];
    added.excludeLines.push(...toAdd.filter((line) => !added.excludeLines.includes(line)));
    const separator = text === '' || text.endsWith('\n') ? '' : eol;
    return `${text}${separator}${toAdd.join(eol)}${eol}`;
  });
  if (update.created) added.excludeFileCreated = true;
  return update.changed;
}

/**
 * Of the files connect created, the ones still there once Loxo's entries are
 * out: they hold the person's own settings now, so their info/exclude lines
 * and the header stay, and git keeps ignoring them as it did while connected.
 * Takes those lines out of `added` and returns the files.
 */
export function keepExcludedIfLeft(root: string, added: AddedConfig, files: readonly string[]): string[] {
  const left = files.filter((relative) => added.files.includes(relative) && fs.existsSync(path.join(root, relative)));
  if (left.length > 0) {
    const kept = new Set([EXCLUDE_HEADER, ...left.map((relative) => `/${relative}`)]);
    added.excludeLines = added.excludeLines.filter((line) => !kept.has(line));
  }
  return left;
}

/** Takes out the info/exclude lines `excludeFromGit` added. */
export async function includeInGit(root: string, added: AddedConfig): Promise<void> {
  if (added.excludeLines.length === 0) return;
  const file = await excludeFile(root);
  updateTextFile(file, (content) => {
    if (content === null) return null;
    const eol = lineEnding(content);
    const lines = content.split(eol);
    for (const line of added.excludeLines) {
      const index = lines.lastIndexOf(line);
      if (index !== -1) lines.splice(index, 1);
    }
    const next = lines.join(eol);
    return next.trim() === '' && added.excludeFileCreated ? null : next;
  });
}

export function removeDirsIfEmpty(root: string, dirs: string[]): void {
  // Deepest first, so a folder emptied by removing its child goes too.
  for (const dir of [...dirs].sort((a, b) => b.split('/').length - a.split('/').length)) {
    const full = path.join(root, dir);
    if (fs.existsSync(full) && fs.readdirSync(full).length === 0) fs.rmdirSync(full);
  }
}

/** Characters a double-quoted path cannot carry safely through PowerShell and cmd. */
const UNSAFE_IN_WINDOWS_QUOTES = /["$`%!\r\n]/;

/**
 * A file path as one shell word, for settings whose command the client hands
 * to a shell: single quotes on POSIX shells, double quotes on Windows, where
 * both PowerShell and cmd read them.
 */
export function quotePathForShell(file: string, platform: NodeJS.Platform = process.platform): string {
  const forward = file.replace(/\\/g, '/');
  if (platform === 'win32') {
    if (UNSAFE_IN_WINDOWS_QUOTES.test(forward)) {
      throw new CliError(
        `Loxo's folder ${forward} has characters a command line cannot carry safely; set LOXO_HOME to a plain folder and run the command again`
      );
    }
    return `"${forward}"`;
  }
  return `'${forward.replace(/'/g, `'\\''`)}'`;
}

/** The loxo commands agents run without asking; disconnect and the others still ask. */
export const AGENT_COMMANDS = ['files', 'open', 'draft', 'publish'] as const;

/** How agents and client settings run the installed loxo script; the same text everywhere, so allow rules match it. */
export function loxoCommandLine(script: string, platform: NodeJS.Platform = process.platform): string {
  return `node ${quotePathForShell(script, platform)}`;
}
