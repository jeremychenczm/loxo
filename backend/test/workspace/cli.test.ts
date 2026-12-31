import { execFileSync, execSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { Server } from 'node:http';
import { REMINDER_INTERVAL_MS, run, type State } from '@swarmdev/cli';
import { buildCli } from '@swarmdev/cli/scripts/build';
import { commandRules } from '@swarmdev/cli/src/claude-code';
import { codexRules } from '@swarmdev/cli/src/codex';
import { eq, sql } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { db } from '../../src/db/client';
import { agentSessions, connectCodes, projectWorks, resourceVersions, workPaths } from '../../src/modules/workspace/schema';
import { hashSecret } from '../../src/modules/workspace/secrets';
import {
  addMember,
  app,
  auth,
  connectCode,
  createProject,
  eventsOf,
  INITIALIZE_PARAMS,
  mcp,
  setRole,
  signUp,
  unique,
  type TestProject,
  type TestUser,
} from './support';

/**
 * `loxo connect` and friends against a real server on a local port, in
 * throwaway git repositories, with their own Loxo home and Claude Code config
 * directory so nothing touches the developer's machine.
 */

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'loxo-cli-'));
let bundle = '';
let server: Server;
let serverUrl = '';
let owner: TestUser;
let writer: TestUser;
let project: TestProject;

beforeAll(async () => {
  bundle = await buildCli(path.join(scratch, 'build', 'loxo.mjs'));
  server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  serverUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  owner = await signUp('owner');
  writer = await signUp('writer');
  project = await createProject(owner);
  await addMember(project, owner, writer, 'write');
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  fs.rmSync(scratch, { recursive: true, force: true });
});

function git(dir: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

/**
 * A checkout of `repository` whose ignore rules come only from the repository
 * itself and `globalIgnore`, not from the developer's own git configuration.
 */
function makeRepo(repository: string, globalIgnore = ''): string {
  const dir = fs.mkdtempSync(path.join(scratch, 'repo-'));
  const ignoreFile = path.join(dir, '..', `${path.basename(dir)}.ignore`);
  fs.writeFileSync(ignoreFile, globalIgnore);
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'core.excludesFile', ignoreFile.replace(/\\/g, '/'));
  git(dir, 'config', 'core.autocrlf', 'false');
  fs.writeFileSync(path.join(dir, 'README.md'), '# Orders\n');
  git(dir, 'add', '.');
  git(dir, '-c', 'user.name=Loxo Test', '-c', 'user.email=test@example.com', 'commit', '-q', '-m', 'Initial commit');
  git(dir, 'remote', 'add', 'origin', `https://github.com/${repository}.git`);
  return dir;
}

interface Scenario {
  repo: string;
  home: string;
  claudeDir: string;
  codexDir: string;
  env: NodeJS.ProcessEnv;
  cli: (...args: string[]) => Promise<{ code: number; out: string; err: string }>;
  /** Runs a command with a person at the terminal; `sleep` stands in for the waits between checks. */
  cliAtTerminal: (sleep: (ms: number) => Promise<void>, ...args: string[]) => Promise<{ code: number; out: string; err: string }>;
  state: () => State;
}

interface ScenarioOptions {
  repository?: string;
  globalIgnore?: string;
  cwd?: (repo: string) => string;
}

/** Loxo's Claude Code hooks as connect writes them for the script at `installed`. */
function claudeCodeHooks(installed: string) {
  const handler = (event: string, extra: Record<string, unknown> = {}) => ({
    type: 'command',
    command: 'node',
    args: [installed.replace(/\\/g, '/'), 'hook', event, '--client', 'claude-code'],
    timeout: 10,
    ...extra,
  });
  return {
    SessionStart: [{ hooks: [handler('session-start')] }],
    UserPromptSubmit: [{ hooks: [handler('prompt')] }],
    PostToolUse: [{ matcher: 'Read|Edit|Write|MultiEdit|NotebookEdit', hooks: [handler('tool')] }],
    PermissionRequest: [{ hooks: [handler('permission', { async: true })] }],
    Stop: [{ hooks: [handler('stop')] }],
    SessionEnd: [{ hooks: [handler('session-end', { timeout: 2 })] }],
  };
}

function scenario({ repository = project.repository, globalIgnore, cwd }: ScenarioOptions = {}): Scenario {
  const repo = makeRepo(repository, globalIgnore);
  const home = fs.mkdtempSync(path.join(scratch, 'home-'));
  const claudeDir = fs.mkdtempSync(path.join(scratch, 'claude-'));
  const codexDir = fs.mkdtempSync(path.join(scratch, 'codex-'));
  const env = { ...process.env, LOXO_HOME: home, CLAUDE_CONFIG_DIR: claudeDir, CODEX_HOME: codexDir };
  const cli = async (extra: { interactive?: boolean; sleep?: (ms: number) => Promise<void> }, args: string[]) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await run(args, {
      cwd: cwd ? cwd(repo) : repo,
      env,
      scriptPath: bundle,
      out: (line) => out.push(line),
      err: (line) => err.push(line),
      ...extra,
    });
    return { code, out: out.join('\n'), err: err.join('\n') };
  };
  return {
    repo,
    home,
    claudeDir,
    codexDir,
    env,
    cli: (...args) => cli({}, args),
    cliAtTerminal: (sleep, ...args) => cli({ interactive: true, sleep }, args),
    state: () => JSON.parse(fs.readFileSync(path.join(home, 'connections.json'), 'utf8')),
  };
}

const read = (file: string) => fs.readFileSync(file, 'utf8');
const readJson = (file: string) => JSON.parse(read(file));
const excludeOf = (repo: string) => path.join(repo, '.git', 'info', 'exclude');

async function newCode(member: TestUser = writer): Promise<string> {
  return connectCode(project, member);
}

async function serverConnections(): Promise<Array<{ id: string; status: string; pausedOnComputer: boolean }>> {
  const res = await request(app).get(`/api/workspace/projects/${project.id}/connections`).set(auth(owner));
  return res.body.connections;
}

// Each test starts real git and node processes several times; a busy machine needs more than the default 5 s.
const startsProcesses = { timeout: 30_000 };

