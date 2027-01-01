import { resourceNameProblem } from '@swarmdev/shared';
import { connect, disconnect, pause, resume, status, token } from './commands';
import { CLIENT_NAMES, CliError, type ClientName, type Context } from './context';
import { listFiles, openFiles, publishFiles, startDraft } from './file-commands';
import { runHook } from './hook';
import { VERSION } from './version';

export { VERSION };

const USAGE = `Usage: loxo <command>

Commands:
  connect <code> [--server <url>] [--client claude-code|codex] [--name <label>]
                 Connect the coding agent in this repository to a Loxo project
  status         Show this repository's Loxo connection
  pause          Stop sharing and receiving anything until you resume
  resume         Start sharing again; you resume on the web, and this computer follows
  disconnect [--client claude-code|codex]
                 Revoke the connection and remove Loxo's settings from this repository

Shared files:
  files [name]   List the project's shared files, or show one
  open <name> [version]
                 Fetch a version, the latest by default, into .loxo/files/snapshots
  draft <name> [--restart]
                 Start the next version in .loxo/files/drafts from the latest one
  publish <name> [--note <text>] [--description <text>] [--input <name>@<version>]... [--remove-missing]
                 Publish the draft as the next version

With both Claude Code and Codex connected here, --client picks the connection
the shared-file commands and disconnect act for.`;

const VALUE_FLAGS = new Set(['server', 'client', 'name', 'note', 'description']);
const LIST_FLAGS = new Set(['input']);
const SWITCHES = new Set(['help', 'version', 'restart', 'remove-missing']);
const GLOBAL_FLAGS = ['help', 'version'];

class UsageError extends CliError {}

interface Parsed {
  positional: string[];
  flags: Map<string, string | true>;
  lists: Map<string, string[]>;
}

function parse(args: string[]): Parsed {
  const positional: string[] = [];
  const flags = new Map<string, string | true>();
  const lists = new Map<string, string[]>();
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (!arg.startsWith('--')) {
      positional.push(arg);
      continue;
    }
    const [name, inline] = arg.slice(2).split(/=(.*)/s, 2) as [string, string | undefined];
    if (VALUE_FLAGS.has(name) || LIST_FLAGS.has(name)) {
      const value = inline ?? args[i + 1];
      if (value === undefined || (inline === undefined && value.startsWith('--'))) throw new UsageError(`--${name} needs a value`);
      if (inline === undefined) i += 1;
      if (LIST_FLAGS.has(name)) lists.set(name, [...(lists.get(name) ?? []), value]);
      else flags.set(name, value);
    } else if (SWITCHES.has(name) && inline === undefined) {
      flags.set(name, true);
    } else {
      throw new UsageError(`Unknown option --${name}`);
    }
  }
  return { positional, flags, lists };
}

function stringFlag(parsed: Parsed, name: string): string | undefined {
  const value = parsed.flags.get(name);
  return typeof value === 'string' ? value : undefined;
}

/** A one-line text option, trimmed; empty counts as not given. */
function textFlag(parsed: Parsed, name: string): string | null {
  const value = stringFlag(parsed, name)?.trim();
  return value ? value : null;
}

function expectArgs(parsed: Parsed, count: number, usage: string, optional = 0): void {
  const given = parsed.positional.length - 1;
  if (given < count || given > count + optional) throw new UsageError(`Usage: loxo ${usage}`);
}

function allowFlags(parsed: Parsed, command: string, allowed: readonly string[]): void {
  for (const name of [...parsed.flags.keys(), ...parsed.lists.keys()]) {
    if (!allowed.includes(name) && !GLOBAL_FLAGS.includes(name)) throw new UsageError(`loxo ${command} does not take --${name}`);
  }
}

function clientFlag(parsed: Parsed): ClientName | null {
  const client = stringFlag(parsed, 'client');
  if (client === undefined) return null;
  if (!(CLIENT_NAMES as readonly string[]).includes(client)) throw new UsageError(`--client must be one of: ${CLIENT_NAMES.join(', ')}`);
  return client as ClientName;
}

function resourceArg(value: string): string {
  const problem = resourceNameProblem(value);
  if (problem) throw new UsageError(problem);
  return value;
}

