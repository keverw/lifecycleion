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

test('a shutdown pass an automatic stop requests and awaits does not join the start that owns that stop', async () => {
  const { logger, manager } = setup();
  const late = new Plain(logger, 'late');
  const gate = deferred();
  let pass: ShutdownResult | undefined;
  let stopFinished: () => void = () => {};
  const stopDone = new Promise<void>((resolve) => {
    stopFinished = resolve;
  });
  Object.assign(late, {
    start: () => gate.promise,
    stop: async (): Promise<void> => {
      // Under the stop's own 5 s limit, so a pass that waits is the one that times out.
      pass = await manager.stopAllComponents({ timeoutMS: 3000 });
      stopFinished();
    },
  });
  await manager.registerComponent(late);

  try {
    const start = manager.startComponent('late');
    // The first pass gives up on the pending start at its deadline.
    const first = await manager.stopAllComponents({ timeoutMS: 20 });
    expect(first.code).toBe('shutdown_timeout');
    const startedAt = Date.now();
    // The start comes up late; its automatic stop requests and awaits a second pass.
    gate.resolve();
    await start;
    await stopDone;
    expect(pass?.code).not.toBe('shutdown_timeout');
    expect(Date.now() - startedAt).toBeLessThan(2500);
  } finally {
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('two starts interrupted by shutdown whose automatic stops are both refused attach signals', async () => {
  const { logger, manager } = setup({ attachSignalsOnStart: true });
  let attachCalls = 0;
  manager.attachSignals = (): void => {
    attachCalls++;
  };
  const gate = deferred();
  const components = ['first', 'second'].map((name) => {
    const component = new Plain(logger, name);
    Object.assign(component, { start: () => gate.promise });
    return component;
  });
  for (const component of components) {
    await manager.registerComponent(component);
  }

  try {
    const starts = components.map((component) =>
      manager.startComponent(component.getName()),
    );
    const shutdown = manager.stopAllComponents({ timeoutMS: 200 });
    // Their stops are refused as invalid configuration, so both stay up.
    for (const component of components) {
      Object.defineProperty(component, 'shutdownGracefulTimeoutMS', {
        value: NaN,
        configurable: true,
      });
    }
    gate.resolve();
    await Promise.all(starts);
    await shutdown;
    expect(manager.isComponentRunning('first')).toBe(true);
    expect(manager.isComponentRunning('second')).toBe(true);
    expect(attachCalls).toBeGreaterThanOrEqual(1);
  } finally {
    for (const component of components) {
      Object.defineProperty(component, 'shutdownGracefulTimeoutMS', {
        value: 1000,
      });
    }
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a start interrupted by shutdown that a started listener stalls attaches signals', async () => {
  const { logger, manager } = setup({ attachSignalsOnStart: true });
  let attachCalls = 0;
  manager.attachSignals = (): void => {
    attachCalls++;
  };
  const stuck = new Plain(logger, 'stuck');
  const gate = deferred();
  Object.assign(stuck, {
    start: () => gate.promise,
    onShutdownForce: undefined,
  });
  await manager.registerComponent(stuck);
  let stop: Promise<unknown> | undefined;
  manager.once('component:started', () => {
    stop = manager.stopComponent('stuck', { forceImmediate: true });
  });

  try {
    const start = manager.startComponent('stuck');
    // The pass gives up on the pending start at its deadline.
    await manager.stopAllComponents({ timeoutMS: 20 });
    gate.resolve();
    await start;
    await stop;
    expect(manager.getStalledComponents().map(({ name }) => name)).toEqual([
      'stuck',
    ]);
    expect(attachCalls).toBe(1);
  } finally {
    await logger.close();
  }
});