describe('loxo connect', startsProcesses, () => {
  it('writes Claude Code settings that stay out of git, then checks them the way the agent will', async () => {
    const s = scenario();
    const excludeBefore = read(excludeOf(s.repo));
    const result = await s.cli('connect', await newCode(), '--server', serverUrl, '--client', 'claude-code');
    expect(result).toMatchObject({ code: 0, err: '' });
    expect(result.out).toContain(`Connected ${writer.username}'s Claude Code to "${project.name}"`);

    const [stored] = s.state().connections;
    const installed = path.join(s.home, 'bin', 'loxo.mjs');
    const config = readJson(path.join(s.repo, '.mcp.json'));
    expect(Object.keys(config)).toEqual(['mcpServers']);
    expect(Object.keys(config.mcpServers)).toEqual(['loxo']);
    const entry = config.mcpServers.loxo;
    expect(entry).toMatchObject({ type: 'http', url: `${serverUrl}/api/workspace/mcp` });
    expect(entry.headersHelper).toContain(installed.replace(/\\/g, '/'));
    expect(readJson(path.join(s.repo, '.claude', 'settings.local.json'))).toEqual({
      enabledMcpjsonServers: ['loxo'],
      permissions: { allow: ['mcp__loxo', ...commandRules(installed)] },
      hooks: claudeCodeHooks(installed),
    });
    expect(read(excludeOf(s.repo))).toBe(
      `${excludeBefore}# Local agent settings added by loxo connect\n/.mcp.json\n/.claude/settings.local.json\n/.loxo/\n`
    );
    expect(git(s.repo, 'status', '--porcelain')).toBe('');

    expect(stored!.token).toMatch(/^lxt_/);
    expect(read(path.join(s.repo, '.mcp.json'))).not.toContain(stored!.token);
    expect(fs.readFileSync(installed).equals(fs.readFileSync(bundle))).toBe(true);
    expect(result.out).toContain('Claude Code has not trusted this folder yet');

    // Claude Code runs the helper through a shell; the installed copy finds its home without LOXO_HOME.
    const { LOXO_HOME: _home, ...plainEnv } = process.env;
    const printed = execSync(entry.headersHelper, { cwd: s.repo, env: plainEnv, encoding: 'utf8' });
    expect(JSON.parse(printed)).toEqual({ Authorization: `Bearer ${stored!.token}` });
  });

  it('changes nothing when run again with the same code', async () => {
    const s = scenario();
    const code = await newCode();
    expect((await s.cli('connect', code, '--server', serverUrl, '--client', 'claude-code')).code).toBe(0);
    const files = ['.mcp.json', path.join('.claude', 'settings.local.json'), path.join('.git', 'info', 'exclude')];
    const before = files.map((file) => read(path.join(s.repo, file)));
    const stateBefore = read(path.join(s.home, 'connections.json'));
    const connectionsBefore = (await serverConnections()).length;

    const again = await s.cli('connect', code, '--server', serverUrl, '--client', 'claude-code');
    expect(again.code).toBe(0);
    expect(again.out).toContain('Already connected with this code');
    expect(again.out).toContain('Settings were already in place');
    expect(files.map((file) => read(path.join(s.repo, file)))).toEqual(before);
    expect(read(path.join(s.home, 'connections.json'))).toBe(stateBefore);
    expect((await serverConnections()).length).toBe(connectionsBefore);
    expect(git(s.repo, 'status', '--porcelain')).toBe('');
  });

  it('works from a subdirectory and stays quiet about trust once Claude Code trusts the folder', async () => {
    const s = scenario({
      cwd: (repo) => {
        fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
        return path.join(repo, 'src');
      },
    });
    const key = fs.realpathSync.native(s.repo).replace(/\\/g, '/');
    fs.writeFileSync(
      path.join(s.claudeDir, '.claude.json'),
      JSON.stringify({ projects: { [key]: { hasTrustDialogAccepted: true } } })
    );
    const result = await s.cli('connect', await newCode(), '--server', serverUrl, '--client', 'claude-code');
    expect(result.code).toBe(0);
    expect(result.out).not.toContain('has not trusted');
    expect(fs.existsSync(path.join(s.repo, '.mcp.json'))).toBe(true);
  });

  it('refuses a checkout of another repository and leaves the code usable', async () => {
    const wrong = scenario({ repository: `${unique('elsewhere')}/orders` });
    const code = await newCode();
    const refused = await wrong.cli('connect', code, '--server', serverUrl, '--client', 'claude-code');
    expect(refused.code).toBe(1);
    expect(refused.err).toContain(`is for github.com/${project.repository}`);
    expect(fs.existsSync(path.join(wrong.repo, '.mcp.json'))).toBe(false);

    const right = scenario();
    expect((await right.cli('connect', code, '--server', serverUrl, '--client', 'claude-code')).code).toBe(0);
  });

  it('adds no exclude line for a file git already ignores, and removes only its own on disconnect', async () => {
    const s = scenario({ globalIgnore: '**/.claude/settings.local.json\n' });
    const excludeBefore = read(excludeOf(s.repo));
    expect((await s.cli('connect', await newCode(), '--server', serverUrl, '--client', 'claude-code')).code).toBe(0);
    expect(read(excludeOf(s.repo))).toBe(`${excludeBefore}# Local agent settings added by loxo connect\n/.mcp.json\n/.loxo/\n`);
    expect(git(s.repo, 'status', '--porcelain')).toBe('');

    expect((await s.cli('disconnect')).code).toBe(0);
    expect(read(excludeOf(s.repo))).toBe(excludeBefore);
  });

  it('asks which agent to connect when it finds both, including one off PATH, and leaves the code usable', async () => {
    const s = scenario();
    const exe = (name: string) => (process.platform === 'win32' ? `${name}.exe` : name);
    const bin = fs.mkdtempSync(path.join(scratch, 'bin-'));
    const home = fs.mkdtempSync(path.join(scratch, 'userhome-'));
    fs.writeFileSync(path.join(bin, exe('codex')), '');
    fs.mkdirSync(path.join(home, '.local', 'bin'), { recursive: true });
    fs.writeFileSync(path.join(home, '.local', 'bin', exe('claude')), '');
    delete s.env.Path;
    Object.assign(s.env, { PATH: bin, HOME: home, USERPROFILE: home });

    const code = await newCode();
    const result = await s.cli('connect', code, '--server', serverUrl);
    expect(result.code).toBe(1);
    expect(result.err).toContain(
      `Found Claude Code at ${path.join(home, '.local', 'bin', exe('claude'))} and Codex at ${path.join(bin, exe('codex'))}.`
    );
    expect(result.err).toContain('add --client claude-code or --client codex');
    expect(fs.existsSync(path.join(s.repo, '.mcp.json'))).toBe(false);
    expect((await request(app).post('/api/workspace/connect/preview').send({ code })).status).toBe(200);
  });

  it('refuses to connect Codex in a git worktree, whose hooks Codex never loads', async () => {
    let worktree = '';
    let inWorktree = true;
    const s = scenario({
      cwd: (repo) => {
        if (!worktree) {
          worktree = `${repo}-worktree`;
          git(repo, 'worktree', 'add', '-q', '-b', 'order-totals', worktree);
        }
        return inWorktree ? worktree : repo;
      },
    });
    const code = await newCode();
    const refused = await s.cli('connect', code, '--server', serverUrl, '--client', 'codex');
    expect(refused.code).toBe(1);
    expect(refused.err).toContain('This checkout is a git worktree of');
    expect(refused.err).toContain('Run Codex in the main checkout and connect it there, or use a separate clone');
    expect(fs.existsSync(path.join(worktree, '.codex'))).toBe(false);
    expect((await request(app).post('/api/workspace/connect/preview').send({ code })).status).toBe(200);

    // A connection made in a worktree before connect refused it.
    inWorktree = false;
    expect((await s.cli('connect', code, '--server', serverUrl, '--client', 'codex')).code).toBe(0);
    const state = s.state();
    const made = state.connections[0]!;
    made.repoRoot = `${made.repoRoot}-worktree`;
    fs.writeFileSync(path.join(s.home, 'connections.json'), JSON.stringify(state));
    inWorktree = true;
    const reported = await s.cli('status');
    expect(reported.out).toContain('This checkout is a git worktree of');
    expect(reported.out).toContain('Remove it here with loxo disconnect --client codex.');
  });

  it('refuses a repository that commits .mcp.json before using up the code', async () => {
    const s = scenario();
    fs.writeFileSync(path.join(s.repo, '.mcp.json'), '{}\n');
    git(s.repo, 'add', '.mcp.json');
    git(s.repo, '-c', 'user.name=Loxo Test', '-c', 'user.email=test@example.com', 'commit', '-q', '-m', 'Share MCP servers');
    const code = await newCode();
    const result = await s.cli('connect', code, '--server', serverUrl, '--client', 'claude-code');
    expect(result.code).toBe(1);
    expect(result.err).toContain('This repository commits .mcp.json');
    expect(read(path.join(s.repo, '.mcp.json'))).toBe('{}\n');
    expect(fs.existsSync(path.join(s.home, 'connections.json'))).toBe(false);
    expect((await request(app).post('/api/workspace/connect/preview').send({ code })).status).toBe(200);
  });

  it('explains a used code, an expired code, and a member who lost write access, and writes nothing', async () => {
    const first = scenario();
    const used = await newCode();
    expect((await first.cli('connect', used, '--server', serverUrl, '--client', 'claude-code')).code).toBe(0);

    const expired = await newCode();
    await db
      .update(connectCodes)
      .set({ expiresAt: sql`now() - interval '1 second'` })
      .where(eq(connectCodes.codeHash, hashSecret(expired)));

    const demoted = await signUp('demoted');
    await addMember(project, owner, demoted, 'write');
    const lostAccess = await newCode(demoted);
    await setRole(project, owner, demoted, 'read');

    const cases: Array<[string, string]> = [
      [used, 'This connection code was already used'],
      [expired, 'This connection code has expired'],
      [lostAccess, 'You have read access; connecting an agent needs write'],
    ];
    for (const [code, message] of cases) {
      const s = scenario();
      const result = await s.cli('connect', code, '--server', serverUrl, '--client', 'claude-code');
      expect({ code: result.code, err: result.err }).toEqual({ code: 1, err: expect.stringContaining(message) });
      expect(fs.existsSync(path.join(s.repo, '.mcp.json'))).toBe(false);
      expect(fs.existsSync(path.join(s.home, 'connections.json'))).toBe(false);
    }
  });

  it('needs a git checkout and a code', async () => {
    const s = scenario();
    const outside = fs.mkdtempSync(path.join(scratch, 'plain-'));
    const err: string[] = [];
    const exit = await run(['connect', await newCode(), '--server', serverUrl, '--client', 'claude-code'], {
      cwd: outside,
      env: { ...process.env, LOXO_HOME: s.home },
      scriptPath: bundle,
      out: () => {},
      err: (line) => err.push(line),
    });
    expect(exit).toBe(1);
    expect(err.join('\n')).toContain('inside the git repository');
    expect((await s.cli('connect')).code).toBe(2);
  });
});

