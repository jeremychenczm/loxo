import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { run } from '@swarmdev/cli';
import { commandRules } from '@swarmdev/cli/src/claude-code';
import { codexRules, withServerBlock } from '@swarmdev/cli/src/codex';
import { findClients } from '@swarmdev/cli/src/commands';
import { chooseConnection } from '@swarmdev/cli/src/file-commands';
import { mainCheckoutOf } from '@swarmdev/cli/src/git';
import {
  cleanUpFiles,
  localSnapshots,
  matchesManifest,
  placeFiles,
  scanDraft,
  sha256,
  snapshotDir,
} from '@swarmdev/cli/src/file-store';
import { connectionFor, currentBranch, repoRelative, reportedPaths, withLocalCommand } from '@swarmdev/cli/src/hook';
import { findSecrets } from '@swarmdev/cli/src/secret-scan';
import { resourceNameProblem } from '@swarmdev/shared';
import { hookOutput, parseClientEvent, patchPaths, shellReadPaths, shellWords } from '@swarmdev/cli/src/hook-clients';
import { HOOK_KEYS, mergeHooks, missingKeys, pruneEmptyKeys, quotePathForShell } from '@swarmdev/cli/src/settings-files';
import { compareVersions } from '@swarmdev/cli/src/version';
import { afterAll, describe, expect, it } from 'vitest';

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'loxo-cli-units-'));
afterAll(() => fs.rmSync(scratch, { recursive: true, force: true }));

describe('reading hook events', () => {
  it('keeps what Loxo uses and ignores fields it does not know', () => {
    const event = parseClientEvent(
      JSON.stringify({
        session_id: 's-1',
        agent_id: 'a-7',
        agent_type: 'Explore',
        cwd: '/repo',
        tool_name: 'Read',
        tool_input: { file_path: '/repo/a.ts' },
        stop_hook_active: true,
        some_future_field: { nested: true },
      })
    );
    expect(event).toEqual({
      sessionId: 's-1',
      agentId: 'a-7',
      agentType: 'Explore',
      cwd: '/repo',
      source: null,
      reason: null,
      stopHookActive: true,
      toolName: 'Read',
      toolInput: { file_path: '/repo/a.ts' },
    });
    expect(parseClientEvent('')).toBeNull();
    expect(parseClientEvent('not json')).toBeNull();
    expect(parseClientEvent(JSON.stringify({ cwd: '/repo' }))).toBeNull();
  });

  it('prints context and end-of-turn blocks in the shapes both clients read', () => {
    expect(hookOutput('tool', { context: 'Hello', block: null })).toBe(
      '{"hookSpecificOutput":{"hookEventName":"PostToolUse","additionalContext":"Hello"}}'
    );
    expect(JSON.parse(hookOutput('session-start', { context: 'Brief', block: null })!).hookSpecificOutput.hookEventName).toBe(
      'SessionStart'
    );
    expect(JSON.parse(hookOutput('prompt', { context: 'News', block: null })!).hookSpecificOutput.hookEventName).toBe(
      'UserPromptSubmit'
    );
    expect(hookOutput('stop', { context: null, block: 'Wait' })).toBe('{"decision":"block","reason":"Wait"}');
    expect(hookOutput('stop', { context: null, block: null })).toBeNull();
    expect(hookOutput('tool', { context: null, block: null })).toBeNull();
    expect(hookOutput('permission', { context: 'ignored', block: null })).toBeNull();
  });
});

