import 'dotenv/config';
import path from 'node:path';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import pg from 'pg';

/**
 * Applies the pending migrations and exits. Deployments run it once before
 * starting the server; development uses drizzle-kit instead.
 */
const url = process.env.DATABASE_URL?.trim();
if (!url) {
  console.error('Missing required environment variable: DATABASE_URL');
  process.exit(1);
}
const migrationsFolder = path.resolve(process.env.LOXO_MIGRATIONS_DIR?.trim() || 'drizzle');

const pool = new pg.Pool({ connectionString: url, max: 1 });
try {
  await migrate(drizzle(pool), { migrationsFolder });
  console.log(`Migrations applied from ${migrationsFolder}`);
} finally {
  await pool.end();
}