describe('loxo token', () => {
  it('prints nothing for a connection this computer does not hold', async () => {
    const s = scenario();
    const result = await s.cli('token', '00000000-0000-4000-8000-000000000000');
    expect(result).toMatchObject({ code: 1, out: '' });
    expect(result.err).toContain('run loxo connect again');
  });
});

describe('loxo status, pause and resume', startsProcesses, () => {
  it('report the connection and switch it on the server and on this computer', async () => {
    const s = scenario();
    expect((await s.cli('connect', await newCode(), '--server', serverUrl, '--client', 'claude-code')).code).toBe(0);
    const [stored] = s.state().connections;

    const shown = await s.cli('status');
    expect(shown.out).toContain(`Claude Code agent of ${writer.username}, project "${project.name}"`);
    expect(shown.out).toContain('Status: active');
    expect(shown.out).toContain('No hook events have reached Loxo yet.');

    expect((await s.cli('pause')).code).toBe(0);
    expect(s.state().connections[0]!.paused).toBe(true);
    const refused = await mcp(stored!.token, 'tools/call', { name: 'loxo_whoami', arguments: {} });
    expect(refused.body.result.isError).toBe(true);
    expect((await s.cli('status')).out).toContain('Status: paused');

    // An agent's tool is no terminal: it gets the page and nothing else.
    const page = `/projects/${project.id}/connections?connection=${stored!.id}`;
    const asAgent = await s.cli('resume');
    expect(asAgent.code).toBe(1);
    expect(asAgent.out).toContain('Only you can resume Loxo for this repository. Open this page and click Resume:');
    expect(asAgent.out).toContain(page);
    expect(asAgent.err).toContain("Not waiting, because this isn't an interactive terminal.");
    expect(s.state().connections[0]!.paused).toBe(true);
    expect((await mcp(stored!.token, 'tools/call', { name: 'loxo_whoami', arguments: {} })).body.result.isError).toBe(true);

    expect((await request(app).post(`/api/workspace/connections/${stored!.id}/resume`).set(auth(writer))).status).toBe(200);
    expect(s.state().connections[0]!.paused).toBe(true);
    const again = await s.cli('resume');
    expect(again.code).toBe(0);
    expect(again.out).toBe('Resumed. Loxo is sharing again.');
    expect(s.state().connections[0]!.paused).toBe(false);
    const served = await mcp(stored!.token, 'tools/call', { name: 'loxo_whoami', arguments: {} });
    expect(served.body.result.isError).toBeFalsy();
  });

  it('wait at a terminal until the owner resumes on the web, then switch this computer back on', async () => {
    const s = scenario();
    expect((await s.cli('connect', await newCode(), '--server', serverUrl, '--client', 'claude-code')).code).toBe(0);
    const [stored] = s.state().connections;
    expect((await s.cli('pause')).code).toBe(0);

    let checks = 0;
    const result = await s.cliAtTerminal(async () => {
      checks += 1;
      if (checks === 2) await request(app).post(`/api/workspace/connections/${stored!.id}/resume`).set(auth(writer));
    }, 'resume');
    expect(result.code).toBe(0);
    expect(checks).toBe(2);
    expect(result.out).toContain('Waiting for you to click Resume... (Ctrl+C to stop)');
    expect(result.out).toContain('Resumed. Loxo is sharing again.');
    expect(s.state().connections[0]!.paused).toBe(false);
    const shown = (await serverConnections()).find((connection) => connection.id === stored!.id);
    expect(shown).toMatchObject({ status: 'active', pausedOnComputer: false });

    expect((await s.cli('pause')).code).toBe(0);
    const gaveUp = await s.cliAtTerminal(async () => {}, 'resume');
    expect(gaveUp.code).toBe(1);
    expect(gaveUp.err).toContain('Stopped waiting after 10 minutes.');
    expect(s.state().connections[0]!.paused).toBe(true);
  });

  it('notices a connection revoked on the web', async () => {
    const s = scenario();
    expect((await s.cli('connect', await newCode(), '--server', serverUrl, '--client', 'claude-code')).code).toBe(0);
    const [stored] = s.state().connections;
    await request(app).post(`/api/workspace/connections/${stored!.id}/revoke`).set(auth(owner));
    expect((await s.cli('status')).out).toContain('revoked on the web. Run loxo disconnect, then connect again with a new code.');
    expect(s.state().connections[0]!.revokedAt).toEqual(expect.any(String));
  });

  it('say so when nothing is connected', async () => {
    const s = scenario();
    expect((await s.cli('status')).out).toContain('not connected in this repository');
    expect((await s.cli('pause')).code).toBe(1);
  });
});