describe('files a tool call touched', () => {
  it('takes the files an apply_patch call adds, updates, deletes or moves', () => {
    const patch = [
      '*** Begin Patch',
      '*** Update File: src/orders/api.ts',
      '@@',
      '-old',
      '+new',
      '*** Add File: src/orders/csv.ts',
      '+export {};',
      '*** Delete File: src/legacy.ts',
      '*** Update File: src/a.ts',
      '*** Move to: src/b.ts',
      '*** End Patch',
    ].join('\n');
    expect(patchPaths(patch)).toEqual(['src/orders/api.ts', 'src/orders/csv.ts', 'src/legacy.ts', 'src/a.ts', 'src/b.ts']);
  });

  it('splits command lines the way a shell does', () => {
    expect(shellWords(`sed -n '1,80p' "src/my file.ts" | head -5 && cat a\\ b.ts`, true)).toEqual([
      'sed',
      '-n',
      '1,80p',
      'src/my file.ts',
      'head',
      '-5',
      'cat',
      'a b.ts',
    ]);
    expect(shellWords('Get-Content src\\orders\\api.ts', false)).toEqual(['Get-Content', 'src\\orders\\api.ts']);
  });

  it('takes existing files a shell command names as read, including inside a nested shell', () => {
    fs.mkdirSync(path.join(scratch, 'src'), { recursive: true });
    fs.writeFileSync(path.join(scratch, 'src', 'api.ts'), '');
    fs.writeFileSync(path.join(scratch, 'src', 'my file.ts'), '');
    expect(shellReadPaths(`bash -lc "sed -n '1,80p' src/api.ts"`, scratch, true)).toEqual(['src/api.ts']);
    expect(shellReadPaths(`cat "src/my file.ts" src/missing.ts src --file=src/api.ts`, scratch, true)).toEqual([
      'src/my file.ts',
      'src/api.ts',
    ]);
    expect(shellReadPaths('rg -n "TODO" src/*.ts https://example.com/src/api.ts', scratch, true)).toEqual([]);
  });

  it('keeps paths inside the checkout and outside .git, relative with forward slashes', () => {
    const root = path.join(scratch, 'repo');
    expect(repoRelative(root, path.join(root, 'src', 'a.ts'))).toBe('src/a.ts');
    expect(repoRelative(root, 'src/b.ts', path.join(root))).toBe('src/b.ts');
    expect(repoRelative(root, '../c.ts', path.join(root, 'src'))).toBe('c.ts');
    expect(repoRelative(root, path.join(scratch, 'elsewhere.ts'))).toBeNull();
    expect(repoRelative(root, path.join(root, '.git', 'config'))).toBeNull();
    expect(repoRelative(root, path.join(root, '..repo-notes.md'))).toBe('..repo-notes.md');
    expect(repoRelative(root, root)).toBe('');
    if (process.platform === 'win32') {
      expect(repoRelative('C:\\work\\repo', 'D:\\work\\repo\\a.ts')).toBeNull();
      expect(repoRelative('C:\\work\\repo', 'c:\\WORK\\repo\\A.ts')).toBe('A.ts');
    }
  });

  it('finds the connection of the deepest checkout that holds a folder', () => {
    const outer = path.join(scratch, 'outer');
    const inner = path.join(outer, 'vendor', 'inner');
    const connection = (id: string, repoRoot: string, client: 'claude-code' | 'codex' = 'claude-code') =>
      ({ id, repoRoot, client }) as Parameters<typeof connectionFor>[0]['connections'][number];
    const state = {
      version: 1 as const,
      connections: [connection('outer', outer), connection('inner', inner), connection('codex', outer, 'codex')],
    };
    expect(connectionFor(state, path.join(inner, 'src'), 'claude-code')?.id).toBe('inner');
    expect(connectionFor(state, path.join(outer, 'src'), 'claude-code')?.id).toBe('outer');
    expect(connectionFor(state, path.join(outer, 'src'), 'codex')?.id).toBe('codex');
    expect(connectionFor(state, scratch, 'claude-code')).toBeNull();
  });

  it("reports files in the checkout, leaving out Loxo's own folder", () => {
    const root = path.join(scratch, 'reported');
    const touched = [
      { path: 'orders/api.ts', action: 'edit' as const },
      { path: path.join(root, '.loxo', 'files', 'drafts', 'orders', 'rows.csv'), action: 'edit' as const },
      { path: '../.loxo/files/snapshots/x/v1/a.csv', action: 'read' as const },
      { path: '../.LOXO', action: 'read' as const },
      { path: '../.loxo-notes.md', action: 'read' as const },
      { path: path.join(scratch, 'elsewhere.ts'), action: 'read' as const },
    ];
    expect(reportedPaths(root, path.join(root, 'src'), touched)).toEqual([
      { path: 'src/orders/api.ts', action: 'edit' },
      { path: '.loxo-notes.md', action: 'read' },
    ]);
  });

  it('reads the branch from HEAD, in a worktree too, and names a detached HEAD', () => {
    const repo = path.join(scratch, 'branches');
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.git', 'HEAD'), 'ref: refs/heads/feature/csv\n');
    expect(currentBranch(repo)).toBe('feature/csv');
    fs.writeFileSync(path.join(repo, '.git', 'HEAD'), '3f2c9a1e5b7d4c6a8e0f1b2d3c4e5f6a7b8c9d0e\n');
    expect(currentBranch(repo)).toBe('(detached)');

    const worktree = path.join(scratch, 'worktree');
    const gitDir = path.join(repo, '.git', 'worktrees', 'wt');
    fs.mkdirSync(gitDir, { recursive: true });
    fs.mkdirSync(worktree, { recursive: true });
    fs.writeFileSync(path.join(gitDir, 'HEAD'), 'ref: refs/heads/fix/totals\n');
    fs.writeFileSync(path.join(worktree, '.git'), `gitdir: ${gitDir}\n`);
    expect(currentBranch(worktree)).toBe('fix/totals');
    expect(currentBranch(path.join(scratch, 'not-a-repo'))).toBe('(detached)');
  });
});

