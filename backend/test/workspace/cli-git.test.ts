import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { run } from '@swarmdev/cli';
import { CliError } from '@swarmdev/cli/src/context';
import { git, gitRaw } from '@swarmdev/cli/src/git';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';

const start = vi.hoisted(() => ({ failure: null as 'blocked' | 'missing' | null }));

// A sandbox that blocks process creation makes spawn throw EPERM synchronously;
// a missing binary is reported later, through the callback or an 'error' event.
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  const blocked = () => Object.assign(new Error('spawn EPERM'), { code: 'EPERM', errno: -4048, syscall: 'spawn' });
  const missing = 'loxo-test-no-such-git';
  const execFile = ((file: string, ...rest: unknown[]) => {
    if (start.failure === 'blocked') throw blocked();
    return (actual.execFile as (...args: unknown[]) => unknown)(start.failure === 'missing' ? missing : file, ...rest);
  }) as typeof actual.execFile;
  const spawn = ((file: string, ...rest: unknown[]) => {
    if (start.failure === 'blocked') throw blocked();
    return (actual.spawn as (...args: unknown[]) => unknown)(start.failure === 'missing' ? missing : file, ...rest);
  }) as typeof actual.spawn;
  return { ...actual, execFile, spawn };
});

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'loxo-cli-git-'));
afterAll(() => fs.rmSync(scratch, { recursive: true, force: true }));
afterEach(() => {
  start.failure = null;
});

async function attempt(...args: string[]) {
  const err: string[] = [];
  const code = await run(args, { cwd: scratch, env: { LOXO_HOME: scratch }, scriptPath: null, out: () => {}, err: (line) => err.push(line) });
  return { code, err: err.join('\n') };
}

describe('git that cannot be started', () => {
  it('says what to do instead of printing a stack', async () => {
    start.failure = 'blocked';
    expect(await attempt('files')).toEqual({
      code: 1,
      err: "loxo: could not start git (EPERM). Inside an agent's sandbox, run each loxo command on its own, not combined with other commands, so the rule that allows loxo commands applies.",
    });
    await expect(gitRaw(scratch, ['--version'])).rejects.toBeInstanceOf(CliError);

    start.failure = 'missing';
    expect(await attempt('open', 'orders/export-example')).toEqual({
      code: 1,
      err: 'loxo: git is not installed or not on PATH; install git, then run this again.',
    });
    await expect(gitRaw(scratch, ['--version'])).rejects.toThrow('git is not installed or not on PATH');
  });

  it('still reports exit codes when git runs', async () => {
    expect((await git(scratch, ['--version'])).code).toBe(0);
    expect((await git(scratch, ['rev-parse', '--show-toplevel'])).code).not.toBe(0);
    expect((await gitRaw(scratch, ['--version'])).stdout.toString()).toMatch(/^git version/);
  });
});
