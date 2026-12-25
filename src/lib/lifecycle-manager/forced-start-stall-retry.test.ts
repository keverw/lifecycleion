import { expect, test } from 'bun:test';
import { sleep } from '../sleep';
import { BaseComponent } from './base-component';
import { Plain, deferred, setup } from './test-helpers';

// A shutdown pass with `retryStalled` that begins while a forced start of a stalled
// component is in flight joins that start. If the start fails and leaves the component
// stalled again, the pass retries the stall as it would any other.

test('retryStalled retries a stall whose in-flight forced start failed', async () => {
  const { logger, manager } = setup();
  const gate = deferred();
  let startCalls = 0;
  let forceCalls = 0;

  class Component extends BaseComponent {
    constructor() {
      super(logger, { name: 'forced', shutdownGracefulTimeoutMS: 20 });
    }

    public async start(): Promise<void> {
      startCalls++;
      if (startCalls === 2) {
        await gate.promise;
        throw new Error('forced start failed');
      }
    }

    public async stop(): Promise<void> {
      // Never finishes, leaving the component stalled.
      await new Promise<void>(() => {});
    }

    public onShutdownForce(): void {
      forceCalls++;
      if (forceCalls === 1) {
        throw new Error('first force failed');
      }
    }
  }

  await manager.registerComponent(new Component());
  await manager.startComponent('forced');
  await manager.stopComponent('forced');
  expect(manager.getComponentStatus('forced')?.state).toBe('stalled');

  const pendingStart = manager.startComponent('forced', { forceStalled: true });
  await Promise.resolve();
  const pendingStop = manager.stopAllComponents({ retryStalled: true });
  gate.resolve();

  expect((await pendingStart).success).toBe(false);
  const result = await pendingStop;
  expect(forceCalls).toBe(2);
  expect(result.success).toBe(true);
  expect(manager.getComponentStatus('forced')?.state).toBe('stopped');
});

test('a retried stall does not leave its dependencies protected', async () => {
  const { logger, manager } = setup();
  const gate = deferred();
  let startCalls = 0;
  let forceCalls = 0;

  class Component extends BaseComponent {
    constructor() {
      super(logger, {
        name: 'forced',
        dependencies: ['db'],
        shutdownGracefulTimeoutMS: 20,
      });
    }

    public async start(): Promise<void> {
      startCalls++;
      if (startCalls === 2) {
        await gate.promise;
        throw new Error('forced start failed');
      }
    }

    public async stop(): Promise<void> {
      await new Promise<void>(() => {});
    }

    public onShutdownForce(): void {
      forceCalls++;
      if (forceCalls === 1) {
        throw new Error('first force failed');
      }
    }
  }

  await manager.registerComponent(new Plain(logger, 'db'));
  await manager.registerComponent(new Component());
  await manager.startAllComponents();
  await manager.stopComponent('forced');
  expect(manager.getComponentStatus('forced')?.state).toBe('stalled');

  const pendingStart = manager.startComponent('forced', { forceStalled: true });
  await Promise.resolve();
  const pendingStop = manager.stopAllComponents({ retryStalled: true });
  gate.resolve();

  expect((await pendingStart).success).toBe(false);
  const result = await pendingStop;
  expect(result.success).toBe(true);
  expect(manager.getComponentStatus('forced')?.state).toBe('stopped');
  expect(manager.getComponentStatus('db')?.state).toBe('stopped');
});

for (const ending of ['fails', 'hangs']) {
  test(`a late start whose cleanup stalled still ends as timed out after a forced start ${ending}`, async () => {
    const { logger, manager } = setup();
    const first = deferred();
    const second = deferred();
    second.promise.catch(() => {});
    let startCalls = 0;
    let forceCalls = 0;

    class Component extends BaseComponent {
      constructor() {
        super(logger, { name: 'late' });
      }

      public start(): Promise<void> {
        startCalls++;
        if (startCalls === 1) {
          return first.promise;
        }
        return ending === 'hangs'
          ? second.promise
          : Promise.reject(new Error('retry failed'));
      }

      public stop(): Promise<void> {
        return Promise.reject(new Error('stop failed'));
      }

      public onShutdownForce(): void {
        forceCalls++;
        if (forceCalls === 1) {
          throw new Error('first force failed');
        }
      }
    }

    const component = new Component();
    Object.defineProperty(component, 'startupTimeoutMS', { value: 20 });
    await manager.registerComponent(component);
    try {
      const timedOut = await manager.startComponent('late');
      expect(timedOut.code).toBe('component_startup_timeout');
      first.resolve();
      await sleep(20);
      expect(manager.getStalledComponentNames()).toEqual(['late']);
      const forced = await manager.startComponent('late', {
        forceStalled: true,
      });
      expect(forced.success).toBe(false);
      expect(startCalls).toBe(2);
      expect(manager.getStalledComponentNames()).toEqual(['late']);

      // No force runs beside a `start()` still running, so a hung one ends first.
      second.reject(new Error('retry failed late'));
      await sleep(20);
      await manager.stopAllComponents();
      expect(forceCalls).toBe(2);
      const status = manager.getComponentStatus('late');
      expect(status?.state).toBe('starting-timed-out');
      expect(status?.lastError).toBe(timedOut.error);
    } finally {
      await manager.stopAllComponents();
      await logger.close();
    }
  });
}

test('a hung forced start that comes up late is stopped when the stall it was made over ended first, after a start that could not be observed', async () => {
  const { logger, manager } = setup();
  const component = new Plain(logger, 'late');
  const first = deferred();
  const second = deferred();
  const firstStop = deferred();
  let startCalls = 0;
  let stopCalls = 0;
  let open = 0;
  component.start = () => {
    startCalls++;
    if (startCalls === 1) {
      let reads = 0;
      void Object.defineProperty(first.promise, 'constructor', {
        get() {
          if (reads++ === 0) {
            throw new Error('cannot observe');
          }
          return Promise;
        },
      });
      return first.promise;
    }
    return second.promise.then(() => {
      open++;
    });
  };
  component.stop = () => {
    stopCalls++;
    if (stopCalls === 1) {
      return firstStop.promise;
    }
    open--;
    return Promise.resolve();
  };
  component.onShutdownForce = () => {
    throw new Error('force failed');
  };
  Object.defineProperty(component, 'startupTimeoutMS', { value: 20 });
  Object.defineProperty(component, 'shutdownGracefulTimeoutMS', { value: 20 });
  await manager.registerComponent(component);
  try {
    await manager.startComponent('late');
    first.resolve();
    for (
      let waited = 0;
      manager.getStalledComponentNames().length === 0 && waited < 5000;
      waited += 10
    ) {
      await sleep(10);
    }
    expect(manager.getStalledComponentNames()).toEqual(['late']);
    const forced = await manager.startComponent('late', { forceStalled: true });
    expect(forced.code).toBe('component_startup_timeout');
    firstStop.resolve();
    await sleep(20);
    expect(manager.getStalledComponentNames()).toEqual([]);
    second.resolve();
    await sleep(50);
    expect(stopCalls).toBe(2);
    expect(open).toBe(0);
  } finally {
    firstStop.resolve();
    second.resolve();
    await manager.stopAllComponents();
    await logger.close();
  }
});
