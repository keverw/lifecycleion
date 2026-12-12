import { expect, test } from 'bun:test';
import { Logger } from '../logger';
import { ArraySink } from '../logger/sinks/array';
import { LifecycleManager } from './lifecycle-manager';
import { deferred, Plain } from './test-helpers';
import type { StartupOptions, StartupResult } from './types';

// Holds the first startup it is handed until released.
class HoldsFirstStartup extends LifecycleManager {
  public hold: Promise<void> | undefined;

  public override async startAllComponents(
    options?: StartupOptions,
  ): Promise<StartupResult> {
    const hold = this.hold;
    this.hold = undefined;
    if (hold !== undefined) {
      await hold;
    }
    return await super.startAllComponents(options);
  }
}

test('a request to stay down refused by a later restart also cancels an earlier restart still handing over to its startup', async () => {
  const logger = new Logger({
    sinks: [new ArraySink()],
    callProcessExit: false,
  });
  const manager = new HoldsFirstStartup({
    logger,
    shutdownWarningTimeoutMS: -1,
  });
  const api = new Plain(logger, 'api');
  await manager.registerComponent(api);
  await manager.startAllComponents();
  const release = deferred();
  manager.hold = release.promise;
  try {
    // The first restart stops `api`, then waits in its startup override.
    const first = manager.restartAllComponents();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(manager.isComponentRunning('api')).toBe(false);

    // A second restart's stop phase is running when the request to stay down arrives:
    // refused there, and recorded on that pass.
    const second = manager.restartAllComponents();
    const stop = await manager.stopAllComponents();
    expect(stop.success).toBe(false);
    await second;

    release.resolve();
    const result = await first;
    expect(result.success).toBe(false);
    expect(manager.isComponentRunning('api')).toBe(false);
  } finally {
    release.resolve();
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('editing the last shutdown result from a shutdown-completed listener does not change what a restart decides', async () => {
  const logger = new Logger({
    sinks: [new ArraySink()],
    callProcessExit: false,
  });
  const manager = new LifecycleManager({
    logger,
    shutdownWarningTimeoutMS: -1,
  });
  const api = new Plain(logger, 'api');
  await manager.registerComponent(api);
  await manager.startAllComponents();
  manager.on('lifecycle-manager:shutdown-completed', () => {
    const last = manager.getLastShutdownResult();
    if (last) {
      last.success = false;
      last.code = 'cleanup_incomplete';
    }
  });
  try {
    const result = await manager.restartAllComponents();
    expect(result.success).toBe(true);
    expect(manager.isComponentRunning('api')).toBe(true);
  } finally {
    await manager.stopAllComponents();
    await logger.close();
  }
});