describe('which agent a command is for', () => {
  type Stored = Parameters<typeof chooseConnection>[0][number];
  const stored = (client: 'claude-code' | 'codex', fields: Partial<Stored> = {}) => ({ id: client, client, paused: false, ...fields }) as Stored;

  it('finds the clients installed on PATH and where installers put them off PATH', () => {
    const exe = (name: string) => (process.platform === 'win32' ? `${name}.exe` : name);
    const bin = fs.mkdtempSync(path.join(scratch, 'bin-'));
    const home = fs.mkdtempSync(path.join(scratch, 'home-'));
    const env = { PATH: bin, HOME: home, USERPROFILE: home };
    expect(findClients(env)).toEqual([]);
    fs.mkdirSync(path.join(home, '.claude', 'local'), { recursive: true });
    fs.writeFileSync(path.join(home, '.claude', 'local', exe('claude')), '');
    expect(findClients(env)).toEqual([{ client: 'claude-code', file: path.join(home, '.claude', 'local', exe('claude')) }]);
    fs.writeFileSync(path.join(bin, exe('codex')), '');
    fs.mkdirSync(path.join(home, '.local', 'bin'), { recursive: true });
    fs.writeFileSync(path.join(home, '.local', 'bin', exe('claude')), '');
    expect(findClients(env)).toEqual([
      { client: 'claude-code', file: path.join(home, '.local', 'bin', exe('claude')) },
      { client: 'codex', file: path.join(bin, exe('codex')) },
    ]);
  });

  it('picks the named connection, then the one the calling client marks, passing over revoked ones', () => {
    const claude = stored('claude-code');
    const codex = stored('codex');
    expect(chooseConnection([claude, codex], null, { CLAUDECODE: '1' })).toBe(claude);
    expect(chooseConnection([claude, codex], null, {})).toBe(codex);
    expect(chooseConnection([claude, codex], 'claude-code', {})).toBe(claude);
    expect(chooseConnection([claude], null, {})).toBe(claude);

    const revoked = stored('codex', { revokedAt: '2026-12-28T18:52:30Z' });
    expect(chooseConnection([claude, revoked], null, {})).toBe(claude);
    expect(() => chooseConnection([claude, revoked], 'codex', {})).toThrow('run loxo disconnect --client codex');
    expect(() => chooseConnection([revoked], null, {})).toThrow('Run loxo disconnect, then connect again');
    expect(() => chooseConnection([claude], 'codex', {})).toThrow('No Codex agent is connected in this repository; Claude Code is.');
    expect(() => chooseConnection([stored('codex', { paused: true })], null, {})).toThrow('Loxo is paused');
    expect(() => chooseConnection([], null, {})).toThrow('not connected');
  });

  it('tells a linked worktree from its main checkout', async () => {
    const main = fs.mkdtempSync(path.join(scratch, 'main-'));
    const run = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, stdio: 'ignore' });
    run(main, 'init', '-q', '-b', 'main');
    run(main, '-c', 'user.name=Loxo Test', '-c', 'user.email=test@example.com', 'commit', '-q', '--allow-empty', '-m', 'Initial commit');
    const worktree = `${main}-worktree`;
    run(main, 'worktree', 'add', '-q', '-b', 'feature', worktree);
    expect(await mainCheckoutOf(main)).toBeNull();
    expect(fs.realpathSync.native((await mainCheckoutOf(worktree))!)).toBe(fs.realpathSync.native(main));
  });
});

