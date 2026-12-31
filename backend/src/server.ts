import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { config, type AppMode } from './config';
import { closeDb } from './db/client';
import { createApp } from './http/app';
import { issueOperatorSetupToken } from './modules/auth/operator.service';

export interface RunningServer {
  server: Server;
  /**
   * Graceful shutdown. In engine mode the runs in flight are handed off first,
   * with HTTP still open; then connections and the database pool close.
   */
  shutdown(): Promise<void>;
}

/** Starts the backend. Workspace mode starts none of the engine's background work. */
export async function startServer(mode: AppMode, port: number = config.port): Promise<RunningServer> {
  const app = createApp(mode);
  const server = createServer(app);
  const engine = mode === 'engine' ? (await import('./engine')).startEngine(server) : null;

  await new Promise<void>((resolve) => server.listen(port, resolve));
  const bound = (server.address() as AddressInfo).port;
  console.log(`Loxo backend listening on http://localhost:${bound}${mode === 'workspace' ? ' (workspace mode)' : ''}`);
  announceOperatorSetup();

  return {
    server,
    async shutdown() {
      await engine?.drain();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await engine?.close();
      await closeDb();
    },
  };
}

function announceOperatorSetup(): void {
  issueOperatorSetupToken().then(
    (token) => {
      if (!token) return;
      const hours = Math.round(config.operatorSetupTtlMs / 3_600_000);
      console.log(`No operator account yet. One-time setup token (valid ${hours} h): ${token}`);
      console.log('Create the operator with POST /auth/setup { token, email, password, username }.');
    },
    (error) => console.error('Could not issue an operator setup token:', error)
  );
}
