import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RESOURCE_NAME_EXAMPLE } from '@swarmdev/shared';
import { CliError, samePath, type AddedConfig } from './context';
import { readTextOrNull } from './files';
import { isTracked } from './git';
import type { HookEventName } from './hook-clients';
import {
  AGENT_COMMANDS,
  createdKey,
  excludeFromGit,
  hasHook,
  HOOK_KEYS,
  includeInGit,
  isObject,
  keepExcludedIfLeft,
  loxoCommandLine,
  mergeHooks,
  missingKeys,
  pruneEmptyKeys,
  readJsonFile,
  readJsonOrNull,
  rememberKeys,
  removeDirsIfEmpty,
  updateJsonFile,
  updateTextFile,
  type ClientHookEvent,
  type HookGroup,
} from './settings-files';

/**
 * Codex settings `loxo connect` writes into a checkout: the MCP server in a
 * marked block of .codex/config.toml, with its tools approved so Codex runs
 * them without asking, Loxo's hooks in .codex/hooks.json, and in
 * .codex/rules/loxo.rules a rule that runs the shared-file commands without
 * asking. Codex reads a project's .codex folder only after the person trusted
 * the project, and runs hooks only after they approved them. All three files
 * stay out of git through the repository's info/exclude.
 */

const CODEX_DIR = '.codex';
const CONFIG_FILE = '.codex/config.toml';
const HOOKS_FILE = '.codex/hooks.json';
const RULES_DIR = '.codex/rules';
const RULES_FILE = '.codex/rules/loxo.rules';
const RULES_HEADER = '# Added by loxo connect: Codex runs the Loxo shared-file commands without asking. loxo disconnect removes this file.';
const BLOCK_START = '# >>> loxo connect: the Loxo MCP server; loxo disconnect removes this block';
const BLOCK_END = '# <<< loxo connect';
const TOOL_MATCHER = 'Bash|apply_patch';
const OTHER_LOXO_SERVER = /^\s*\[\s*mcp_servers\s*\.\s*(?:loxo|"loxo"|'loxo')\s*\]/m;

export interface CodexMcpEntry {
  url: string;
  /** Prints the Authorization header; Codex runs it through the system shell. */
  headersHelper: string;
}

/** A TOML basic string, also a valid string in the rules file; JSON's escapes are valid in both. */
function tomlString(value: string): string {
  return JSON.stringify(value);
}

/** Where Loxo's block sits in `text`, including the line break after its end marker. */
function findBlock(text: string): { start: number; end: number } | null {
  const start = text.indexOf(BLOCK_START);
  if (start === -1) return null;
  const marker = text.indexOf(BLOCK_END, start);
  if (marker === -1) {
    throw new CliError(`${CONFIG_FILE} has the start of Loxo's block but not its end; remove the block and run the command again`);
  }
  let end = marker + BLOCK_END.length;
  if (text.startsWith('\r\n', end)) end += 2;
  else if (text.startsWith('\n', end)) end += 1;
  return { start, end };
}

/** config.toml with Loxo's block set to `entry`, or taken out for null. */
export function withServerBlock(current: string | null, entry: CodexMcpEntry | null): string | null {
  const text = current ?? '';
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const block = findBlock(text);
  if (!entry) {
    if (!block) return current;
    let begin = block.start;
    // The blank line connect put before the block goes with it.
    if (text.slice(0, begin).endsWith(eol + eol)) begin -= eol.length;
    return text.slice(0, begin) + text.slice(block.end);
  }
  const outside = block ? text.slice(0, block.start) + text.slice(block.end) : text;
  if (OTHER_LOXO_SERVER.test(outside)) {
    throw new CliError(`${CONFIG_FILE} already defines an MCP server named loxo; remove it, then run loxo connect again`);
  }
  const lines = [
    BLOCK_START,
    '[mcp_servers.loxo]',
    `url = ${tomlString(entry.url)}`,
    `http_headers_helper = ${tomlString(entry.headersHelper)}`,
    // Codex otherwise asks before each Loxo tool call, and codex exec refuses them.
    'default_tools_approval_mode = "approve"',
    BLOCK_END,
  ].join(eol) + eol;
  if (block) return text.slice(0, block.start) + lines + text.slice(block.end);
  if (text === '') return lines;
  const separator = text.endsWith(eol + eol) ? '' : text.endsWith('\n') ? eol : eol + eol;
  return text + separator + lines;
}