describe('loxo disconnect', startsProcesses, () => {
  it('revokes the connection and removes exactly what connect added', async () => {
    const s = scenario();
    const excludeBefore = read(excludeOf(s.repo));
    expect((await s.cli('connect', await newCode(), '--server', serverUrl, '--client', 'claude-code')).code).toBe(0);
    const [stored] = s.state().connections;
    // What the hooks keep per session.
    fs.mkdirSync(path.join(s.home, 'sessions', stored!.id), { recursive: true });
    fs.writeFileSync(path.join(s.home, 'sessions', stored!.id, 'session.json'), '{}\n');

    const result = await s.cli('disconnect');
    expect(result.code).toBe(0);
    expect(fs.existsSync(path.join(s.repo, '.mcp.json'))).toBe(false);
    expect(fs.existsSync(path.join(s.repo, '.claude'))).toBe(false);
    expect(read(excludeOf(s.repo))).toBe(excludeBefore);
    expect(s.state().connections).toEqual([]);
    expect(fs.existsSync(path.join(s.home, 'bin'))).toBe(false);
    expect(fs.existsSync(path.join(s.home, 'sessions'))).toBe(false);
    expect(git(s.repo, 'status', '--porcelain')).toBe('');

    const after = await request(app).get('/api/workspace/connection').set('Authorization', `Bearer ${stored!.token}`);
    expect(after.body.code).toBe('connection_revoked');
    expect((await s.cli('disconnect')).out).toContain('nothing to remove');
  });

  it("keeps the person's own settings in both files", async () => {
    const s = scenario();
    const mine = { mcpServers: { tracker: { type: 'http', url: 'https://tracker.example.com/mcp' } } };
    const lint = { matcher: 'Edit', hooks: [{ type: 'command', command: 'npm run lint' }] };
    const settings = {
      permissions: { allow: ['Bash(npm test)'] },
      enabledMcpjsonServers: ['tracker'],
      hooks: { PostToolUse: [lint] },
    };
    fs.writeFileSync(path.join(s.repo, '.mcp.json'), `${JSON.stringify(mine, null, 2)}\n`);
    fs.mkdirSync(path.join(s.repo, '.claude'));
    fs.writeFileSync(path.join(s.repo, '.claude', 'settings.local.json'), `${JSON.stringify(settings, null, 2)}\n`);
    fs.appendFileSync(excludeOf(s.repo), '/.mcp.json\n/.claude/\n');
    const before = [read(path.join(s.repo, '.mcp.json')), read(path.join(s.repo, '.claude', 'settings.local.json')), read(excludeOf(s.repo))];

    expect((await s.cli('connect', await newCode(), '--server', serverUrl, '--client', 'claude-code')).code).toBe(0);
    expect(readJson(path.join(s.repo, '.mcp.json')).mcpServers.tracker).toEqual(mine.mcpServers.tracker);
    const ours = claudeCodeHooks(path.join(s.home, 'bin', 'loxo.mjs'));
    expect(readJson(path.join(s.repo, '.claude', 'settings.local.json'))).toEqual({
      ...settings,
      permissions: { allow: ['Bash(npm test)', 'mcp__loxo', ...commandRules(path.join(s.home, 'bin', 'loxo.mjs'))] },
      enabledMcpjsonServers: ['tracker', 'loxo'],
      hooks: { ...ours, PostToolUse: [lint, ...ours.PostToolUse] },
    });
    expect(read(excludeOf(s.repo))).toBe(`${before[2]}# Local agent settings added by loxo connect\n/.loxo/\n`);

    expect((await s.cli('disconnect')).code).toBe(0);
    expect([read(path.join(s.repo, '.mcp.json')), read(path.join(s.repo, '.claude', 'settings.local.json')), read(excludeOf(s.repo))]).toEqual(
      before
    );
  });

  it('keeps a settings file it created that now holds settings of your own, and git keeps ignoring it', async () => {
    const s = scenario();
    expect((await s.cli('connect', await newCode(), '--server', serverUrl, '--client', 'claude-code')).code).toBe(0);
    const settingsFile = path.join(s.repo, '.claude', 'settings.local.json');
    const settings = readJson(settingsFile);
    settings.permissions.allow.push('Bash(npm test)');
    fs.writeFileSync(settingsFile, `${JSON.stringify(settings, null, 2)}\n`);

    const gone = await s.cli('disconnect');
    expect(gone.code, gone.err).toBe(0);
    expect(gone.out).toContain('Kept .claude/settings.local.json: it holds settings of your own, and git keeps ignoring it.');
    expect(readJson(settingsFile)).toEqual({ permissions: { allow: ['Bash(npm test)'] } });
    expect(fs.existsSync(path.join(s.repo, '.mcp.json'))).toBe(false);
    expect(read(excludeOf(s.repo))).toContain('# Local agent settings added by loxo connect\n/.claude/settings.local.json\n');
    expect(read(excludeOf(s.repo))).not.toContain('/.mcp.json');
    expect(git(s.repo, 'status', '--porcelain')).toBe('');
  });

  it('keeps a Codex config it created once you add your own settings to it', async () => {
    const s = scenario();
    expect((await s.cli('connect', await newCode(), '--server', serverUrl, '--client', 'codex')).code).toBe(0);
    const config = path.join(s.repo, '.codex', 'config.toml');
    fs.writeFileSync(config, `model = "gpt-5-codex"\n\n${read(config)}`);

    const gone = await s.cli('disconnect');
    expect(gone.code, gone.err).toBe(0);
    expect(gone.out).toContain('Kept .codex/config.toml: it holds settings of your own');
    expect(read(config)).toContain('model = "gpt-5-codex"');
    expect(read(config)).not.toContain('loxo');
    expect(fs.existsSync(path.join(s.repo, '.codex', 'hooks.json'))).toBe(false);
    expect(git(s.repo, 'status', '--porcelain')).toBe('');
  });

  it('removes one of two agents with --client, and passes over one revoked on the web', async () => {
    const s = scenario();
    const excludeBefore = read(excludeOf(s.repo));
    // Codex first, so the lines both rely on are the ones Codex added.
    expect((await s.cli('connect', await newCode(), '--server', serverUrl, '--client', 'codex')).code).toBe(0);
    expect((await s.cli('connect', await newCode(), '--server', serverUrl, '--client', 'claude-code')).code).toBe(0);
    const codex = s.state().connections.find((connection) => connection.client === 'codex')!;
    await request(app).post(`/api/workspace/connections/${codex.id}/revoke`).set(auth(owner));
    // A plain terminal, not a command Claude Code runs.
    delete s.env.CLAUDECODE;

    const refused = await s.cli('files');
    expect(refused.code).toBe(1);
    expect(refused.err).toContain('The Codex connection in this repository was revoked on the web. Claude Code is still connected here');
    expect(s.state().connections.find((connection) => connection.client === 'codex')!.revokedAt).toEqual(expect.any(String));
    const listed = await s.cli('files');
    expect(listed.code, listed.err).toBe(0);
    expect((await s.cli('files', '--client', 'codex')).err).toContain('run loxo disconnect --client codex');
    expect((await s.cli('status')).out).toContain(
      'revoked on the web. Remove it with loxo disconnect --client codex; Claude Code stays connected.'
    );

    const gone = await s.cli('disconnect', '--client', 'codex');
    expect(gone.code, gone.err).toBe(0);
    expect(gone.out).toContain('Disconnected Codex.');
    expect(gone.out).toContain('Claude Code stays connected here.');
    expect(fs.existsSync(path.join(s.repo, '.codex'))).toBe(false);
    expect(fs.existsSync(path.join(s.repo, '.mcp.json'))).toBe(true);
    expect(read(excludeOf(s.repo))).toContain('/.loxo/');
    expect(s.state().connections.map((connection) => connection.client)).toEqual(['claude-code']);
    expect(git(s.repo, 'status', '--porcelain')).toBe('');
    expect((await s.cli('disconnect', '--client', 'codex')).err).toContain('No Codex agent is connected in this repository; Claude Code is.');

    expect((await s.cli('disconnect')).code).toBe(0);
    expect(read(excludeOf(s.repo))).toBe(excludeBefore);
  });

  it('puts back settings files that lacked its keys, and keeps the empty ones the person wrote', async () => {
    const s = scenario();
    const mcp = { mcpServers: {} };
    const settings = { permissions: { deny: [] }, hooks: { Stop: [], Notification: [] } };
    fs.writeFileSync(path.join(s.repo, '.mcp.json'), `${JSON.stringify(mcp, null, 2)}\n`);
    fs.mkdirSync(path.join(s.repo, '.claude'));
    fs.writeFileSync(path.join(s.repo, '.claude', 'settings.local.json'), `${JSON.stringify(settings, null, 2)}\n`);
    const before = [read(path.join(s.repo, '.mcp.json')), read(path.join(s.repo, '.claude', 'settings.local.json'))];

    expect((await s.cli('connect', await newCode(), '--server', serverUrl, '--client', 'claude-code')).code).toBe(0);
    const ours = claudeCodeHooks(path.join(s.home, 'bin', 'loxo.mjs'));
    expect(readJson(path.join(s.repo, '.claude', 'settings.local.json'))).toEqual({
      permissions: { deny: [], allow: ['mcp__loxo', ...commandRules(path.join(s.home, 'bin', 'loxo.mjs'))] },
      hooks: { ...ours, Notification: [] },
      enabledMcpjsonServers: ['loxo'],
    });

    expect((await s.cli('disconnect')).code).toBe(0);
    expect([read(path.join(s.repo, '.mcp.json')), read(path.join(s.repo, '.claude', 'settings.local.json'))]).toEqual(before);
  });
});

/** Runs the installed script the way a client runs a hook: the event as JSON on stdin, and no LOXO_HOME. */
function hook(
  s: Scenario,
  event: string,
  payload: Record<string, unknown>,
  client: 'claude-code' | 'codex' = 'claude-code'
): Promise<{ code: number; out: string; err: string }> {
  const { LOXO_HOME: _home, ...env } = s.env;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(s.home, 'bin', 'loxo.mjs'), 'hook', event, '--client', client], {
      cwd: s.repo,
      env: client === 'claude-code' ? { ...env, CLAUDE_PROJECT_DIR: s.repo } : env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk) => (out += chunk));
    child.stderr.on('data', (chunk) => (err += chunk));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code: code ?? -1, out, err }));
    child.stdin.end(JSON.stringify(payload));
  });
}

function clientEvent(s: Scenario, sessionId: string, name: string, extra: Record<string, unknown> = {}) {
  return { session_id: sessionId, transcript_path: path.join(s.repo, 'transcript.jsonl'), cwd: s.repo, hook_event_name: name, ...extra };
}

const contextOf = (out: string) => JSON.parse(out).hookSpecificOutput as { hookEventName: string; additionalContext: string };

/** A project of its own, so decision numbers start at 1, and a checkout connected to it. */
async function connectedScenario(client: 'claude-code' | 'codex' = 'claude-code') {
  const space = await createProject(owner);
  await addMember(space, owner, writer, 'write');
  const s = scenario({ repository: space.repository });
  const result = await s.cli('connect', await connectCode(space, writer), '--server', serverUrl, '--client', client);
  expect(result.code, result.err).toBe(0);
  return { s, space, connectionId: s.state().connections[0]!.id };
}

async function confirmDecision(space: TestProject, body: Record<string, unknown>): Promise<{ id: string; number: number }> {
  const decisions = `/api/workspace/projects/${space.id}/decisions`;
  const proposed = await request(app).post(decisions).set(auth(writer)).send(body);
  expect(proposed.status, JSON.stringify(proposed.body)).toBe(201);
  const confirmed = await request(app).post(`${decisions}/${proposed.body.decision.id}/confirm`).set(auth(owner)).send({});
  expect(confirmed.status, JSON.stringify(confirmed.body)).toBe(200);
  return confirmed.body.decision;
}

async function changedFiles(connectionId: string): Promise<string[]> {
  const rows = await db
    .select({ path: workPaths.path })
    .from(workPaths)
    .innerJoin(projectWorks, eq(projectWorks.id, workPaths.workId))
    .where(eq(projectWorks.connectionId, connectionId));
  return rows.map((row) => row.path).sort();
}