describe('client settings', () => {
  it('quotes the script path for the shell each client hands commands to', () => {
    expect(quotePathForShell('C:\\Users\\Ana Li\\.loxo\\bin\\loxo.mjs', 'win32')).toBe('"C:/Users/Ana Li/.loxo/bin/loxo.mjs"');
    expect(quotePathForShell("/home/o'neil/.loxo/bin/loxo.mjs", 'linux')).toBe(`'/home/o'\\''neil/.loxo/bin/loxo.mjs'`);
    for (const unsafe of ['C:\\Users\\a%PATH%b\\loxo.mjs', 'C:\\Users\\$env\\loxo.mjs', 'C:\\Users\\a"b\\loxo.mjs']) {
      expect(() => quotePathForShell(unsafe, 'win32')).toThrow(/set LOXO_HOME/);
    }
  });

  it("replaces Loxo's hooks and keeps everyone else's in place", () => {
    const theirs = { matcher: 'Edit', hooks: [{ type: 'command', command: 'npm run lint' }] };
    const isOurs = (handler: unknown) => (handler as { command?: string }).command === 'loxo';
    const mixed = { matcher: 'Bash', hooks: [{ type: 'command', command: 'loxo' }, { type: 'command', command: 'audit' }] };
    const settings = { model: 'x', hooks: { PostToolUse: [theirs, mixed], Stop: [{ hooks: [{ command: 'loxo' }] }] } };
    const ours = { PostToolUse: [{ hooks: [{ type: 'command', command: 'loxo' }] }] };

    expect(mergeHooks(settings, ours, isOurs)).toEqual({
      model: 'x',
      hooks: { PostToolUse: [theirs, { matcher: 'Bash', hooks: [{ type: 'command', command: 'audit' }] }, ...ours.PostToolUse], Stop: [] },
    });
    expect(mergeHooks({ hooks: { Stop: [{ hooks: [{ command: 'loxo' }] }], Notification: [] } }, null, isOurs)).toEqual({
      hooks: { Stop: [], Notification: [] },
    });
    const plain = { model: 'x' };
    expect(mergeHooks(plain, null, isOurs)).toBe(plain);
  });

  it('removes only the empty keys connect created, and leaves the object it read alone', () => {
    expect(missingKeys({ permissions: { deny: [] } }, ['permissions.allow', 'permissions', 'hooks'])).toEqual(['permissions.allow', 'hooks']);
    expect(missingKeys(null, ['hooks'])).toEqual(['hooks']);

    const read = { model: 'x', permissions: { allow: [], deny: [] }, hooks: { Stop: [], PostToolUse: [] } };
    const snapshot = JSON.stringify(read);
    const keys = [...HOOK_KEYS, 'permissions.allow', 'permissions'];
    expect(pruneEmptyKeys(read, keys, (key) => ['hooks.Stop', 'permissions.allow', 'permissions'].includes(key))).toEqual({
      model: 'x',
      permissions: { deny: [] },
      hooks: { PostToolUse: [] },
    });
    expect(pruneEmptyKeys(read, keys, () => true)).toEqual({ model: 'x', permissions: { deny: [] } });
    expect(pruneEmptyKeys(read, keys, () => false)).toBe(read);
    expect(JSON.stringify(read)).toBe(snapshot);
  });

  it("puts Loxo's MCP server in a marked block of config.toml and takes it out again", () => {
    const entry = { url: 'https://loxo.example.com/api/workspace/mcp', headersHelper: 'node "C:/x/loxo.mjs" token abc' };
    const mine = 'model = "gpt-5"\n\n[profiles.fast]\nmodel = "gpt-5-mini"\n';
    const added = withServerBlock(mine, entry)!;
    expect(added).toBe(
      `${mine}\n# >>> loxo connect: the Loxo MCP server; loxo disconnect removes this block\n[mcp_servers.loxo]\nurl = "https://loxo.example.com/api/workspace/mcp"\nhttp_headers_helper = "node \\"C:/x/loxo.mjs\\" token abc"\ndefault_tools_approval_mode = "approve"\n# <<< loxo connect\n`
    );
    expect(withServerBlock(added, entry)).toBe(added);
    expect(withServerBlock(added, { ...entry, url: 'https://other.example.com/mcp' })).toContain('url = "https://other.example.com/mcp"');
    expect(withServerBlock(added, null)).toBe(mine);
    expect(withServerBlock(null, entry)!.startsWith('# >>> loxo connect')).toBe(true);
    expect(withServerBlock(mine, null)).toBe(mine);

    const crlf = 'model = "gpt-5"\r\n';
    expect(withServerBlock(withServerBlock(crlf, entry), null)).toBe(crlf);
    expect(withServerBlock(crlf, entry)).not.toMatch(/[^\r]\n/);
    expect(() => withServerBlock('[mcp_servers.loxo]\nurl = "x"\n', entry)).toThrow(/already defines an MCP server named loxo/);
  });

  it('compares versions part by part', () => {
    expect(compareVersions('0.10.0', '0.9.9')).toBe(1);
    expect(compareVersions('1.0', '1.0.0')).toBe(0);
    expect(compareVersions('0.1.0', '0.2.0')).toBe(-1);
  });
});

