import os from 'node:os';
import path from 'node:path';
import { defineConfig } from 'vitest/config';

// Separate checkouts running the suite at the same time each set their own database name.
const testDatabase = process.env.LOXO_TEST_DATABASE ?? 'swarmdev_test';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['test/**/*.test.ts'],
    globalSetup: ['test/global-setup.ts'],
    env: {
      JWT_SECRET: 'test-jwt-secret',
      SECRETS_KEY: 'oGkxLXhSTGGdzenXWYyLW9leHnJHUzlXY1YyY3ZJdEU=',
      DATABASE_URL: `postgres://postgres:postgres@localhost:5434/${testDatabase}`,
      // The run-level tests drive single runs on tasks outside a workshop.
      LOXO_LEGACY_TASKS: 'on',
      // Suites register fixture directories as any account; operator-only creation is covered in operator.test.ts.
      LOXO_REPOSITORY_SOURCES: 'github,directory',
      LOXO_REPOSITORY_CREATORS: 'all',
      // Clone tests serve remotes from a local git HTTP server.
      LOXO_ALLOW_LOCAL_REMOTES: 'on',
      // Workspaces and adapters the suite creates stay out of the developer's data/storage.
      STORAGE_ROOT: process.env.STORAGE_ROOT ?? path.join(os.tmpdir(), 'loxo-test-storage'),
    },
    fileParallelism: false,
    // `npm run test:coverage`: the run-ownership, recovery and workshop engine modules must stay covered.
    coverage: {
      provider: 'v8',
      include: [
        'src/lib/child-env.ts',
        'src/modules/ownership/**/*.ts',
        'src/modules/workshop/**/*.ts',
        'src/modules/hosts/launcher/launcher.ts',
        'src/modules/control-plane/run-token.ts',
        'src/modules/runs/run-effects.ts',
      ],
      reporter: ['text', 'json-summary'],
      thresholds: { lines: 90 },
    },
  },
});
