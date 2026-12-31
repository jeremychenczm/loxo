import type { Server } from 'node:http';
import { describeArmedFaults } from './modules/ownership/crash-points';
import { runLeases } from './modules/ownership/lease';
import { startReconciler } from './modules/ownership/reconciler';
import { handOffActiveRuns } from './modules/runs/wake';
import { workshopGitReady } from './modules/workshop/platform-ops';
import { attachWsGateway } from './ws/gateway';

export interface Engine {
  /**
   * Stops starting runs and hands off the ones in flight. HTTP must stay open
   * until this settles, since agents reach the control plane through it.
   */
  drain(): Promise<void>;
  /** Releases the run leases once HTTP is closed. */
  close(): Promise<void>;
}

/**
 * The team workflow's background work: the task websocket, run leases, and the
 * reconciler, which takes over runs whose owner died (this process included)
 * and promotes waiting runs.
 */
export function startEngine(server: Server): Engine {
  const faults = describeArmedFaults();
  if (faults) console.warn(`Fault injection armed: ${faults}`);

  const gateway = attachWsGateway(server);
  server.once('listening', () => {
    void workshopGitReady().then((ready) => {
      if (!ready) console.warn('git 2.38 or later is required for workshops on a repository; they will be refused');
    });
  });
  const stopReconciler = startReconciler(runLeases);

  return {
    async drain() {
      runLeases.drain();
      await stopReconciler();
      await handOffActiveRuns();
      await gateway.shutdown();
    },
    close: () => runLeases.stop(),
  };
}
