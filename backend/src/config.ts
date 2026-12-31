import 'dotenv/config';
import path from 'node:path';

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

function oneOf<T extends string>(name: string, allowed: readonly T[], fallback: T): T {
  const value = process.env[name]?.trim();
  if (!value) return fallback;
  if (!(allowed as readonly string[]).includes(value)) {
    throw new Error(`${name} must be one of: ${allowed.join(', ')}`);
  }
  return value as T;
}

export type RepositorySource = 'github' | 'directory';
const REPOSITORY_SOURCES: readonly RepositorySource[] = ['github', 'directory'];

/**
 * `engine` runs agents on this server through the team workflow. `workspace`
 * only coordinates agents that run on members' own computers, so none of the
 * engine's routes or background work start.
 */
export type AppMode = 'engine' | 'workspace';

export const config = {
  port: Number(process.env.PORT ?? 4000),
  mode: (): AppMode => oneOf('LOXO_MODE', ['engine', 'workspace'] as const, 'engine'),
  databaseUrl: process.env.DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5434/swarmdev',
  dbPoolMax: Number(process.env.DB_POOL_MAX ?? 20),
  /** How long a query waits for a free pool connection before failing instead of hanging. */
  dbConnectTimeoutMs: Number(process.env.DB_CONNECT_TIMEOUT_MS ?? 10_000),
  /** Run lease length on the database clock; owners renew every third of it. */
  runLeaseTtlMs: Number(process.env.RUN_LEASE_TTL_MS ?? 30_000),
  /** Time reserved before the lease ends to stop a run's agent processes; part of the self-fence margin. */
  runKillBudgetMs: Number(process.env.RUN_KILL_BUDGET_MS ?? 3_000),
  /** Attempts a run that lost its owner before committing anything gets in total. */
  runMaxAttempts: Number(process.env.RUN_MAX_ATTEMPTS ?? 3),
  /** Delay before the first automatic retry; it doubles with every further attempt. */
  runRetryBackoffMs: Number(process.env.RUN_RETRY_BACKOFF_MS ?? 5_000),
  /** How long an interrupted run waits for a person's decision before it is stopped. */
  retryDecisionTtlMs: Number(process.env.RETRY_DECISION_TTL_MS ?? 24 * 60 * 60_000),
  /** How long an agent's question on a workshop task stays open for a person. */
  blockerQuestionTtlMs: Number(process.env.BLOCKER_QUESTION_TTL_MS ?? 24 * 60 * 60_000),
  /** Time budget for a read-only workshop dispatch (explore, review, sign-off), counted while it runs. */
  workshopReadOnlyTimeoutMs: Number(process.env.WORKSHOP_READ_ONLY_TIMEOUT_MS ?? 10 * 60_000),
  /** Time budget for a workshop dispatch that writes code. */
  workshopWriteTimeoutMs: Number(process.env.WORKSHOP_WRITE_TIMEOUT_MS ?? 60 * 60_000),
  /**
   * Tasks outside a workshop, which a person wakes one agent on by hand. Off
   * unless LOXO_LEGACY_TASKS=on; the test suite turns them on for the
   * run-level tests that need a single run on a task.
   */
  legacyTasks: process.env.LOXO_LEGACY_TASKS === 'on',
  /** How long a workshop's setup command may run before its checks. */
  workshopSetupTimeoutMs: Number(process.env.WORKSHOP_SETUP_TIMEOUT_MS ?? 15 * 60_000),
  /** How long the members' explore questions wait for a person; Plan then goes ahead without answers. */
  workshopQuestionsTtlMs: Number(process.env.WORKSHOP_QUESTIONS_TTL_MS ?? 30 * 60_000),
  /** Default number of workshop dispatches running at once. */
  workshopMaxParallelism: Number(process.env.WORKSHOP_MAX_PARALLELISM ?? 4),
  /** Budget for a graceful shutdown, run handoffs included; past it the process exits and crash recovery takes over. */
  shutdownTimeoutMs: Number(process.env.SHUTDOWN_TIMEOUT_MS ?? 25_000),
  /** After asking an agent to stop so its run can be handed off, how long to wait before killing it. */
  runHandoffGraceMs: Number(process.env.RUN_HANDOFF_GRACE_MS ?? 5_000),
  corsOrigins: (process.env.CORS_ORIGIN ?? 'http://localhost:3000')
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean),
  jwtSecret: () => required('JWT_SECRET'),
  secretsKey: () => required('SECRETS_KEY'),
  /**
   * The address members' computers reach this server at, used in the connect
   * command the web shows. Unset, the address the request came in on is used.
   */
  publicUrl: (): string | null => process.env.LOXO_PUBLIC_URL?.trim().replace(/\/+$/, '') || null,
  /**
   * The address people open the web at, for links the CLI prints. Unset, the
   * public URL (one origin serves both), else the first CORS origin, which is
   * where the web runs in development.
   */
  webUrl: (): string | null =>
    process.env.LOXO_WEB_URL?.trim().replace(/\/+$/, '') ||
    config.publicUrl() ||
    config.corsOrigins.find((origin) => origin !== '*') ||
    null,
  /**
   * Where the packed CLI this server hands out lives (`npm run build -w
   * packages/cli` writes it). Relative paths start at the working directory.
   */
  cliDir: (): string => path.resolve(process.env.LOXO_CLI_DIR?.trim() || path.join('..', 'packages', 'cli', 'dist')),
  /** Control-plane URL handed to agent runtimes; override when agents run off-host. */
  mcpUrl: () =>
    process.env.MCP_PUBLIC_URL ?? `http://127.0.0.1:${Number(process.env.PORT ?? 4000)}/mcp`,
  /**
   * Directories a registered repository must live under. Empty means any
   * host path is accepted, which suits single-user local installs.
   */
  /** Who may open an account: anyone, or only people holding an invitation link. */
  signup: () => oneOf('LOXO_SIGNUP', ['open', 'invite'] as const, 'open'),
  /**
   * Where repositories may come from. Team servers clone from GitHub only;
   * registering a directory on this machine is for development, tests and
   * single-user installs.
   */
  repositorySources: (): ReadonlySet<RepositorySource> => {
    const listed = (process.env.LOXO_REPOSITORY_SOURCES ?? 'github')
      .split(',')
      .map((entry) => entry.trim())
      .filter(Boolean);
    for (const entry of listed) {
      if (!(REPOSITORY_SOURCES as readonly string[]).includes(entry)) {
        throw new Error(`LOXO_REPOSITORY_SOURCES lists an unknown source: ${entry}`);
      }
    }
    return new Set(listed as RepositorySource[]);
  },
  /**
   * Test-only: besides https://github.com, accept http://localhost:<port> and
   * http://127.0.0.1:<port> remotes so suites can clone from a local server.
   */
  allowLocalRemotes: () => process.env.LOXO_ALLOW_LOCAL_REMOTES === 'on',
  /** How long cloning a repository may take before it is abandoned. */
  cloneTimeoutMs: () => Number(process.env.LOXO_CLONE_TIMEOUT_MS?.trim() || 10 * 60_000),
  /**
   * Who may create repositories: the server operator, or any signed-in
   * account. `all` suits development and single-user installs only.
   */
  repositoryCreators: () => oneOf('LOXO_REPOSITORY_CREATORS', ['operator', 'all'] as const, 'operator'),
  /** How long an operator setup token printed at startup stays usable. */
  operatorSetupTtlMs: Number(process.env.OPERATOR_SETUP_TTL_MS ?? 24 * 60 * 60_000),
  repositoryRoots: (): string[] =>
    (process.env.REPOSITORY_ROOTS ?? '')
      .split(path.delimiter)
      .map((entry) => entry.trim())
      .filter(Boolean)
      .map((entry) => path.resolve(entry)),
};

/** Fails fast at boot; individual modules use the lazy getters above. */
export function assertRequiredEnv(): void {
  config.mode();
  config.jwtSecret();
  config.secretsKey();
  config.signup();
  config.repositorySources();
  config.repositoryCreators();
}
