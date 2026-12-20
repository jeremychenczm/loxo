import { describe, expect, it } from 'vitest';
import { abilitiesOf, readinessOf } from './agent-checks';
import type { Diagnostics } from './agents';

const agent = { id: 'a', name: 'A', runtime: 'claude-code' as const, model: null };

function diagnostics(over: Partial<Diagnostics>): Diagnostics {
  return { agent, cli: { available: true, version: '2.1.0' }, provider: null, ...over };
}

describe('readinessOf', () => {
  it('passes a CLI agent that is installed and signs in on the server', () => {
    expect(readinessOf('claude-code', diagnostics({}))).toEqual([
      { tone: 'ok', text: 'Claude Code 2.1.0 is installed' },
      { tone: 'neutral', text: "No provider key; uses the server's own sign-in" },
    ]);
  });

  it('shows only the version number a CLI reports', () => {
    const tool = (version: string, runtime: 'claude-code' | 'codex' = 'claude-code') =>
      readinessOf(runtime, diagnostics({ cli: { available: true, version } }))[0].text;
    expect(tool('2.1.353 (Claude Code)')).toBe('Claude Code 2.1.353 is installed');
    expect(tool('codex-cli 0.46.0', 'codex')).toBe('Codex 0.46.0 is installed');
    expect(tool('1.0.0-beta.2')).toBe('Claude Code 1.0.0-beta.2 is installed');
    expect(tool('')).toBe('Claude Code is installed');
  });

  it('flags a missing tool and a key the runtime cannot use', () => {
    const items = readinessOf(
      'codex',
      diagnostics({
        cli: { available: false, version: '', error: 'codex: command not found' },
        provider: { vendor: 'anthropic', vendorMatch: false, modelCount: 3 },
      })
    );
    expect(items).toEqual([
      { tone: 'bad', text: 'Codex is not installed: codex: command not found' },
      { tone: 'bad', text: 'Its provider is anthropic, which Codex cannot use' },
    ]);
  });

  it('needs a key for a hosted agent and names the provider when it fits', () => {
    expect(readinessOf('api', diagnostics({}))[1]).toEqual({ tone: 'bad', text: 'No provider key, so its calls will fail' });
    expect(
      readinessOf('api', diagnostics({ provider: { vendor: 'openai', vendorMatch: true, modelCount: 4 } }), 'Team OpenAI')
    ).toEqual([
      { tone: 'ok', text: 'Needs no command-line tool' },
      { tone: 'ok', text: 'Uses Team OpenAI (4 models)' },
    ]);
  });
});

describe('abilitiesOf', () => {
  it('lets an editing CLI agent change code and run commands in its worktree only', () => {
    const { can, cannot } = abilitiesOf('claude-code', 'edit');
    expect(can).toEqual(['Read and change code in its worktree', 'Run commands there; risky ones wait for you']);
    expect(cannot).toContain('Touch anything outside its worktree');
  });

  it('treats full like edit, since the policy draws no line between them', () => {
    expect(abilitiesOf('codex', 'full')).toEqual(abilitiesOf('codex', 'edit'));
  });

  it('keeps a read-only agent and a hosted agent from changing files', () => {
    expect(abilitiesOf('claude-code', 'read_only').cannot).toContain('Change files');
    expect(abilitiesOf('api', 'edit')).toEqual({
      can: ["Read the task's code through Loxo's tools"],
      cannot: ['Change files or run commands', 'Merge into the base branch; Loxo merges after you approve'],
    });
  });
});
