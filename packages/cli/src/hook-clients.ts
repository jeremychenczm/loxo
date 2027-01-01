import fs from 'node:fs';
import path from 'node:path';
import type { ClientName } from './context';

/**
 * What differs between clients in a hook: where the project is, and which
 * files a tool call touched. Both clients send the same field names on stdin
 * and read the same output shapes, so parsing and output are shared.
 */

export const HOOK_EVENT_NAMES = ['session-start', 'prompt', 'tool', 'permission', 'stop', 'session-end'] as const;
export type HookEventName = (typeof HOOK_EVENT_NAMES)[number];

/** One hook invocation's stdin, reduced to what Loxo uses. Unknown fields are ignored. */
export interface ClientEvent {
  sessionId: string;
  /** Set for a subagent, which shares its parent's session id. */
  agentId: string | null;
  agentType: string | null;
  cwd: string | null;
  source: string | null;
  reason: string | null;
  stopHookActive: boolean;
  toolName: string | null;
  toolInput: Record<string, unknown>;
}

export interface ToolPath {
  /** As the client reported it: absolute, or relative to the event's cwd. */
  path: string;
  action: 'read' | 'edit';
}

type JsonObject = Record<string, unknown>;

function isObject(value: unknown): value is JsonObject {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function parseClientEvent(raw: string): ClientEvent | null {
  let data: unknown;
  try {
    data = raw.trim() ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
  if (!isObject(data)) return null;
  const text = (key: string): string | null => {
    const value = data[key];
    return typeof value === 'string' && value !== '' ? value : null;
  };
  const sessionId = text('session_id');
  if (!sessionId) return null;
  return {
    sessionId,
    agentId: text('agent_id'),
    agentType: text('agent_type'),
    cwd: text('cwd'),
    source: text('source'),
    reason: text('reason'),
    stopHookActive: data.stop_hook_active === true,
    toolName: text('tool_name'),
    toolInput: isObject(data.tool_input) ? data.tool_input : {},
  };
}

const CONTEXT_EVENT: Partial<Record<HookEventName, string>> = {
  'session-start': 'SessionStart',
  prompt: 'UserPromptSubmit',
  tool: 'PostToolUse',
};

/** The JSON to print for a reply, or null to print nothing. */
export function hookOutput(event: HookEventName, reply: { context: string | null; block: string | null }): string | null {
  if (event === 'stop') return reply.block ? JSON.stringify({ decision: 'block', reason: reply.block }) : null;
  const hookEventName = CONTEXT_EVENT[event];
  if (!hookEventName || !reply.context) return null;
  return JSON.stringify({ hookSpecificOutput: { hookEventName, additionalContext: reply.context } });
}

const CLAUDE_CODE_TOOLS: Readonly<Record<string, { field: string; action: ToolPath['action'] }>> = {
  Read: { field: 'file_path', action: 'read' },
  Edit: { field: 'file_path', action: 'edit' },
  MultiEdit: { field: 'file_path', action: 'edit' },
  Write: { field: 'file_path', action: 'edit' },
  NotebookEdit: { field: 'notebook_path', action: 'edit' },
};

function claudeCodePaths(event: ClientEvent): ToolPath[] {
  const tool = event.toolName ? CLAUDE_CODE_TOOLS[event.toolName] : undefined;
  const value = tool ? event.toolInput[tool.field] : undefined;
  return tool && typeof value === 'string' && value ? [{ path: value, action: tool.action }] : [];
}

const PATCH_FILE_LINE = /^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/;
const MAX_SHELL_CANDIDATES = 64;
const MAX_SHELL_PATHS = 20;

function patchText(input: JsonObject): string {
  for (const key of ['command', 'input', 'patch']) {
    if (typeof input[key] === 'string') return input[key] as string;
  }
  return '';
}

/** Files named in an apply_patch call's file headers. */
export function patchPaths(patch: string): string[] {
  const paths: string[] = [];
  for (const line of patch.split(/\r?\n/)) {
    const match = PATCH_FILE_LINE.exec(line.trim());
    const file = match?.[1]?.trim();
    if (file && !paths.includes(file)) paths.push(file);
  }
  return paths;
}

/**
 * Splits a command line into words, honoring quotes; shell operators end a
 * word and are dropped. Backslashes escape only where the shell uses them so.
 */
export function shellWords(command: string, escapes: boolean): string[] {
  const words: string[] = [];
  let current = '';
  let inWord = false;
  let quote: string | null = null;
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!;
    if (quote) {
      if (ch === quote) quote = null;
      else if (escapes && quote === '"' && ch === '\\' && '"\\$`'.includes(command[i + 1] ?? '')) current += command[++i];
      else current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      inWord = true;
    } else if (escapes && ch === '\\' && i + 1 < command.length) {
      current += command[++i];
      inWord = true;
    } else if (/\s/.test(ch) || '|&;<>()'.includes(ch)) {
      if (inWord) words.push(current);
      current = '';
      inWord = false;
    } else {
      current += ch;
      inWord = true;
    }
  }
  if (inWord) words.push(current);
  return words;
}

/**
 * Files a shell command names that exist, taken as read: Codex reads files
 * through commands such as `sed -n 1,80p src/a.ts`. A quoted script passed
 * to a nested shell is split once more.
 */
export function shellReadPaths(command: string, cwd: string, escapes = process.platform !== 'win32'): string[] {
  const words = shellWords(command, escapes).flatMap((word) => (/\s/.test(word) ? [word, ...shellWords(word, escapes)] : [word]));
  const found: string[] = [];
  let checked = 0;
  for (const word of words) {
    if (found.length >= MAX_SHELL_PATHS || checked >= MAX_SHELL_CANDIDATES) break;
    const candidate = word.startsWith('-') ? (word.includes('=') ? word.slice(word.indexOf('=') + 1) : '') : word;
    if (!candidate || /[*?\r\n]/.test(candidate) || candidate.includes('://') || candidate.length > 1000) continue;
    checked += 1;
    try {
      if (fs.statSync(path.resolve(cwd, candidate)).isFile() && !found.includes(candidate)) found.push(candidate);
    } catch {
      // Not a file; most words of a command are not.
    }
  }
  return found;
}

function codexPaths(event: ClientEvent, cwd: string): ToolPath[] {
  if (event.toolName === 'apply_patch') {
    return patchPaths(patchText(event.toolInput)).map((file) => ({ path: file, action: 'edit' }));
  }
  if (event.toolName === 'Bash' && typeof event.toolInput.command === 'string') {
    return shellReadPaths(event.toolInput.command, cwd).map((file) => ({ path: file, action: 'read' }));
  }
  return [];
}

export interface HookClient {
  /** The directory the agent works in, to find its repository's connection. */
  projectDir(event: ClientEvent, env: NodeJS.ProcessEnv): string | null;
  /** Files the tool call read or changed. */
  toolPaths(event: ClientEvent, cwd: string): ToolPath[];
}

export const HOOK_CLIENTS: Readonly<Record<ClientName, HookClient>> = {
  'claude-code': {
    projectDir: (event, env) => env.CLAUDE_PROJECT_DIR || event.cwd,
    toolPaths: (event) => claudeCodePaths(event),
  },
  codex: {
    projectDir: (event) => event.cwd,
    toolPaths: codexPaths,
  },
};
