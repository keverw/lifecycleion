import { expect, test } from 'bun:test';
import type { ShutdownResult } from './types';
import { deferred, Plain, setup } from './test-helpers';

// A component's `stop()` that requests a shutdown pass straight from the manager and
// awaits it: the pass does not wait for that stop, which is awaiting the pass.

test('a shutdown pass that stop() requests and awaits does not wait for that stop', async () => {
  const { logger, manager } = setup();
  const self = new Plain(logger, 'self');
  let pass: ShutdownResult | undefined;
  self.stop = async (): Promise<void> => {
    pass = await manager.stopAllComponents({ timeoutMS: 2000 });
  };
  await manager.registerComponent(self);
  await manager.startComponent('self');

  try {
    const startedAt = Date.now();
    const result = await manager.stopComponent('self');
    expect(result.success).toBe(true);
    expect(pass?.code).not.toBe('shutdown_timeout');
    expect(Date.now() - startedAt).toBeLessThan(1000);
  } finally {
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a start interrupted by shutdown whose automatic stop stalls attaches signals', async () => {
  const { logger, manager } = setup({ attachSignalsOnStart: true });
  let attachCalls = 0;
  manager.attachSignals = (): void => {
    attachCalls++;
  };
  const stuck = new Plain(logger, 'stuck');
  const gate = deferred();
  Object.assign(stuck, {
    start: () => gate.promise,
    stop: () => Promise.reject(new Error('stop exploded')),
    onShutdownForce: undefined,
  });
  await manager.registerComponent(stuck);

  try {
    const start = manager.startComponent('stuck');
    const shutdown = manager.stopAllComponents({ timeoutMS: 200 });
    gate.resolve();
    await start;
    await shutdown;
    expect(manager.getStalledComponents().map(({ name }) => name)).toEqual([
      'stuck',
    ]);
    expect(attachCalls).toBe(1);
  } finally {
    await logger.close();
  }
});
