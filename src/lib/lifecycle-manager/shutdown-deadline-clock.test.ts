import { expect, test } from 'bun:test';
import { Plain, setup } from './test-helpers';

// The shutdown budget is counted from when the pass is accepted, and read from the
// clock at each stop: synchronous caller code can spend it before the timer ever runs.

function spin(ms: number): void {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    // busy wait: synchronous caller code
  }
}

test('time spent in shutdown-initiated listeners counts against the budget', async () => {
  const { logger, manager } = setup();
  const api = new Plain(logger, 'api');
  let stops = 0;
  api.stop = () => {
    stops++;
    return Promise.resolve();
  };
  await manager.registerComponent(api);
  await manager.startComponent('api');
  manager.once('lifecycle-manager:shutdown-initiated', () => spin(30));
  try {
    const result = await manager.stopAllComponents({ timeoutMS: 5 });
    expect(result.code).toBe('shutdown_timeout');
    expect(stops).toBe(0);
  } finally {
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a stop that spends the budget synchronously keeps the next stop from starting', async () => {
  const { logger, manager } = setup();
  const first = new Plain(logger, 'first');
  const second = new Plain(logger, 'second');
  const stopped: string[] = [];
  // Stopped in reverse registration order: `second` first.
  second.stop = () => {
    stopped.push('second');
    spin(4);
    return Promise.resolve();
  };
  first.stop = () => {
    stopped.push('first');
    return Promise.resolve();
  };
  await manager.registerComponent(first);
  await manager.registerComponent(second);
  await manager.startComponent('first');
  await manager.startComponent('second');
  try {
    const result = await manager.stopAllComponents({ timeoutMS: 1 });
    expect(result.code).toBe('shutdown_timeout');
    // `second` may not even start if setup spent the 1 ms first: what matters is that
    // nothing starts after the budget is gone.
    expect(stopped).not.toContain('first');
  } finally {
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a stop whose option reads spend the budget does not call stop()', async () => {
  const { logger, manager } = setup();
  const slow = new Plain(logger, 'slow');
  let stops = 0;
  slow.stop = () => {
    stops++;
    return Promise.resolve();
  };
  await manager.registerComponent(slow);
  await manager.startComponent('slow');
  // Read as the stop prepares, before it claims the component.
  Object.defineProperty(slow, 'shutdownGracefulTimeoutMS', {
    get: () => {
      spin(60);
      return 1000;
    },
    configurable: true,
  });

  try {
    const result = await manager.stopAllComponents({ timeoutMS: 30 });
    expect(result.code).toBe('shutdown_timeout');
    expect(stops).toBe(0);
    expect(manager.isComponentRunning('slow')).toBe(true);
  } finally {
    Object.defineProperty(slow, 'shutdownGracefulTimeoutMS', { value: 1000 });
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a warning hook read that spends the budget keeps the hook from being called', async () => {
  const { logger, manager } = setup({ shutdownWarningTimeoutMS: 1000 });
  const slow = new Plain(logger, 'slow');
  let warnings = 0;
  Object.defineProperty(slow, 'onShutdownWarning', {
    get: () => {
      spin(60);
      return () => {
        warnings++;
        return new Promise(() => {});
      };
    },
  });
  await manager.registerComponent(slow);
  await manager.startComponent('slow');
  const timedOut: string[][] = [];
  manager.on(
    'lifecycle-manager:shutdown-warning-timeout',
    ({ pending }: { pending: string[] }) => {
      timedOut.push(pending);
    },
  );

  try {
    const startedAt = Date.now();
    const result = await manager.stopAllComponents({ timeoutMS: 30 });
    expect(result.code).toBe('shutdown_timeout');
    expect(warnings).toBe(0);
    expect(timedOut).toEqual([['slow']]);
    // Not another warning budget past the pass's deadline.
    expect(Date.now() - startedAt).toBeLessThan(500);
  } finally {
    await manager.stopAllComponents();
    await logger.close();
  }
});
