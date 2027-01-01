import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { config } from './config';
import { closeDb } from './db/client';
import { createApp } from './http/app';
import { issueOperatorSetupToken } from './modules/auth/operator.service';

export interface RunningServer {
  server: Server;
  /** Graceful shutdown: stops taking connections, then closes the database pool. */
  shutdown(): Promise<void>;
}

export async function startServer(port: number = config.port): Promise<RunningServer> {
  const server = createServer(createApp());

  await new Promise<void>((resolve) => server.listen(port, resolve));
  const bound = (server.address() as AddressInfo).port;
  console.log(`Loxo backend listening on http://localhost:${bound}`);
  announceOperatorSetup();

  return {
    server,
    async shutdown() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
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