function versionArg(value: string): number {
  const match = /^v?([1-9][0-9]{0,8})$/.exec(value);
  if (!match) throw new UsageError(`${value} is not a version number; give one such as 2 or v2`);
  return Number(match[1]);
}

/** `--input orders/export-example@2`: a version the published files were made from. */
function inputArg(value: string): { name: string; version: number } {
  const at = value.lastIndexOf('@');
  if (at <= 0) throw new UsageError(`--input takes <name>@<version>, such as orders/export-example@2, not ${value}`);
  return { name: resourceArg(value.slice(0, at)), version: versionArg(value.slice(at + 1)) };
}

async function dispatch(ctx: Context, parsed: Parsed): Promise<void> {
  const [command] = parsed.positional;
  const args = parsed.positional.slice(1);
  switch (command) {
    case 'connect': {
      expectArgs(parsed, 1, 'connect <code> [--server <url>] [--client claude-code|codex] [--name <label>]');
      allowFlags(parsed, command, ['server', 'client', 'name']);
      await connect(ctx, {
        code: args[0]!,
        server: stringFlag(parsed, 'server'),
        client: clientFlag(parsed) ?? undefined,
        name: stringFlag(parsed, 'name'),
      });
      return;
    }
    case 'status':
      expectArgs(parsed, 0, 'status');
      allowFlags(parsed, command, []);
      return status(ctx);
    case 'pause':
    case 'resume':
      expectArgs(parsed, 0, command);
      allowFlags(parsed, command, []);
      return command === 'pause' ? pause(ctx) : resume(ctx);
    case 'disconnect':
      expectArgs(parsed, 0, 'disconnect [--client claude-code|codex]');
      allowFlags(parsed, command, ['client']);
      return disconnect(ctx, { client: clientFlag(parsed) ?? undefined });
    case 'files':
      expectArgs(parsed, 0, 'files [name]', 1);
      allowFlags(parsed, command, ['client']);
      return listFiles(ctx, args[0] === undefined ? null : resourceArg(args[0]), clientFlag(parsed));
    case 'open':
      expectArgs(parsed, 1, 'open <name> [version]', 1);
      allowFlags(parsed, command, ['client']);
      return openFiles(ctx, resourceArg(args[0]!), args[1] === undefined ? null : versionArg(args[1]), clientFlag(parsed));
    case 'draft':
      expectArgs(parsed, 1, 'draft <name> [--restart]');
      allowFlags(parsed, command, ['restart', 'client']);
      return startDraft(ctx, resourceArg(args[0]!), parsed.flags.has('restart'), clientFlag(parsed));
    case 'publish':
      expectArgs(parsed, 1, 'publish <name> [--note <text>] [--description <text>] [--input <name>@<version>]... [--remove-missing]');
      allowFlags(parsed, command, ['note', 'description', 'input', 'remove-missing', 'client']);
      return publishFiles(ctx, resourceArg(args[0]!), {
        note: textFlag(parsed, 'note'),
        description: textFlag(parsed, 'description'),
        inputs: (parsed.lists.get('input') ?? []).map(inputArg),
        removeMissing: parsed.flags.has('remove-missing'),
        client: clientFlag(parsed),
      });
    case 'token':
      expectArgs(parsed, 1, 'token <connection-id>');
      return token(ctx, args[0]!);
    case 'hook':
      // Run by the client's hooks; problems go to the hook error log, never to the client.
      return runHook(ctx, args[0] ?? '', stringFlag(parsed, 'client') ?? '');
    default:
      throw new UsageError(command ? `Unknown command: ${command}\n\n${USAGE}` : USAGE);
  }
}

/** Runs one command and returns the exit status: 0 done, 1 failed, 2 used wrongly. */
export async function run(args: string[], ctx: Context): Promise<number> {
  try {
    const parsed = parse(args);
    if (parsed.flags.has('version')) {
      ctx.out(VERSION);
      return 0;
    }
    if (parsed.flags.has('help') || parsed.positional.length === 0) {
      ctx.out(USAGE);
      return 0;
    }
    await dispatch(ctx, parsed);
    return 0;
  } catch (error) {
    if (error instanceof UsageError) {
      ctx.err(error.message);
      return 2;
    }
    if (error instanceof CliError) {
      ctx.err(`loxo: ${error.message}`);
      return 1;
    }
    ctx.err(`loxo: unexpected error: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
    return 1;
  }
}
