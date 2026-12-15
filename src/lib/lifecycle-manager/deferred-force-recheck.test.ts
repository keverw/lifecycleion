import { expect, test } from 'bun:test';
import { Logger } from '../logger';
import { ArraySink } from '../logger/sinks/array';
import { LifecycleManager } from './lifecycle-manager';
import type { ForceShutdownContext } from './types';
import { Plain, sendSignal, Stalls } from './test-helpers';

// An armed retry fires its force handler after `signal:shutdown` is delivered, so it
// checks the cycle again then: a listener can have reset it.

function shutdownCompleted(manager: LifecycleManager): Promise<void> {
  return new Promise<void>((resolve) => {
    manager.once('lifecycle-manager:shutdown-completed', () => {
      resolve();
    });
  });
}

async function armedManager(): Promise<{
  logger: Logger;
  manager: LifecycleManager;
  forced: ForceShutdownContext[];
}> {
  const logger = new Logger({
    sinks: [new ArraySink()],
    callProcessExit: false,
  });
  const forced: ForceShutdownContext[] = [];
  const manager = new LifecycleManager({
    logger,
    shutdownWarningTimeoutMS: -1,
    repeatedShutdownRequestPolicy: {
      forceAfterCount: 1,
      withinMS: 5000,
      onForceShutdown: (context): void => {
        forced.push(context);
      },
    },
  });
  await manager.registerComponent(new Stalls(logger, 'stuck'));
  await manager.registerComponent(new Plain(logger, 'fine'));
  await manager.startAllComponents();
  // The first press seeds the cycle; its pass stalls, which arms the window.
  const done = shutdownCompleted(manager);
  sendSignal(manager, 'SIGTERM');
  await done;
  expect(manager.getShutdownEscalationStatus().isArmed).toBe(true);
  return { logger, manager, forced };
}

test('an armed retry does not force a cycle a signal:shutdown listener reset', async () => {
  const { logger, manager, forced } = await armedManager();
  let startup: Promise<unknown> | undefined;
  manager.once('signal:shutdown', () => {
    startup = manager.startAllComponents({ ignoreStalledComponents: true });
  });

  try {
    sendSignal(manager, 'SIGTERM');
    await startup;
    expect(forced).toEqual([]);
  } finally {
    await logger.close();
  }
});