describe('loxo hook', startsProcesses, () => {
  it('briefs a Claude Code session, gives a covering decision once, and asks once before the agent stops', async () => {
    const { s, space, connectionId } = await connectedScenario();
    const orders = await confirmDecision(space, { text: 'Amounts are integer cents', paths: ['src/orders/**'] });
    const id = unique('session');

    const start = await hook(s, 'session-start', clientEvent(s, id, 'SessionStart', { source: 'startup' }));
    expect(start).toMatchObject({ code: 0, err: '' });
    expect(contextOf(start.out).hookEventName).toBe('SessionStart');
    expect(contextOf(start.out).additionalContext).toContain('Loxo briefing for this session');
    expect(contextOf(start.out).additionalContext).toContain('working on branch main');

    const file = path.join(s.repo, 'src', 'orders', 'api.ts');
    const read = clientEvent(s, id, 'PostToolUse', { tool_name: 'Read', tool_input: { file_path: file }, tool_response: {} });
    const first = await hook(s, 'tool', read);
    expect(contextOf(first.out)).toEqual({
      hookEventName: 'PostToolUse',
      additionalContext: expect.stringContaining(`> #${orders.number} for src/orders/** (covers src/orders/api.ts): Amounts are integer cents`),
    });
    expect(await hook(s, 'tool', read)).toEqual({ code: 0, out: '', err: '' });

    const edit = clientEvent(s, id, 'PostToolUse', { tool_name: 'Edit', tool_input: { file_path: file } });
    expect((await hook(s, 'tool', edit)).out).toBe('');
    expect(await changedFiles(connectionId)).toEqual(['src/orders/api.ts']);

    const stop = await hook(s, 'stop', clientEvent(s, id, 'Stop', { stop_hook_active: false }));
    expect(JSON.parse(stop.out)).toEqual({ decision: 'block', reason: expect.stringContaining('has no summary yet') });
    expect((await hook(s, 'stop', clientEvent(s, id, 'Stop', { stop_hook_active: true }))).out).toBe('');

    expect(await hook(s, 'session-end', clientEvent(s, id, 'SessionEnd', { reason: 'logout' }))).toEqual({ code: 0, out: '', err: '' });
    const sessionsDir = path.join(s.home, 'sessions', connectionId);
    expect(fs.readdirSync(sessionsDir).filter((name) => name.endsWith('.json'))).toEqual([]);
    expect(fs.existsSync(path.join(s.home, 'hook-errors.log'))).toBe(false);
    const types = (await eventsOf(space, owner)).map((event) => event.type);
    expect(types).toEqual(expect.arrayContaining(['work.started', 'session.started', 'session.ended']));
  });

  it('gives a decision once when a session runs its hooks in parallel', async () => {
    const { s, space } = await connectedScenario();
    await confirmDecision(space, { text: 'Amounts are integer cents', paths: ['src/orders/**'] });
    const id = unique('session');
    await hook(s, 'session-start', clientEvent(s, id, 'SessionStart', { source: 'startup' }));
    const read = clientEvent(s, id, 'PostToolUse', {
      tool_name: 'Read',
      tool_input: { file_path: path.join(s.repo, 'src', 'orders', 'api.ts') },
    });
    const results = await Promise.all(Array.from({ length: 6 }, () => hook(s, 'tool', read)));
    expect(results.map((result) => result.code)).toEqual([0, 0, 0, 0, 0, 0]);
    expect(results.filter((result) => result.out !== '')).toHaveLength(1);
  });

  it('reminds of changes after tool use at most once per interval, and on every prompt', async () => {
    const { s, space, connectionId } = await connectedScenario();
    const id = unique('session');
    await hook(s, 'session-start', clientEvent(s, id, 'SessionStart', { source: 'startup' }));
    const read = clientEvent(s, id, 'PostToolUse', {
      tool_name: 'Read',
      tool_input: { file_path: path.join(s.repo, 'src', 'orders', 'api.ts') },
    });
    const prompt = clientEvent(s, id, 'UserPromptSubmit', { prompt: 'Go on.' });
    const contextAfter = async (event: 'tool' | 'prompt', payload: Record<string, unknown>) => {
      const result = await hook(s, event, payload);
      expect(result).toMatchObject({ code: 0, err: '' });
      return result.out === '' ? '' : contextOf(result.out).additionalContext;
    };

    await confirmDecision(space, { text: 'Amounts are integer cents', team: true });
    expect(await contextAfter('tool', read)).toContain('Amounts are integer cents');

    await confirmDecision(space, { text: 'Dates are ISO 8601 strings', team: true });
    expect(await contextAfter('tool', read)).toBe('');
    expect(await contextAfter('prompt', prompt)).toContain('Dates are ISO 8601 strings');

    await confirmDecision(space, { text: 'Exports end with a newline', team: true });
    expect(await contextAfter('tool', read)).toBe('');

    const sessionsDir = path.join(s.home, 'sessions', connectionId);
    const [name] = fs.readdirSync(sessionsDir).filter((entry) => entry.endsWith('.json'));
    const stateFile = path.join(sessionsDir, name!);
    const state = readJson(stateFile);
    state.main.lastReminderAt -= REMINDER_INTERVAL_MS;
    fs.writeFileSync(stateFile, JSON.stringify(state));
    const later = await contextAfter('tool', read);
    expect(later).toContain('Exports end with a newline');
    expect(later).not.toContain('Dates are ISO 8601 strings');
  });

  it('reports only files inside the checkout, and the branch HEAD names', async () => {
    const { s, connectionId } = await connectedScenario();
    const id = unique('session');
    await hook(s, 'session-start', clientEvent(s, id, 'SessionStart', { source: 'startup' }));
    const files = [path.join(scratch, 'elsewhere.ts'), path.join(s.repo, '.git', 'config'), path.join(s.repo, 'src', 'new.ts'), 'src/relative.ts'];
    for (const file of files) {
      await hook(s, 'tool', clientEvent(s, id, 'PostToolUse', { tool_name: 'Write', tool_input: { file_path: file } }));
    }
    expect(await changedFiles(connectionId)).toEqual(['src/new.ts', 'src/relative.ts']);

    git(s.repo, 'checkout', '-q', '--detach');
    const detached = unique('session');
    await hook(s, 'session-start', clientEvent(s, detached, 'SessionStart', { source: 'startup' }));
    const [session] = await db.select().from(agentSessions).where(eq(agentSessions.clientSessionId, detached));
    expect(session!.branch).toBe('(detached)');
  });

  it('tells a Claude Code session in a folder it has not trusted why the Loxo tools fail', async () => {
    const { s } = await connectedScenario();
    const config = path.join(s.claudeDir, '.claude.json');
    fs.writeFileSync(config, JSON.stringify({ projects: {} }));
    const untrusted = await hook(s, 'session-start', clientEvent(s, unique('session'), 'SessionStart', { source: 'startup' }));
    const context = contextOf(untrusted.out).additionalContext;
    expect(context).toContain('Loxo briefing for this session');
    expect(context).toContain('Claude Code has not trusted this folder');

    // Trust given to a folder covers the folders inside it.
    const parent = fs.realpathSync.native(path.dirname(s.repo)).replace(/\\/g, '/');
    fs.writeFileSync(config, JSON.stringify({ projects: { [parent]: { hasTrustDialogAccepted: true } } }));
    const trusted = await hook(s, 'session-start', clientEvent(s, unique('session'), 'SessionStart', { source: 'startup' }));
    expect(contextOf(trusted.out).additionalContext).not.toContain('has not trusted');
  });

  it('stays silent when paused, and logs instead of failing when the server cannot be reached', async () => {
    const { s, space, connectionId } = await connectedScenario();
    const start = (id: string) => hook(s, 'session-start', clientEvent(s, id, 'SessionStart', { source: 'startup' }));
    expect((await s.cli('pause')).code).toBe(0);
    const before = (await eventsOf(space, owner)).length;
    expect(await start(unique('session'))).toEqual({ code: 0, out: '', err: '' });
    expect((await eventsOf(space, owner)).length).toBe(before);
    // Resumed on the web, the computer stays quiet until it resumes too.
    await request(app).post(`/api/workspace/connections/${connectionId}/resume`).set(auth(writer));
    expect(await start(unique('session'))).toEqual({ code: 0, out: '', err: '' });
    expect((await eventsOf(space, owner)).length).toBe(before + 1);
    expect((await s.cli('resume')).code).toBe(0);

    const state = s.state();
    state.connections[0]!.server = 'http://127.0.0.1:9';
    fs.writeFileSync(path.join(s.home, 'connections.json'), JSON.stringify(state));
    expect(await start(unique('session'))).toEqual({ code: 0, out: '', err: '' });
    expect(read(path.join(s.home, 'hook-errors.log'))).toMatch(/ session-start: /);
    expect((await s.cli('status')).out).toContain('Last hook problem:');
  });

  it('keeps a newer loxo that is already installed', async () => {
    const s = scenario();
    const installed = path.join(s.home, 'bin', 'loxo.mjs');
    const newer = read(bundle).replace(/^\/\/ loxo .*$/m, '// loxo 99.0.0');
    fs.mkdirSync(path.dirname(installed), { recursive: true });
    fs.writeFileSync(path.join(s.home, 'connections.json'), JSON.stringify({ version: 1, connections: [] }));
    fs.writeFileSync(installed, newer);
    expect((await s.cli('connect', await newCode(), '--server', serverUrl, '--client', 'claude-code')).code).toBe(0);
    expect(read(installed)).toBe(newer);
  });
});