describe('shared files on this computer', () => {
  it('lets agents run only the shared-file commands, spelled exactly as their briefing gives them', () => {
    expect(commandRules('C:\\Users\\ana\\.loxo\\bin\\loxo.mjs', 'win32')).toEqual([
      'Bash(node "C:/Users/ana/.loxo/bin/loxo.mjs" files *)',
      'Bash(node "C:/Users/ana/.loxo/bin/loxo.mjs" open *)',
      'Bash(node "C:/Users/ana/.loxo/bin/loxo.mjs" draft *)',
      'Bash(node "C:/Users/ana/.loxo/bin/loxo.mjs" publish *)',
      'PowerShell(node "C:/Users/ana/.loxo/bin/loxo.mjs" files *)',
      'PowerShell(node "C:/Users/ana/.loxo/bin/loxo.mjs" open *)',
      'PowerShell(node "C:/Users/ana/.loxo/bin/loxo.mjs" draft *)',
      'PowerShell(node "C:/Users/ana/.loxo/bin/loxo.mjs" publish *)',
    ]);
    expect(commandRules('/home/ana/.loxo/bin/loxo.mjs', 'linux')).toEqual([
      "Bash(node '/home/ana/.loxo/bin/loxo.mjs' files *)",
      "Bash(node '/home/ana/.loxo/bin/loxo.mjs' open *)",
      "Bash(node '/home/ana/.loxo/bin/loxo.mjs' draft *)",
      "Bash(node '/home/ana/.loxo/bin/loxo.mjs' publish *)",
    ]);
    expect(codexRules('C:\\Users\\ana\\.loxo\\bin\\loxo.mjs', 'C:\\nodejs\\node.exe', 'win32')).toBe(
      [
        '# Added by loxo connect: Codex runs the Loxo shared-file commands without asking. loxo disconnect removes this file.',
        'host_executable(name = "node", paths = ["C:\\\\nodejs\\\\node.exe"])',
        'prefix_rule(',
        '    pattern = ["node", ["C:/Users/ana/.loxo/bin/loxo.mjs", "C:\\\\Users\\\\ana\\\\.loxo\\\\bin\\\\loxo.mjs"], ["files", "open", "draft", "publish"]],',
        '    decision = "allow",',
        `    justification = "Loxo shared files: list, open, draft and publish them through the team's git remote",`,
        '    match = [["node", "C:/Users/ana/.loxo/bin/loxo.mjs", "open", "orders/export-example"]],',
        '    not_match = [["node", "C:/Users/ana/.loxo/bin/loxo.mjs", "disconnect"]],',
        ')',
        '',
      ].join('\n')
    );
  });

  it('puts the local command into what the server wrote for the agent', () => {
    const home = path.join(scratch, 'home');
    const reply = { context: 'Run {loxo} files, then {loxo} open x.', through: 3, given: [], briefing: true, reminder: false, block: 'Check {loxo} files' };
    const command = `node ${process.platform === 'win32' ? `"${home.replace(/\\/g, '/')}/bin/loxo.mjs"` : `'${home}/bin/loxo.mjs'`}`;
    expect(withLocalCommand(reply, home)).toEqual({
      ...reply,
      context: `Run ${command} files, then ${command} open x.`,
      block: `Check ${command} files`,
    });
    const plain = { ...reply, context: 'Nothing to run', block: null };
    expect(withLocalCommand(plain, home)).toBe(plain);
  });

  it('checks names, versions and options before doing anything', async () => {
    const outside = fs.mkdtempSync(path.join(scratch, 'not-a-repo-'));
    const attempt = async (...args: string[]) => {
      const err: string[] = [];
      const code = await run(args, { cwd: outside, env: { LOXO_HOME: outside }, scriptPath: null, out: () => {}, err: (line) => err.push(line) });
      return { code, err: err.join('\n') };
    };
    expect(await attempt('open')).toMatchObject({ code: 2, err: 'Usage: loxo open <name> [version]' });
    expect(await attempt('open', 'Orders')).toMatchObject({ code: 2, err: expect.stringContaining('Use lowercase letters') });
    expect(await attempt('open', 'orders/v2')).toMatchObject({ code: 2, err: expect.stringContaining('v2 looks like a version number') });
    expect(await attempt('open', 'orders/export-example', 'latest')).toMatchObject({ code: 2, err: expect.stringContaining('not a version number') });
    expect(await attempt('publish', 'orders/export-example', '--input', 'orders')).toMatchObject({ code: 2, err: expect.stringContaining('<name>@<version>') });
    expect(await attempt('draft', 'orders/export-example', '--note', 'x')).toMatchObject({ code: 2, err: 'loxo draft does not take --note' });
    expect(await attempt('status', '--restart')).toMatchObject({ code: 2, err: 'loxo status does not take --restart' });
    expect(await attempt('publish', 'orders/export-example', '--remove-missing=yes')).toMatchObject({ code: 2, err: 'Unknown option --remove-missing' });
    // Well-formed: the command gets as far as looking for the repository.
    for (const args of [
      ['open', 'orders/export-example', 'v3'],
      ['publish', 'orders/export-example', '--input', 'orders/schema@2', '--input', 'orders/rules@v1', '--remove-missing', '--note', 'x'],
      ['draft', 'orders/export-example', '--restart'],
      ['files'],
    ]) {
      expect(await attempt(...args)).toMatchObject({ code: 1, err: expect.stringContaining('inside the git repository') });
    }
    expect(resourceNameProblem('orders/v2x')).toBeNull();
  });

  it('reads a draft folder as plain files only, skipping what the OS drops into folders', () => {
    const draft = fs.mkdtempSync(path.join(scratch, 'draft-'));
    fs.mkdirSync(path.join(draft, 'docs'));
    fs.writeFileSync(path.join(draft, 'rows.csv'), 'id\n');
    fs.writeFileSync(path.join(draft, 'docs', 'schema.md'), '# Schema\n');
    fs.writeFileSync(path.join(draft, 'Thumbs.db'), 'litter');
    fs.writeFileSync(path.join(draft, 'docs', '.DS_Store'), 'litter');
    expect(scanDraft(draft).map(({ path: file, size }) => [file, size])).toEqual([
      ['docs/schema.md', 9],
      ['rows.csv', 3],
    ]);

    for (let i = 0; i < 50; i += 1) fs.writeFileSync(path.join(draft, `extra-${i}.txt`), 'x');
    expect(() => scanDraft(draft)).toThrow('at most 50 files');
  });

  it('places a version all at once, read-only, and recognizes it afterwards', () => {
    const root = fs.mkdtempSync(path.join(scratch, 'checkout-'));
    const dir = snapshotDir(root, 'orders/export-example', 2);
    const files = [
      { path: 'rows.csv', content: Buffer.from('id\r\n1\r\n') },
      { path: 'docs/schema.md', content: Buffer.from('# Schema\n') },
    ];
    placeFiles(dir, files, true);
    const manifest = files.map((file) => ({ path: file.path, size: file.content.length, sha256: sha256(file.content) }));
    expect(matchesManifest(dir, manifest)).toBe(true);
    expect(fs.readdirSync(path.dirname(dir))).toEqual(['v2']);
    expect(localSnapshots(root)).toEqual(new Map([['orders/export-example', [2]]]));

    fs.chmodSync(path.join(dir, 'rows.csv'), 0o644);
    fs.writeFileSync(path.join(dir, 'rows.csv'), 'id\n1\n');
    expect(matchesManifest(dir, manifest)).toBe(false);
    placeFiles(dir, files, true);
    expect(matchesManifest(dir, manifest)).toBe(true);

    const drafts = path.join(root, '.loxo', 'files', 'drafts', 'orders', 'export-example');
    fs.mkdirSync(drafts, { recursive: true });
    fs.writeFileSync(path.join(drafts, 'rows.csv'), 'id\n');
    expect(cleanUpFiles(root)).toBe(true);
    expect(fs.existsSync(path.join(root, '.loxo', 'files', 'snapshots'))).toBe(false);
    fs.rmSync(drafts, { recursive: true });
    expect(cleanUpFiles(root)).toBe(false);
    expect(fs.existsSync(path.join(root, '.loxo'))).toBe(false);
  });

  it('finds credentials by their formats, not example data', () => {
    const scan = (text: string) => findSecrets('notes.txt', Buffer.from(text)).map((finding) => finding.kind);
    const hits: Array<[string, string]> = [
      ['-----BEGIN RSA PRIVATE KEY-----', 'a private key'],
      [`key: ${'AKIA'}IOSFODNN7EXAMPLE`, 'an AWS access key'],
      [`token=${'ghp_'}${'a'.repeat(36)}`, 'a GitHub token'],
      [`${'glpat-'}${'b'.repeat(20)}`, 'a GitLab token'],
      [`${'xoxb-'}1234567890-abcdef`, 'a Slack token'],
      [`${'sk-ant-'}api03-${'c'.repeat(24)}`, 'an Anthropic API key'],
      [`OPENAI_API_KEY=${'sk-proj-'}${'d'.repeat(40)}`, 'an OpenAI API key'],
      [`${'AIza'}${'e'.repeat(35)}`, 'a Google API key'],
      [`${'sk_live_'}${'f'.repeat(24)}`, 'a Stripe secret key'],
      [`${'lxt_'}${'g'.repeat(32)}`, 'a Loxo token or connect code'],
    ];
    for (const [text, kind] of hits) expect(scan(text), text).toEqual([kind]);
    expect(scan('order_id,customer_id\n1,cus_123\njwt: eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abc\nsk-short')).toEqual([]);
    expect(findSecrets('blob.bin', Buffer.concat([Buffer.from([0, 1, 2]), Buffer.from(`${'AKIA'}IOSFODNN7EXAMPLE`)]))).toEqual([]);
    const many = Array.from({ length: 30 }, () => `${'AKIA'}IOSFODNN7EXAMPLE`).join('\n');
    expect(findSecrets('keys.txt', Buffer.from(many))).toHaveLength(10);
    expect(findSecrets('keys.txt', Buffer.from(`a\r\n${'AKIA'}IOSFODNN7EXAMPLE`))[0]).toEqual({ path: 'keys.txt', line: 2, kind: 'an AWS access key' });
  });
});
