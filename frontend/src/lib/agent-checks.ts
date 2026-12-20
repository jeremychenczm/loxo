import { RUNTIME_LABELS, type AgentPermissionLevel, type Diagnostics, type Runtime } from './agents';

/** ok: check; bad: red cross; off: gray cross, for things ruled out by design; neutral: dash. */
export type CheckTone = 'ok' | 'bad' | 'off' | 'neutral';

export interface CheckItem {
  tone: CheckTone;
  text: string;
}

/** Whether an agent can work: its command-line tool, then its provider key. */
export function readinessOf(runtime: Runtime, diagnostics: Diagnostics, providerName?: string): CheckItem[] {
  const label = RUNTIME_LABELS[runtime];
  const tool: CheckItem =
    runtime === 'api'
      ? { tone: 'ok', text: 'Needs no command-line tool' }
      : diagnostics.cli.available
        ? { tone: 'ok', text: `${[label, versionOf(diagnostics.cli.version)].filter(Boolean).join(' ')} is installed` }
        : { tone: 'bad', text: `${label} is not installed: ${diagnostics.cli.error || 'not found'}` };
  const provider = diagnostics.provider;
  const key: CheckItem = !provider
    ? runtime === 'api'
      ? { tone: 'bad', text: 'No provider key, so its calls will fail' }
      : { tone: 'neutral', text: "No provider key; uses the server's own sign-in" }
    : provider.vendorMatch
      ? { tone: 'ok', text: `Uses ${providerName ?? provider.vendor} (${provider.modelCount} models)` }
      : { tone: 'bad', text: `Its provider is ${provider.vendor}, which ${label} cannot use` };
  return [tool, key];
}

/** The version number alone; CLIs often print their own name after it. */
function versionOf(raw: string): string {
  return raw.match(/\d+(?:\.\d+)+(?:[-+][\w.]+)?/)?.[0] ?? raw.trim();
}

const NO_MERGE = 'Merge into the base branch; Loxo merges after you approve';

/** What the server's permission policy lets this agent do in a task, in plain words. */
export function abilitiesOf(runtime: Runtime, level: AgentPermissionLevel): { can: string[]; cannot: string[] } {
  if (runtime === 'api') {
    return { can: ["Read the task's code through Loxo's tools"], cannot: ['Change files or run commands', NO_MERGE] };
  }
  if (level === 'read_only') {
    return {
      can: ['Read and search code in its worktree', 'Run read-only commands there'],
      cannot: ['Change files', 'Touch anything outside its worktree', NO_MERGE],
    };
  }
  return {
    can: ['Read and change code in its worktree', 'Run commands there; risky ones wait for you'],
    cannot: ['Touch anything outside its worktree', NO_MERGE],
  };
}
