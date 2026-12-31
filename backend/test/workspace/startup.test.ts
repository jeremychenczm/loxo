import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const engine = vi.hoisted(() => {
  const state = { listeningDuringDrain: [] as boolean[] };
  const drain = vi.fn(async () => {});
  const close = vi.fn(async () => {});
  const startEngine = vi.fn((server: Server) => {
    drain.mockImplementation(async () => {
      state.listeningDuringDrain.push(server.listening);
    });
    return { drain, close };
  });
  return { state, drain, close, startEngine };
});

vi.mock('../../src/engine', () => ({ startEngine: engine.startEngine }));
vi.mock('../../src/db/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/db/client')>()),
  closeDb: vi.fn(async () => {}),
}));
vi.mock('../../src/modules/auth/operator.service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/modules/auth/operator.service')>()),
  issueOperatorSetupToken: vi.fn(async () => null),
}));

const { startServer } = await import('../../src/server');

beforeEach(() => {
  vi.clearAllMocks();
  engine.state.listeningDuringDrain = [];
});

describe('startServer', () => {
  it('starts none of the engine in workspace mode', async () => {
    const running = await startServer('workspace', 0);
    try {
      expect(engine.startEngine).not.toHaveBeenCalled();
      const { port } = running.server.address() as AddressInfo;
      expect((await fetch(`http://127.0.0.1:${port}/health`)).status).toBe(200);
      expect((await fetch(`http://127.0.0.1:${port}/api/tasks`)).status).toBe(404);
    } finally {
      await running.shutdown();
    }
    expect(running.server.listening).toBe(false);
  });

  it('starts the engine in engine mode and hands off runs while HTTP is still open', async () => {
    const running = await startServer('engine', 0);
    expect(engine.startEngine).toHaveBeenCalledTimes(1);

    await running.shutdown();

    expect(engine.state.listeningDuringDrain).toEqual([true]);
    expect(engine.close).toHaveBeenCalledTimes(1);
    expect(engine.drain.mock.invocationCallOrder[0]).toBeLessThan(engine.close.mock.invocationCallOrder[0]!);
    expect(running.server.listening).toBe(false);
  });
});
