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

export const config = {
  port: Number(process.env.PORT ?? 4000),
  databaseUrl: process.env.DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5434/swarmdev',
  dbPoolMax: Number(process.env.DB_POOL_MAX ?? 20),
  /** How long a query waits for a free pool connection before failing instead of hanging. */
  dbConnectTimeoutMs: Number(process.env.DB_CONNECT_TIMEOUT_MS ?? 10_000),
  /** Budget for a graceful shutdown; past it the process exits. */
  shutdownTimeoutMs: Number(process.env.SHUTDOWN_TIMEOUT_MS ?? 25_000),
  corsOrigins: (process.env.CORS_ORIGIN ?? 'http://localhost:3000')
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean),
  jwtSecret: () => required('JWT_SECRET'),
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
  /** Who may open an account: anyone, or only people holding an invitation link. */
  signup: () => oneOf('LOXO_SIGNUP', ['open', 'invite'] as const, 'open'),
  /** How long an operator setup token printed at startup stays usable. */
  operatorSetupTtlMs: Number(process.env.OPERATOR_SETUP_TTL_MS ?? 24 * 60 * 60_000),
};

/** Fails fast at boot; individual modules use the lazy getters above. */
export function assertRequiredEnv(): void {
  config.jwtSecret();
  config.signup();
}