describe('loxo connect for Codex', startsProcesses, () => {
  it('writes a marked MCP block and its hooks, checks them, and takes them out again', async () => {
    const s = scenario();
    fs.mkdirSync(path.join(s.repo, '.codex'));
    const mine = 'model = "gpt-5"\n\n[profiles.fast]\nmodel = "gpt-5-mini"\n';
    fs.writeFileSync(path.join(s.repo, '.codex', 'config.toml'), mine);
    const excludeBefore = read(excludeOf(s.repo));
    const code = await newCode();
    const result = await s.cli('connect', code, '--server', serverUrl, '--client', 'codex');
    expect(result).toMatchObject({ code: 0, err: '' });
    expect(result.out).toContain(`Connected ${writer.username}'s Codex to "${project.name}"`);
    expect(result.out).toContain('Codex has not trusted this folder yet');
    expect(result.out).toContain('trust the Loxo hooks');

    const [stored] = s.state().connections;
    const installed = path.join(s.home, 'bin', 'loxo.mjs').replace(/\\/g, '/');
    const quoted = process.platform === 'win32' ? `"${installed}"` : `'${installed}'`;
    const helper = `node ${quoted} token ${stored!.id}`;
    expect(read(path.join(s.repo, '.codex', 'config.toml'))).toBe(
      `${mine}\n# >>> loxo connect: the Loxo MCP server; loxo disconnect removes this block\n[mcp_servers.loxo]\n` +
        `url = ${JSON.stringify(`${serverUrl}/api/workspace/mcp`)}\nhttp_headers_helper = ${JSON.stringify(helper)}\n` +
        `default_tools_approval_mode = "approve"\n# <<< loxo connect\n`
    );
    const handler = (event: string, extra: Record<string, unknown> = {}) => ({
      type: 'command',
      command: `node ${quoted} hook ${event} --client codex`,
      timeout: 10,
      ...extra,
    });
    expect(readJson(path.join(s.repo, '.codex', 'hooks.json'))).toEqual({
      hooks: {
        SessionStart: [{ hooks: [handler('session-start')] }],
        UserPromptSubmit: [{ hooks: [handler('prompt')] }],
        PostToolUse: [{ matcher: 'Bash|apply_patch', hooks: [handler('tool')] }],
        PermissionRequest: [{ hooks: [handler('permission', { async: true })] }],
        Stop: [{ hooks: [handler('stop')] }],
        SessionEnd: [{ hooks: [handler('session-end', { timeout: 2 })] }],
      },
    });
    expect(read(path.join(s.repo, '.codex', 'rules', 'loxo.rules'))).toBe(codexRules(installed, process.execPath));
    expect(read(excludeOf(s.repo))).toBe(
      `${excludeBefore}# Local agent settings added by loxo connect\n/.codex/config.toml\n/.codex/hooks.json\n/.codex/rules/loxo.rules\n/.loxo/\n`
    );
    expect(git(s.repo, 'status', '--porcelain')).toBe('');

    // Codex runs the helper through the system shell.
    const { LOXO_HOME: _home, ...plainEnv } = process.env;
    expect(JSON.parse(execSync(helper, { cwd: s.repo, env: plainEnv, encoding: 'utf8' }))).toEqual({
      Authorization: `Bearer ${stored!.token}`,
    });

    const names = ['config.toml', 'hooks.json', path.join('rules', 'loxo.rules')];
    const files = names.map((name) => read(path.join(s.repo, '.codex', name)));
    expect((await s.cli('connect', code, '--server', serverUrl, '--client', 'codex')).out).toContain('Settings were already in place');
    expect(names.map((name) => read(path.join(s.repo, '.codex', name)))).toEqual(files);

    expect((await s.cli('disconnect')).code).toBe(0);
    expect(read(path.join(s.repo, '.codex', 'config.toml'))).toBe(mine);
    expect(fs.existsSync(path.join(s.repo, '.codex', 'hooks.json'))).toBe(false);
    expect(fs.existsSync(path.join(s.repo, '.codex', 'rules'))).toBe(false);
    expect(read(excludeOf(s.repo))).toBe(excludeBefore);
  });

  it("keeps the person's hooks.json as it was, empty lists included", async () => {
    const s = scenario();
    fs.mkdirSync(path.join(s.repo, '.codex'));
    const audit = { matcher: 'Bash', hooks: [{ type: 'command', command: 'audit' }] };
    const mine = `${JSON.stringify({ hooks: { PostToolUse: [audit], Stop: [] } }, null, 2)}\n`;
    fs.writeFileSync(path.join(s.repo, '.codex', 'hooks.json'), mine);

    expect((await s.cli('connect', await newCode(), '--server', serverUrl, '--client', 'codex')).code).toBe(0);
    const hooks = readJson(path.join(s.repo, '.codex', 'hooks.json')).hooks;
    expect(Object.keys(hooks).sort()).toEqual(['PermissionRequest', 'PostToolUse', 'SessionEnd', 'SessionStart', 'Stop', 'UserPromptSubmit']);
    expect(hooks.PostToolUse[0]).toEqual(audit);

    expect((await s.cli('disconnect')).code).toBe(0);
    expect(read(path.join(s.repo, '.codex', 'hooks.json'))).toBe(mine);
  });

  it('stays quiet about trust once Codex trusts the folder, and refuses a config that already names a loxo server', async () => {
    const s = scenario();
    fs.writeFileSync(
      path.join(s.codexDir, 'config.toml'),
      `[projects.'${fs.realpathSync.native(s.repo)}']\ntrust_level = "trusted"\n`
    );
    const trusted = await s.cli('connect', await newCode(), '--server', serverUrl, '--client', 'codex');
    expect(trusted.code).toBe(0);
    expect(trusted.out).not.toContain('has not trusted');

    const other = scenario();
    fs.mkdirSync(path.join(other.repo, '.codex'));
    fs.writeFileSync(path.join(other.repo, '.codex', 'config.toml'), '[mcp_servers.loxo]\nurl = "https://elsewhere.example.com/mcp"\n');
    const code = await newCode();
    const refused = await other.cli('connect', code, '--server', serverUrl, '--client', 'codex');
    expect(refused.code).toBe(1);
    expect(refused.err).toContain('already defines an MCP server named loxo');
    expect((await request(app).post('/api/workspace/connect/preview').send({ code })).status).toBe(200);
  });

  it('reads the files apply_patch changes and shell commands read', async () => {
    const { s, space, connectionId } = await connectedScenario('codex');
    const orders = await confirmDecision(space, { text: 'Amounts are integer cents', paths: ['src/orders/**'] });
    const billing = await confirmDecision(space, { text: 'Invoices are immutable', paths: ['src/billing/**'] });
    fs.mkdirSync(path.join(s.repo, 'src', 'billing'), { recursive: true });
    fs.writeFileSync(path.join(s.repo, 'src', 'billing', 'invoice.ts'), 'export {};\n');
    const id = unique('session');

    const start = await hook(s, 'session-start', clientEvent(s, id, 'SessionStart', { source: 'startup', model: 'gpt-5' }), 'codex');
    expect(contextOf(start.out).additionalContext).toContain('Loxo briefing for this session');

    const patch = '*** Begin Patch\n*** Update File: src/orders/api.ts\n@@\n-a\n+b\n*** End Patch\n';
    const patched = await hook(
      s,
      'tool',
      clientEvent(s, id, 'PostToolUse', { tool_name: 'apply_patch', tool_input: { command: patch }, tool_use_id: 't1', turn_id: 'u1' }),
      'codex'
    );
    expect(contextOf(patched.out).additionalContext).toContain(`#${orders.number} for src/orders/**`);
    expect(await changedFiles(connectionId)).toEqual(['src/orders/api.ts']);

    const shell = await hook(
      s,
      'tool',
      clientEvent(s, id, 'PostToolUse', { tool_name: 'Bash', tool_input: { command: `sed -n '1,40p' src/billing/invoice.ts` } }),
      'codex'
    );
    expect(contextOf(shell.out).additionalContext).toContain(`#${billing.number} for src/billing/**`);
    expect(await changedFiles(connectionId)).toEqual(['src/orders/api.ts']);
  });
});

