import type { AddressInfo } from 'node:net';
import { describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({ closeDb: vi.fn(async () => {}) }));

vi.mock('../../src/db/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/db/client')>()),
  closeDb: db.closeDb,
}));
vi.mock('../../src/modules/auth/operator.service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/modules/auth/operator.service')>()),
  issueOperatorSetupToken: vi.fn(async () => null),
}));

const { startServer } = await import('../../src/server');

describe('startServer', () => {
  it('serves the app, then closes HTTP and the database pool on shutdown', async () => {
    const running = await startServer(0);
    const { port } = running.server.address() as AddressInfo;
    expect((await fetch(`http://127.0.0.1:${port}/health`)).status).toBe(200);
    expect((await fetch(`http://127.0.0.1:${port}/api/tasks`)).status).toBe(404);

    await running.shutdown();

    expect(running.server.listening).toBe(false);
    expect(db.closeDb).toHaveBeenCalledTimes(1);
  });
});
