import { assertRequiredEnv, config } from './config';
import { startServer } from './server';

assertRequiredEnv();

const running = await startServer();

let shuttingDown = false;

/** Graceful shutdown within a time budget; past the budget the process exits anyway. */
async function shutdown(trigger: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`Received ${trigger}, shutting down`);

  const forceExit = setTimeout(() => {
    console.error('Shutdown timed out, exiting');
    process.exit(1);
  }, config.shutdownTimeoutMs);
  forceExit.unref();

  try {
    await running.shutdown();
    process.exit(0);
  } catch (error) {
    console.error('Shutdown error:', error);
    process.exit(1);
  }
}

process.once('SIGINT', () => void shutdown('SIGINT'));
process.once('SIGTERM', () => void shutdown('SIGTERM'));
// A parent process can ask for the same shutdown over IPC; on Windows a
// signal from outside cannot be caught, it simply ends the process.
process.on('message', (message) => {
  if ((message as { type?: unknown } | null)?.type === 'shutdown') void shutdown('a shutdown message');
});