// Each test drives several real git pushes and fetches through the bundle's code.
describe('loxo shared files', { timeout: 60_000 }, () => {
  const NAME = 'orders/export-example';
  const CSV = Buffer.from('id,amount_cents\r\n1,1250\n2,990\r\n');
  const BINARY = Buffer.from(Array.from({ length: 256 }, (_, i) => i));

  interface Team {
    space: TestProject;
    remote: string;
    alice: Scenario;
    bob: Scenario;
  }

  /**
   * Two checkouts of one project on "different computers", with a bare
   * repository standing in for the GitHub remote. Bob's checkout converts
   * line endings, which must never touch shared files.
   */
  async function team(): Promise<Team> {
    const space = await createProject(owner);
    await addMember(space, owner, writer, 'write');
    const remote = fs.mkdtempSync(path.join(scratch, 'remote-'));
    git(remote, 'init', '-q', '--bare');
    const alice = scenario({ repository: space.repository });
    const bob = scenario({ repository: space.repository });
    for (const s of [alice, bob]) git(s.repo, 'config', `url.${remote.replace(/\\/g, '/')}.insteadOf`, `https://github.com/${space.repository}.git`);
    git(bob.repo, 'config', 'core.autocrlf', 'true');
    const connected = [
      await alice.cli('connect', await connectCode(space, writer), '--server', serverUrl, '--client', 'claude-code'),
      await bob.cli('connect', await connectCode(space, owner), '--server', serverUrl, '--client', 'claude-code'),
    ];
    for (const result of connected) expect(result.code, result.err).toBe(0);
    return { space, remote, alice, bob };
  }

  const draftOf = (s: Scenario, name = NAME) => path.join(s.repo, '.loxo', 'files', 'drafts', ...name.split('/'));
  const snapshotOf = (s: Scenario, version: number) => path.join(s.repo, '.loxo', 'files', 'snapshots', ...NAME.split('/'), `v${version}`);
  const draftsOf = (s: Scenario) => readJson(path.join(s.repo, '.loxo', 'files', 'drafts.json')).drafts;
  const versionRefs = (remote: string) =>
    git(remote, 'for-each-ref', '--format=%(refname) %(objectname)', 'refs/loxo/files')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => line.split(' ') as [string, string]);
  const filesView = async (space: TestProject) =>
    (await request(app).get(`/api/workspace/projects/${space.id}/files`).set(auth(owner))).body.resources;

  function put(dir: string, files: Record<string, string | Buffer>): void {
    for (const [name, content] of Object.entries(files)) {
      const file = path.join(dir, ...name.split('/'));
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, content);
    }
  }

  async function publishNew(s: Scenario, files: Record<string, string | Buffer>, name = NAME): Promise<void> {
    const started = await s.cli('draft', name);
    expect(started.code, started.err).toBe(0);
    put(draftOf(s, name), files);
    const result = await s.cli('publish', name, '--description', 'Example rows of the orders export');
    expect(result.code, result.err).toBe(0);
  }

  it('publishes a draft that another computer opens byte for byte', async () => {
    const { space, remote, alice, bob } = await team();
    const started = await alice.cli('draft', NAME);
    expect(started.code, started.err).toBe(0);
    expect(started.out).toContain(`Started new shared files ${NAME} in .loxo/files/drafts/${NAME}.`);
    put(draftOf(alice), { 'rows.csv': CSV, 'docs/schema.md': '# Orders export\n', 'sample.bin': BINARY, '.DS_Store': 'litter' });

    const undescribed = await alice.cli('publish', NAME);
    expect(undescribed).toMatchObject({ code: 1, err: expect.stringContaining('New shared files need a description') });

    const result = await alice.cli('publish', NAME, '--description', 'Example rows of the orders export', '--note', 'First cut');
    expect(result.code, result.err).toBe(0);
    expect(result.out).toContain(`Published ${NAME} v1: 3 files`);
    expect(git(alice.repo, 'status', '--porcelain')).toBe('');

    const [[ref, commit]] = versionRefs(remote) as [[string, string]];
    expect(ref).toBe(`refs/loxo/files/${NAME}/${commit}`);
    const [resource] = await filesView(space);
    expect(resource).toMatchObject({ name: NAME, latestVersion: 1, description: 'Example rows of the orders export' });
    expect(resource.versions[0]).toMatchObject({ number: 1, commit, note: 'First cut', publishedBy: { username: writer.username } });
    expect(resource.versions[0].files.map((file: { path: string }) => file.path)).toEqual(['docs/schema.md', 'rows.csv', 'sample.bin']);

    expect((await bob.cli('files')).out).toContain(`${NAME} v1: 3 files, 303 B. Example rows of the orders export`);
    const opened = await bob.cli('open', NAME);
    expect(opened.code, opened.err).toBe(0);
    expect(opened.out).toContain(`Opened ${NAME} v1 in .loxo/files/snapshots/${NAME}/v1 (read-only):`);
    expect(opened.out).toContain('Note from the publisher: First cut');
    const snapshot = snapshotOf(bob, 1);
    expect(fs.readFileSync(path.join(snapshot, 'rows.csv')).equals(CSV)).toBe(true);
    expect(fs.readFileSync(path.join(snapshot, 'sample.bin')).equals(BINARY)).toBe(true);
    expect(read(path.join(snapshot, 'docs', 'schema.md'))).toBe('# Orders export\n');
    expect(() => fs.accessSync(path.join(snapshot, 'rows.csv'), fs.constants.W_OK)).toThrow();
    expect(git(bob.repo, 'status', '--porcelain')).toBe('');

    const listed = await bob.cli('files');
    expect(listed.out).toContain('Your work on main: opened v1');
    expect(listed.out).toContain(`.loxo/files/snapshots/${NAME}/v1  (v1, read-only)`);
    const shownOne = await bob.cli('files', NAME);
    expect(shownOne.out).toContain(`${NAME} v1 (the latest), published by ${writer.username} from main`);
    expect(shownOne.out).toContain('rows.csv  31 B');
    const [{ uses }] = await filesView(space);
    expect(uses.find((use: { owner: { username: string } }) => use.owner.username === owner.username)).toMatchObject({
      opened: [1],
      work: { branch: 'main' },
    });
  });

  it('refuses a draft made from an older version and keeps it, then sets it aside on restart', async () => {
    const { alice, bob } = await team();
    await publishNew(alice, { 'rows.csv': 'id\n1\n' });
    expect((await bob.cli('draft', NAME)).out).toContain(`Started a draft of ${NAME} from v1 in .loxo/files/drafts/${NAME}: 1 file.`);
    expect((await alice.cli('draft', NAME)).out).toContain(`Your draft of ${NAME} is in .loxo/files/drafts/${NAME}, started from v1.`);
    put(draftOf(alice), { 'rows.csv': 'id\n1\n2\n' });
    expect((await alice.cli('publish', NAME, '--note', 'Second row')).out).toContain(`Published ${NAME} v2`);

    put(draftOf(bob), { 'rows.csv': 'id\n1\n3\n' });
    const stale = await bob.cli('publish', NAME, '--note', 'Third row');
    expect(stale.code).toBe(1);
    expect(stale.err).toContain(`${NAME} is at v2 now, but your draft was made from v1.`);
    expect(stale.err).toContain(`draft ${NAME} --restart`);
    expect(read(path.join(draftOf(bob), 'rows.csv'))).toBe('id\n1\n3\n');

    expect((await bob.cli('draft', NAME)).out).toContain(`${NAME} is at v2 now. To start over from v2`);
    const restarted = await bob.cli('draft', NAME, '--restart');
    expect(restarted.code, restarted.err).toBe(0);
    const aside = /Set your previous draft aside in (\S+)\./.exec(restarted.out)![1]!;
    expect(aside.startsWith(`.loxo/files/old-drafts/${NAME}/from-v1-`)).toBe(true);
    expect(read(path.join(bob.repo, aside, 'rows.csv'))).toBe('id\n1\n3\n');
    expect(read(path.join(draftOf(bob), 'rows.csv'))).toBe('id\n1\n2\n');
    expect(restarted.out).toContain(`Started a draft of ${NAME} from v2`);
  });

  it('takes back what it pushed when the server refuses the version', async () => {
    const { remote, alice } = await team();
    await publishNew(alice, { 'rows.csv': 'id\n' });
    expect((await alice.cli('draft', 'orders')).code).toBe(0);
    put(draftOf(alice, 'orders'), { 'all.csv': 'id\n' });
    const refused = await alice.cli('publish', 'orders', '--description', 'All orders');
    expect(refused.code).toBe(1);
    expect(refused.err).toContain(`orders cannot sit next to ${NAME}`);
    expect(versionRefs(remote).map(([ref]) => ref.split('/').slice(0, -1).join('/'))).toEqual([`refs/loxo/files/${NAME}`]);
    expect(draftsOf(alice).orders).toEqual({ base: 0, startedAt: expect.any(String) });
  });

  it('finishes a publish cut short with the same commit, and notices one that went through', async () => {
    const { space, remote, alice } = await team();
    expect((await alice.cli('draft', NAME)).code).toBe(0);
    put(draftOf(alice), { 'rows.csv': 'id\n1\n' });
    const realFetch = globalThis.fetch;
    const cutShort = (registered: boolean) =>
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        if (String(input).endsWith('/api/workspace/files/publish')) {
          if (registered) await realFetch(input, init);
          throw new TypeError('fetch failed', { cause: new Error('socket hang up') });
        }
        return realFetch(input, init);
      });

    let spy = cutShort(false);
    const cut = await alice.cli('publish', NAME, '--description', 'Example rows');
    spy.mockRestore();
    expect(cut.code).toBe(1);
    expect(cut.err).toContain('The files are pushed but the version is not registered yet');
    const { pending } = draftsOf(alice)[NAME];
    expect(versionRefs(remote)).toEqual([[`refs/loxo/files/${NAME}/${pending.commit}`, pending.commit]]);

    const finished = await alice.cli('publish', NAME, '--description', 'Example rows');
    expect(finished.code, finished.err).toBe(0);
    expect(finished.out).toContain(`Published ${NAME} v1`);
    expect((await filesView(space))[0].versions[0].commit).toBe(pending.commit);
    expect(draftsOf(alice)[NAME]).toEqual({ base: 1, startedAt: expect.any(String) });

    put(draftOf(alice), { 'rows.csv': 'id\n1\n2\n' });
    spy = cutShort(true);
    const lost = await alice.cli('publish', NAME, '--note', 'Second row');
    spy.mockRestore();
    expect(lost.code).toBe(1);
    const recovered = await alice.cli('publish', NAME, '--note', 'Second row');
    expect(recovered.code, recovered.err).toBe(0);
    expect(recovered.out).toContain(`Published ${NAME} v2: your earlier publish went through.`);
    expect(draftsOf(alice)[NAME]).toEqual({ base: 2, startedAt: expect.any(String) });
    expect((await filesView(space))[0].latestVersion).toBe(2);
  });

  it('writes nothing it cannot check against what was published', async () => {
    const { remote, alice, bob } = await team();
    await publishNew(alice, { 'rows.csv': 'id\n1\n' });
    const [[ref, commit]] = versionRefs(remote) as [[string, string]];

    git(remote, 'update-ref', '-d', ref);
    const missing = await bob.cli('open', NAME);
    expect(missing.code).toBe(1);
    expect(missing.err).toContain(`Fetching ${ref}`);
    expect(fs.existsSync(snapshotOf(bob, 1))).toBe(false);

    git(remote, 'update-ref', ref, commit);
    await db
      .update(resourceVersions)
      .set({ files: [{ path: 'rows.csv', size: 5, sha256: '0'.repeat(64) }] })
      .where(eq(resourceVersions.commit, commit));
    const tampered = await bob.cli('open', NAME);
    expect(tampered.code).toBe(1);
    expect(tampered.err).toContain('differ from what was published, so nothing was written');
    expect(fs.existsSync(snapshotOf(bob, 1))).toBe(false);
  });

  it('asks before dropping files, and refuses secrets, links and an unchanged draft', async () => {
    const { alice } = await team();
    await publishNew(alice, { 'rows.csv': 'id\n1\n', 'docs/schema.md': '# Schema\n' });
    const draft = draftOf(alice);
    fs.rmSync(path.join(draft, 'docs'), { recursive: true });
    const dropped = await alice.cli('publish', NAME);
    expect(dropped.code).toBe(1);
    expect(dropped.err).toContain('These files of v1 are not in the draft: docs/schema.md.');
    expect((await alice.cli('publish', NAME, '--remove-missing', '--note', 'No schema')).out).toContain(`Published ${NAME} v2: 1 file`);
    expect((await alice.cli('publish', NAME)).err).toContain('The draft is the same as v2');

    put(draft, { 'config.txt': `region = us-east-1\naws_key = ${'AKIA'}${'ABCDEFGHIJKLMNOP'}\n` });
    const secret = await alice.cli('publish', NAME);
    expect(secret.code).toBe(1);
    expect(secret.err).toContain('config.txt:2  an AWS access key');
    fs.rmSync(path.join(draft, 'config.txt'));

    const outside = fs.mkdtempSync(path.join(scratch, 'outside-'));
    fs.writeFileSync(path.join(outside, 'notes.txt'), 'not for sharing\n');
    fs.symlinkSync(outside, path.join(draft, 'linked'), 'junction');
    const linked = await alice.cli('publish', NAME);
    expect(linked.code).toBe(1);
    expect(linked.err).toContain('linked is a symbolic link');
  });

  it('says what access this computer needs when it cannot fetch shared files', async () => {
    const { space, remote, alice, bob } = await team();
    await publishNew(alice, { 'rows.csv': 'id\n1\n' });
    git(bob.repo, 'config', '--remove-section', `url.${remote.replace(/\\/g, '/')}`);
    const missing = path.join(scratch, unique('no-remote')).replace(/\\/g, '/');
    git(bob.repo, 'config', `url.${missing}.insteadOf`, `https://github.com/${space.repository}.git`);

    const refused = await bob.cli('open', NAME);
    expect(refused.code).toBe(1);
    expect(refused.err).toContain(`Shared files come from github.com/${space.repository}, so this computer needs read access to it.`);
    expect(refused.err).toContain('gh auth setup-git');
    expect(fs.existsSync(snapshotOf(bob, 1))).toBe(false);
  });

  it('reminds an agent that published a newer version to record its use again', async () => {
    const { alice } = await team();
    await publishNew(alice, { 'rows.csv': 'id\n1\n' });
    const token = alice.state().connections[0]!.token;
    await mcp(token, 'initialize', INITIALIZE_PARAMS);
    const use = { name: NAME, version: 1, purpose: 'the import preview', branch: 'main' };
    expect((await mcp(token, 'tools/call', { name: 'loxo_record_use', arguments: use })).status).toBe(200);

    expect((await alice.cli('draft', NAME)).code).toBe(0);
    put(draftOf(alice), { 'rows.csv': 'id\n1\n2\n' });
    const result = await alice.cli('publish', NAME, '--note', 'Second row');
    expect(result.code, result.err).toBe(0);
    expect(result.out).toContain(
      'Your work on main is still recorded as using v1 for the import preview. If it relies on v2 now, record that with loxo_record_use.'
    );
  });

  it('gives agents the exact command they may run, and keeps drafts on disconnect', async () => {
    const { alice, bob } = await team();
    await publishNew(alice, { 'rows.csv': 'id\n1\n' });
    expect((await bob.cli('open', NAME)).code).toBe(0);
    const installed = path.join(bob.home, 'bin', 'loxo.mjs');
    const command = process.platform === 'win32' ? `node "${installed.replace(/\\/g, '/')}"` : `node '${installed}'`;
    expect(readJson(path.join(bob.repo, '.claude', 'settings.local.json')).permissions.allow).toContain(`Bash(${command} open *)`);
    expect((await bob.cli('status')).out).toContain(`Agents run loxo here as: ${command}`);

    const sessionId = unique('session');
    const start = await hook(bob, 'session-start', clientEvent(bob, sessionId, 'SessionStart', { source: 'startup' }));
    const briefing = contextOf(start.out).additionalContext;
    expect(briefing).toContain(`${command} open <name> [version]`);
    expect(briefing).not.toContain('{loxo}');

    expect((await alice.cli('draft', NAME)).code).toBe(0);
    put(draftOf(alice), { 'rows.csv': 'id\n1\n2\n' });
    expect((await alice.cli('publish', NAME, '--note', 'Second row')).code).toBe(0);
    const prompt = await hook(bob, 'prompt', clientEvent(bob, sessionId, 'UserPromptSubmit', { prompt: 'Carry on' }));
    expect(contextOf(prompt.out).additionalContext).toContain(`${command} open ${NAME} fetches v2.`);

    expect((await bob.cli('draft', NAME)).code).toBe(0);
    const gone = await bob.cli('disconnect');
    expect(gone.code, gone.err).toBe(0);
    expect(gone.out).toContain('Your shared-file drafts stay in .loxo/files');
    expect(fs.existsSync(path.join(bob.repo, '.loxo', 'files', 'snapshots'))).toBe(false);
    expect(read(path.join(draftOf(bob), 'rows.csv'))).toBe('id\n1\n2\n');
    expect(read(excludeOf(bob.repo))).toContain('# Local agent settings added by loxo connect\n/.loxo/\n');
    expect(fs.existsSync(path.join(bob.repo, '.claude'))).toBe(false);
    expect(git(bob.repo, 'status', '--porcelain')).toBe('');
  });
});
