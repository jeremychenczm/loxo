import { describe, expect, it } from 'vitest';
import { baseUrlError, MAX_MODELS, modelsError, parseModels, runtimeChecks, type PlatformHealth } from './providers';

const platform = (over: Partial<PlatformHealth> = {}): PlatformHealth => ({
  platform: 'claude-code',
  label: 'Claude Code',
  vendor: 'anthropic',
  cli: { available: true, version: '2.1.3 (Claude Code)' },
  credentials: { providerCount: 1, envConfigured: false },
  ready: true,
  installHint: 'Install the Claude Code CLI and make sure `claude` is on PATH.',
  session: { transport: 'acp', note: null },
  ...over,
});

describe('parseModels', () => {
  it('splits on commas, spaces and new lines and drops repeats', () => {
    expect(parseModels(' claude-sonnet-5-5, claude-opus-5-5\nclaude-sonnet-5-5  gpt-6 ,, ')).toEqual([
      'claude-sonnet-5-5',
      'claude-opus-5-5',
      'gpt-6',
    ]);
    expect(parseModels('  ')).toEqual([]);
  });

  it('flags lists longer than the server accepts', () => {
    const many = Array.from({ length: MAX_MODELS + 1 }, (_, i) => `m${i}`);
    expect(modelsError(many.slice(0, MAX_MODELS))).toBe('');
    expect(modelsError(many)).toMatch(/at most 32/);
  });
});

describe('baseUrlError', () => {
  it('accepts empty and http(s) addresses only', () => {
    expect(baseUrlError('')).toBe('');
    expect(baseUrlError(' https://proxy.example.com/v1 ')).toBe('');
    expect(baseUrlError('http://localhost:8080')).toBe('');
    expect(baseUrlError('proxy.example.com')).not.toBe('');
    expect(baseUrlError('ftp://proxy.example.com')).not.toBe('');
  });
});

describe('runtimeChecks', () => {
  it('lists the installed version and the providers that cover the tool', () => {
    expect(runtimeChecks(platform())).toEqual([
      { tone: 'ok', text: 'Claude Code 2.1.3 is installed' },
      { tone: 'ok', text: '1 Anthropic provider to choose from' },
    ]);
  });

  it('explains a missing tool, a missing session adapter and a missing key', () => {
    expect(
      runtimeChecks(
        platform({
          cli: { available: false, version: '', error: 'claude is not on PATH' },
          credentials: { providerCount: 0, envConfigured: false },
        })
      )
    ).toEqual([
      { tone: 'bad', text: 'Claude Code is not installed. Install the Claude Code CLI and make sure `claude` is on PATH.' },
      { tone: 'bad', text: 'No Anthropic provider, and the server has no Anthropic key of its own' },
    ]);
    expect(
      runtimeChecks(
        platform({
          session: { transport: null, note: 'adapter is not installed' },
          credentials: { providerCount: 0, envConfigured: true },
        })
      )
    ).toEqual([
      { tone: 'ok', text: 'Claude Code 2.1.3 is installed' },
      { tone: 'bad', text: 'adapter is not installed' },
      { tone: 'neutral', text: "No Anthropic provider yet; agents use the server's own Anthropic key" },
    ]);
  });

  it('shows the error when the tool is on PATH but fails to run', () => {
    const [tool] = runtimeChecks(platform({ cli: { available: false, version: '', error: 'spawn EPERM' } }));
    expect(tool).toEqual({ tone: 'bad', text: 'Claude Code did not start: spawn EPERM' });
  });
});
