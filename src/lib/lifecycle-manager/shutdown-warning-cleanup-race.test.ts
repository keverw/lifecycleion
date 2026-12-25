import { expect, test } from 'bun:test';
import { Logger } from '../logger';
import { LifecycleManager } from './lifecycle-manager';
import { sleep } from '../sleep';
import { deferred, Plain } from './test-helpers';

test.each([0, 100])(
  'shutdown warning leaves out a component whose signals failed to attach (timeout: %s)',
  async (shutdownWarningTimeoutMS) => {
    const logger = new Logger({ sinks: [], callProcessExit: false });
    const manager = new LifecycleManager({
      logger,
      attachSignalsOnStart: true,
      shutdownWarningTimeoutMS,
    });
    const component = new Plain(logger, 'component');
    const stopEntered = deferred();
    const finishStop = deferred();
    let warningCalls = 0;
    let warningSelectedEvents = 0;
    let warningCompletedEvents = 0;
    let warningSkippedEvents = 0;
    component.onShutdownWarning = () => {
      warningCalls++;
    };
    component.stop = async () => {
      stopEntered.resolve();
      await finishStop.promise;
    };
    // Exercise the real failed-attachment rollback. The public stop API is guarded
    // during shutdown, but automatic cleanup of a failed start must still run.
    manager.attachSignals = () => {
      throw new Error('signal transport unavailable');
    };
    let shutdown: ReturnType<typeof manager.stopAllComponents> | undefined;
    manager.once('component:started', () => {
      shutdown = manager.stopAllComponents({ timeoutMS: 0 });
    });
    manager.on('component:shutdown-warning', () => {
      warningSelectedEvents++;
    });
    manager.on('component:shutdown-warning-skipped', () => {
      warningSkippedEvents++;
    });
    manager.on('component:shutdown-warning-completed', () => {
      warningCompletedEvents++;
    });
    await manager.registerComponent(component);
    const startup = manager.startComponent('component');
    try {
      await stopEntered.promise;
      expect(manager.getComponentStatus('component')?.state).toBe('stopping');
      // Up only to be stopped, it is no target of the warning, whose timeout passes here.
      // Zero-deadline shutdown still joins that cleanup before it can finish.
      await sleep(shutdownWarningTimeoutMS + 20);
      const expectNoWarning = (): void => {
        expect(warningSelectedEvents).toBe(0);
        expect(warningCalls).toBe(0);
        expect(warningCompletedEvents).toBe(0);
        expect(warningSkippedEvents).toBe(0);
      };
      expectNoWarning();
      expect(manager.getComponentStatus('component')?.state).toBe('stopping');
      finishStop.resolve();
      expect((await shutdown)?.success).toBe(true);
      expectNoWarning();
    } finally {
      finishStop.resolve();
      expect((await startup).code).toBe('signal_attach_failed');
      await shutdown;
      await manager.stopAllComponents();
    }
  },
);
