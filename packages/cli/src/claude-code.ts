import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CliError, type AddedConfig } from './context';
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
  withItem,
  type ClientHookEvent,
  type HookGroup,
  type JsonObject,
} from './settings-files';
import { isTracked } from './git';
import type { HookEventName } from './hook-clients';

/**
 * Claude Code settings `loxo connect` writes into a checkout: the MCP server
 * in .mcp.json, and in .claude/settings.local.json its approval, rules that
 * run its tools and the shared-file commands without asking each time, and
 * Loxo's hooks. Both files stay
 * out of git through the repository's info/exclude; .gitignore is never touched.
 */

export const SERVER_NAME = 'loxo';
const MCP_FILE = '.mcp.json';
const SETTINGS_DIR = '.claude';
const SETTINGS_FILE = '.claude/settings.local.json';
const TOOL_MATCHER = 'Read|Edit|Write|MultiEdit|NotebookEdit';
/** Matches every tool of Loxo's MCP server; a deny rule the person writes still wins. */
const ALLOW_RULE = `mcp__${SERVER_NAME}`;
/** A command rule connect wrote, whichever Loxo home it points at. */
const COMMAND_RULE = /^(?:Bash|PowerShell)\(node (?:"[^"]*|'[^']*)[\\/]loxo\.mjs["'] (?:files|open|draft|publish) \*\)$/;
/** Keys connect may add to each file, children before their parents. */
const MCP_KEYS = ['mcpServers'];
const SETTINGS_KEYS = [...HOOK_KEYS, 'permissions.allow', 'permissions', 'enabledMcpjsonServers'];

export interface McpEntry {
  url: string;
  /** Prints the Authorization header; Claude Code runs it before connecting. */
  headersHelper: string;
}

/**
 * Loxo's hooks, in exec form: `node` gets the script and its arguments
 * directly, with no shell in between to quote for. Timeouts are in seconds.
 */
function loxoHooks(script: string): Record<ClientHookEvent, HookGroup[]> {
  const file = script.replace(/\\/g, '/');
  const handler = (event: HookEventName, extra: JsonObject = {}): JsonObject => ({
    type: 'command',
    command: 'node',
    args: [file, 'hook', event, '--client', 'claude-code'],
    timeout: 10,
    ...extra,
  });
  return {
    SessionStart: [{ hooks: [handler('session-start')] }],
    UserPromptSubmit: [{ hooks: [handler('prompt')] }],
    PostToolUse: [{ matcher: TOOL_MATCHER, hooks: [handler('tool')] }],
    PermissionRequest: [{ hooks: [handler('permission', { async: true })] }],
    Stop: [{ hooks: [handler('stop')] }],
    SessionEnd: [{ hooks: [handler('session-end', { timeout: 2 })] }],
  };
}

/**
 * Rules that let the agent run the shared-file commands exactly as its
 * briefing spells them. Claude Code matches the text literally up to the
 * trailing wildcard and checks each part of a compound command on its own.
 */
export function commandRules(script: string, platform: NodeJS.Platform = process.platform): string[] {
  const line = loxoCommandLine(script, platform);
  const tools = platform === 'win32' ? ['Bash', 'PowerShell'] : ['Bash'];
  return tools.flatMap((tool) => AGENT_COMMANDS.map((command) => `${tool}(${line} ${command} *)`));
}

function isCommandRule(rule: unknown): boolean {
  return typeof rule === 'string' && COMMAND_RULE.test(rule);
}

/** `allow` with Loxo's rules for `script`; rules for another Loxo home go, the rest keep their place. */
function withCommandRules(allow: unknown, script: string): unknown[] {
  const wanted = [ALLOW_RULE, ...commandRules(script)];
  const kept = (Array.isArray(allow) ? (allow as unknown[]) : []).filter((rule) => !isCommandRule(rule) || wanted.includes(rule as string));
  return [...kept, ...wanted.filter((rule) => !kept.includes(rule))];
}

/** A hook handler `loxo connect` wrote, whichever Loxo home it points at. */
function isLoxoHook(handler: unknown): boolean {
  if (!isObject(handler) || !Array.isArray(handler.args)) return false;
  const [script, command] = handler.args as unknown[];
  return typeof script === 'string' && /[\\/]loxo\.mjs$/.test(script) && command === 'hook';
}

/** `settings` without Loxo's hooks, then with the ones for `script` when given; other hooks keep their place. */
export function withLoxoHooks(settings: JsonObject, script: string | null): JsonObject {
  return mergeHooks(settings, script ? loxoHooks(script) : null, isLoxoHook);
}

async function assertUntracked(root: string): Promise<void> {
  for (const relative of [MCP_FILE, SETTINGS_FILE]) {
    if (await isTracked(root, relative)) {
      throw new CliError(
        `This repository commits ${relative}. Loxo only writes settings that stay out of git, so it cannot connect here yet.`
      );
    }
  }
}

/** Fails before anything is written or redeemed when this checkout cannot take Loxo's settings. */
export async function checkClaudeCode(root: string): Promise<void> {
  await assertUntracked(root);
  for (const relative of [MCP_FILE, SETTINGS_FILE]) readJsonFile(path.join(root, relative));
}

function remember(list: string[], relative: string): void {
  if (!list.includes(relative)) list.push(relative);
}

/**
 * Adds or refreshes Loxo's entries, keeping everything else in both files.
 * `script` is the installed loxo script the hooks run. Returns the files it changed.
 */
export async function applyClaudeCode(root: string, entry: McpEntry, script: string, added: AddedConfig): Promise<string[]> {
  await assertUntracked(root);
  const changed: string[] = [];

  // Keys are read on the attempt that wrote the file; an update retries when another program wrote it meanwhile.
  let mcpKeys: string[] = [];
  const mcp = updateJsonFile(path.join(root, MCP_FILE), (current) => {
    mcpKeys = missingKeys(current, MCP_KEYS);
    const servers = isObject(current?.mcpServers) ? current.mcpServers : {};
    return {
      ...(current ?? {}),
      mcpServers: { ...servers, [SERVER_NAME]: { type: 'http', url: entry.url, headersHelper: entry.headersHelper } },
    };
  });
  if (mcp.created) remember(added.files, MCP_FILE);
  else rememberKeys(added, MCP_FILE, mcpKeys);
  if (mcp.changed) changed.push(MCP_FILE);

  const settingsDir = path.join(root, SETTINGS_DIR);
  if (!fs.existsSync(settingsDir)) {
    fs.mkdirSync(settingsDir);
    remember(added.dirs, SETTINGS_DIR);
  }
  let settingsKeys: string[] = [];
  const settings = updateJsonFile(path.join(root, SETTINGS_FILE), (current) => {
    settingsKeys = missingKeys(current, SETTINGS_KEYS);
    const base = current ?? {};
    const permissions = isObject(base.permissions) ? base.permissions : {};
    return withLoxoHooks(
      {
        ...base,
        enabledMcpjsonServers: withItem(base.enabledMcpjsonServers, SERVER_NAME),
        permissions: { ...permissions, allow: withCommandRules(permissions.allow, script) },
      },
      script
    );
  });
  if (settings.created) remember(added.files, SETTINGS_FILE);
  else rememberKeys(added, SETTINGS_FILE, settingsKeys);
  if (settings.changed) changed.push(SETTINGS_FILE);

  if (await excludeFromGit(root, [MCP_FILE, SETTINGS_FILE], added)) changed.push('.git/info/exclude');
  return changed;
}

/** Removes exactly what connect added; settings the person had before stay as they were. */
export async function removeClaudeCode(root: string, added: AddedConfig): Promise<string[]> {
  const ours = (relative: string) => added.files.includes(relative);
  updateJsonFile(path.join(root, MCP_FILE), (current) => {
    if (!current || !isObject(current.mcpServers) || !(SERVER_NAME in current.mcpServers)) return current;
    const { [SERVER_NAME]: _ours, ...others } = current.mcpServers;
    const next = pruneEmptyKeys({ ...current, mcpServers: others }, MCP_KEYS, createdKey(added, MCP_FILE));
    return Object.keys(next).length === 0 && ours(MCP_FILE) ? null : next;
  });
  updateJsonFile(path.join(root, SETTINGS_FILE), (current) => {
    if (!current) return current;
    let next = withLoxoHooks(current, null);
    const enabled = next.enabledMcpjsonServers;
    if (Array.isArray(enabled)) next = { ...next, enabledMcpjsonServers: enabled.filter((name) => name !== SERVER_NAME) };
    const permissions = next.permissions;
    if (isObject(permissions) && Array.isArray(permissions.allow)) {
      const allow = permissions.allow.filter((rule) => rule !== ALLOW_RULE && !isCommandRule(rule));
      next = { ...next, permissions: { ...permissions, allow } };
    }
    next = pruneEmptyKeys(next, SETTINGS_KEYS, createdKey(added, SETTINGS_FILE));
    return Object.keys(next).length === 0 && ours(SETTINGS_FILE) ? null : next;
  });
  removeDirsIfEmpty(root, added.dirs);
  const kept = keepExcludedIfLeft(root, added, [MCP_FILE, SETTINGS_FILE]);
  await includeInGit(root, added);
  return kept;
}

/** Whether Loxo's MCP server and hooks are in place, for `loxo status`. */
export function claudeCodeConfigured(root: string): boolean {
  const mcp = readJsonOrNull(path.join(root, MCP_FILE));
  const settings = readJsonOrNull(path.join(root, SETTINGS_FILE));
  const servers = isObject(mcp?.mcpServers) ? mcp.mcpServers : {};
  const enabled = Array.isArray(settings?.enabledMcpjsonServers) ? settings.enabledMcpjsonServers : [];
  const permissions = isObject(settings?.permissions) ? settings.permissions : {};
  const allow = Array.isArray(permissions.allow) ? permissions.allow : [];
  return SERVER_NAME in servers && enabled.includes(SERVER_NAME) && hasHook(settings, isLoxoHook) && allow.some(isCommandRule);
}

function claudeConfigFile(env: NodeJS.ProcessEnv): string {
  return path.join(env.CLAUDE_CONFIG_DIR ?? os.homedir(), '.claude.json');
}

function trustKey(p: string): string {
  const normalized = path.resolve(p).replace(/\\/g, '/');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

/**
 * Whether Claude Code has trusted this folder, or a folder it is in. Until the
 * trust prompt was accepted, Claude Code does not run a server's header
 * helper, so the Loxo tools cannot authenticate. Read only; Loxo never
 * records trust itself.
 */
export function claudeCodeTrust(root: string, env: NodeJS.ProcessEnv): 'trusted' | 'untrusted' | 'unknown' {
  let config: unknown;
  try {
    config = JSON.parse(fs.readFileSync(claudeConfigFile(env), 'utf8'));
  } catch {
    return 'unknown';
  }
  const projects = isObject(config) && isObject(config.projects) ? config.projects : {};
  const trusted = new Set(
    Object.entries(projects)
      .filter(([, value]) => isObject(value) && value.hasTrustDialogAccepted === true)
      .map(([key]) => trustKey(key))
  );
  for (let dir = path.resolve(root); ; dir = path.dirname(dir)) {
    if (trusted.has(trustKey(dir))) return 'trusted';
    if (path.dirname(dir) === dir) return 'untrusted';
  }
}
