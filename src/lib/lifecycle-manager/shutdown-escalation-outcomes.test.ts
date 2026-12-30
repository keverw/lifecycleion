import { expect, test } from 'bun:test';
import { testMS } from '../internal/test-time-utils';
import { deferred, Plain, sendSignal, setup, Stalls } from './test-helpers';

test('an armed retry delivers its signal:shutdown before the force handler runs', async () => {
  const order: string[] = [];
  const { logger, manager } = setup({
    repeatedShutdownRequestPolicy: {
      forceAfterCount: 1,
      withinMS: 10_000,
      onForceShutdown: () => {
        order.push('force');
      },
    },
  });
  await manager.registerComponent(new Stalls(logger, 'a'));
  await manager.startAllComponents();
  const firstPass = new Promise<void>((resolve) => {
    manager.once('lifecycle-manager:shutdown-completed', () => resolve());
  });
  sendSignal(manager, 'SIGINT');
  await firstPass;
  expect(manager.getLastShutdownResult()?.success).toBe(false);

  manager.on('signal:shutdown', () => {
    order.push('signal');
  });
  try {
    sendSignal(manager, 'SIGINT');
    expect(order).toEqual(['signal', 'force']);
  } finally {
    await new Promise((resolve) => setTimeout(resolve, 10));
    await logger.close();
  }
});

test('a stall retry refused for an invalid force budget reports the refusal', async () => {
  const { logger, manager } = setup();
  const component = new Stalls(logger, 'a');
  await manager.registerComponent(component);
  await manager.startAllComponents();
  try {
    const first = await manager.stopAllComponents();
    expect(first.success).toBe(false);
    expect(manager.getComponentStatus('a')?.state).toBe('stalled');

    (
      component as unknown as { shutdownForceTimeoutMS: number }
    ).shutdownForceTimeoutMS = Number.NaN;
    const retry = await manager.stopAllComponents({ retryStalled: true });
    expect(manager.getComponentStatus('a')?.state).toBe('stalled');
    expect(retry.code).toBe('invalid_options');
    expect(retry.error).toBeInstanceOf(Error);
  } finally {
    await logger.close();
  }
});

test('with retries off, a pass still protects the dependencies of a force stop already running', async () => {
  const { logger, manager } = setup();
  const database = new Plain(logger, 'database');
  const api = new Plain(logger, 'api', ['database']);
  const force = deferred();
  let databaseStops = 0;
  let forceCalls = 0;
  api.stop = () => Promise.reject(new Error('stop failed'));
  // The first force fails, leaving a stall; the retry's force keeps running.
  Object.assign(api, {
    onShutdownForce: (): Promise<void> => {
      forceCalls++;
      return forceCalls === 1
        ? Promise.reject(new Error('force failed'))
        : force.promise;
    },
  });
  // The force has to outlast both passes below, so its own limit is off.
  Object.defineProperty(api, 'shutdownForceTimeoutMS', { value: 0 });
  database.stop = () => {
    databaseStops++;
    return Promise.resolve();
  };
  await manager.registerComponent(database);
  await manager.registerComponent(api);
  await manager.startAllComponents();
  try {
    await manager.stopAllComponents();
    expect(manager.getComponentStatus('api')?.state).toBe('stalled');
    const retry = await manager.stopAllComponents({
      retryStalled: true,
      timeoutMS: testMS(50),
    });
    expect(retry.code).toBe('shutdown_timeout');
    expect(manager.getComponentStatus('api')?.state).toBe('force-stopping');
    expect(databaseStops).toBe(0);

    await manager.stopAllComponents({
      retryStalled: false,
      keepStuckDependencies: false,
      timeoutMS: testMS(50),
    });
    expect(databaseStops).toBe(0);
    expect(manager.getComponentStatus('database')?.state).toBe('running');
  } finally {
    force.resolve();
    await new Promise((resolve) => setTimeout(resolve, 10));
    await manager.stopAllComponents();
    await logger.close();
  }
});