/** Loxo's hooks. Codex hands each command to the session's shell, so the script path is quoted for it. */
function loxoHooks(script: string): Record<ClientHookEvent, HookGroup[]> {
  const handler = (event: HookEventName, extra: Record<string, unknown> = {}) => ({
    type: 'command',
    command: `${loxoCommandLine(script)} hook ${event} --client codex`,
    timeout: 10,
    ...extra,
  });
  return {
    SessionStart: [{ hooks: [handler('session-start')] }],
    UserPromptSubmit: [{ hooks: [handler('prompt')] }],
    PostToolUse: [{ matcher: TOOL_MATCHER, hooks: [handler('tool')] }],
    PermissionRequest: [{ hooks: [handler('permission', { async: true })] }],
    Stop: [{ hooks: [handler('stop')] }],
    // Codex holds SessionEnd hooks to one to three seconds.
    SessionEnd: [{ hooks: [handler('session-end', { timeout: 2 })] }],
  };
}

/**
 * The rules file: the agent's `node <script> files|open|draft|publish ...`
 * runs without asking. Codex reads the command out of its shell wrapper and
 * matches the words, so the script is listed as briefings spell it, and with
 * backslashes on Windows. `host_executable` lets an absolute path to this
 * computer's node count as `node`.
 */
export function codexRules(script: string, nodePath: string, platform: NodeJS.Platform = process.platform): string {
  const forward = script.replace(/\\/g, '/');
  const spellings = platform === 'win32' ? [forward, forward.replace(/\//g, '\\')] : [forward];
  const scriptPattern = spellings.length === 1 ? tomlString(forward) : `[${spellings.map(tomlString).join(', ')}]`;
  const commands = AGENT_COMMANDS.map((command) => tomlString(command)).join(', ');
  return [
    RULES_HEADER,
    `host_executable(name = "node", paths = [${tomlString(nodePath)}])`,
    'prefix_rule(',
    `    pattern = ["node", ${scriptPattern}, [${commands}]],`,
    '    decision = "allow",',
    '    justification = "Loxo shared files: list, open, draft and publish them through the team\'s git remote",',
    `    match = [["node", ${tomlString(forward)}, "open", ${tomlString(RESOURCE_NAME_EXAMPLE)}]],`,
    `    not_match = [["node", ${tomlString(forward)}, "disconnect"]],`,
    ')',
    '',
  ].join('\n');
}

function isLoxoHook(handler: unknown): boolean {
  return isObject(handler) && typeof handler.command === 'string' && /loxo\.mjs["']? hook /.test(handler.command);
}

async function assertUntracked(root: string): Promise<void> {
  for (const relative of [CONFIG_FILE, HOOKS_FILE, RULES_FILE]) {
    if (await isTracked(root, relative)) {
      throw new CliError(
        `This repository commits ${relative}. Loxo only writes settings that stay out of git, so it cannot connect Codex here yet.`
      );
    }
  }
}

/** Fails before anything is written or redeemed when this checkout cannot take Loxo's settings. */
export async function checkCodex(root: string): Promise<void> {
  await assertUntracked(root);
  withServerBlock(readTextOrNull(path.join(root, CONFIG_FILE)), { url: 'http://localhost', headersHelper: 'node' });
  readJsonFile(path.join(root, HOOKS_FILE));
  assertRulesOurs(readTextOrNull(path.join(root, RULES_FILE)));
}

function assertRulesOurs(current: string | null): void {
  if (current !== null && !current.startsWith(RULES_HEADER)) {
    throw new CliError(`${RULES_FILE} exists and was not written by Loxo; rename it, then run loxo connect again`);
  }
}

function remember(list: string[], relative: string): void {
  if (!list.includes(relative)) list.push(relative);
}

/** Adds or refreshes Loxo's entries, keeping everything else. Returns the files it changed. */
export async function applyCodex(root: string, entry: CodexMcpEntry, script: string, added: AddedConfig): Promise<string[]> {
  await assertUntracked(root);
  const changed: string[] = [];
  const dir = path.join(root, CODEX_DIR);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir);
    remember(added.dirs, CODEX_DIR);
  }
  const config = updateTextFile(path.join(root, CONFIG_FILE), (current) => withServerBlock(current, entry));
  if (config.created) remember(added.files, CONFIG_FILE);
  if (config.changed) changed.push(CONFIG_FILE);
  let hookKeys: string[] = [];
  const hooks = updateJsonFile(path.join(root, HOOKS_FILE), (current) => {
    hookKeys = missingKeys(current, HOOK_KEYS);
    return mergeHooks(current ?? {}, loxoHooks(script), isLoxoHook);
  });
  if (hooks.created) remember(added.files, HOOKS_FILE);
  else rememberKeys(added, HOOKS_FILE, hookKeys);
  if (hooks.changed) changed.push(HOOKS_FILE);
  const rulesDir = path.join(root, RULES_DIR);
  if (!fs.existsSync(rulesDir)) {
    fs.mkdirSync(rulesDir);
    remember(added.dirs, RULES_DIR);
  }
  const rules = updateTextFile(path.join(root, RULES_FILE), (current) => {
    assertRulesOurs(current);
    return codexRules(script, process.execPath);
  });
  if (rules.created) remember(added.files, RULES_FILE);
  if (rules.changed) changed.push(RULES_FILE);
  if (await excludeFromGit(root, [CONFIG_FILE, HOOKS_FILE, RULES_FILE], added)) changed.push('.git/info/exclude');
  return changed;
}

/** Removes exactly what connect added. */
export async function removeCodex(root: string, added: AddedConfig): Promise<string[]> {
  const ours = (relative: string) => added.files.includes(relative);
  updateTextFile(path.join(root, CONFIG_FILE), (current) => {
    const next = withServerBlock(current, null);
    return next !== null && next.trim() === '' && ours(CONFIG_FILE) ? null : next;
  });
  updateJsonFile(path.join(root, HOOKS_FILE), (current) => {
    if (!current) return current;
    const next = pruneEmptyKeys(mergeHooks(current, null, isLoxoHook), HOOK_KEYS, createdKey(added, HOOKS_FILE));
    return Object.keys(next).length === 0 && ours(HOOKS_FILE) ? null : next;
  });
  updateTextFile(path.join(root, RULES_FILE), (current) => (current?.startsWith(RULES_HEADER) ? null : current));
  removeDirsIfEmpty(root, added.dirs);
  const kept = keepExcludedIfLeft(root, added, [CONFIG_FILE, HOOKS_FILE, RULES_FILE]);
  await includeInGit(root, added);
  return kept;
}

/** Whether Loxo's MCP server and hooks are in place, for `loxo status`. */
export function codexConfigured(root: string): boolean {
  const config = readTextOrNull(path.join(root, CONFIG_FILE)) ?? '';
  const rules = readTextOrNull(path.join(root, RULES_FILE)) ?? '';
  return config.includes(BLOCK_START) && hasHook(readJsonOrNull(path.join(root, HOOKS_FILE)), isLoxoHook) && rules.startsWith(RULES_HEADER);
}

const PROJECT_HEADER = /^\s*\[\s*projects\s*\.\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)')\s*\]\s*(?:#.*)?$/;

function projectKey(match: RegExpExecArray): string | null {
  if (match[2] !== undefined) return match[2];
  try {
    return JSON.parse(`"${match[1]}"`) as string;
  } catch {
    return null;
  }
}

/**
 * Whether Codex trusts this checkout, from the person's Codex config. Codex
 * ignores a project's .codex folder until then. Read only.
 */
export function codexTrust(root: string, env: NodeJS.ProcessEnv): 'trusted' | 'untrusted' | 'unknown' {
  let text: string | null;
  try {
    text = readTextOrNull(path.join(env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'config.toml'));
  } catch {
    return 'unknown';
  }
  if (text === null) return 'unknown';
  let inProject = false;
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*\[/.test(line)) {
      const match = PROJECT_HEADER.exec(line);
      const key = match ? projectKey(match) : null;
      inProject = key !== null && samePath(key, root);
    } else if (inProject && /^\s*trust_level\s*=\s*"trusted"\s*(?:#.*)?$/.test(line)) {
      return 'trusted';
    }
  }
  return 'untrusted';
}
