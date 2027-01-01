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
      DATABASE_URL: `postgres://postgres:postgres@localhost:5434/${testDatabase}`,
    },
    fileParallelism: false,
  },
});
