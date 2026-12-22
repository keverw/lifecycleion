import { expect, test } from 'bun:test';
import { Logger } from '../logger';
import { ArraySink } from '../logger/sinks/array';
import { LifecycleManager } from './lifecycle-manager';
import { coreOf, deferred, Plain, setup } from './test-helpers';

// Under `haltOnStall`, a shutdown halts on a failed stop it did not run itself - a
// concurrent stop that stalled anew, a start's own stop once it came up under the pass,
// a late start's cleanup - as on a failure of its own stop, and does not wait on other
// work first: a start with no deadline, a cleanup, or another concurrent stop.

function stallsOnStop(component: Plain): void {
  component.stop = () => Promise.reject(new Error('stop failed'));
  component.onShutdownForce = () => {
    throw new Error('force failed');
  };
}

function repair(component: Plain): void {
  component.stop = () => Promise.resolve();
  component.onShutdownForce = () => {};
}

test('a late cleanup that stalls while the pass waits on a start with no deadline halts the pass', async () => {
  const { logger, manager } = setup();
  const cache = new Plain(logger, 'cache');
  const workerA = new Plain(logger, 'worker-a');
  const workerB = new Plain(logger, 'worker-b', ['cache']);
  const startA = deferred();
  const startB = deferred();
  workerA.start = () => startA.promise;
  Object.defineProperty(workerA, 'startupTimeoutMS', { value: 10 });
  stallsOnStop(workerA);
  workerB.start = () => startB.promise;
  Object.defineProperty(workerB, 'startupTimeoutMS', { value: 0 });
  await manager.registerComponent(cache);
  await manager.registerComponent(workerA);
  await manager.registerComponent(workerB);
  await manager.startComponent('cache');
  expect((await manager.startComponent('worker-a')).code).toBe(
    'component_startup_timeout',
  );
  const startingB = manager.startComponent('worker-b');
  try {
    const startedAt = Date.now();
    const shutdown = manager.stopAllComponents({
      timeoutMS: 1000,
      haltOnStall: true,
    });
    setTimeout(() => startA.resolve(), 20);
    const result = await shutdown;
    expect(result.code).not.toBe('shutdown_timeout');
    expect(Date.now() - startedAt).toBeLessThan(500);
    expect(manager.getStalledComponentNames()).toEqual(['worker-a']);
    expect(manager.isComponentRunning('cache')).toBe(true);
  } finally {
    startB.resolve();
    await startingB;
    repair(workerA);
    await manager.stopAllComponents({ retryStalled: true });
    await logger.close();
  }
});

test('a concurrent stop that stalled before the pass reaches a start with no deadline halts it before that wait', async () => {
  const { logger, manager } = setup();
  const database = new Plain(logger, 'database');
  const cache = new Plain(logger, 'cache');
  const slow = new Plain(logger, 'slow', ['database']);
  const head = new Plain(logger, 'head');
  const slowStart = deferred();
  const cacheStop = deferred();
  let cacheStopping: Promise<unknown> | undefined;
  slow.start = () => slowStart.promise;
  Object.defineProperty(slow, 'startupTimeoutMS', { value: 0 });
  cache.stop = () => cacheStop.promise;
  cache.onShutdownForce = () => {
    throw new Error('force failed');
  };
  // Stopped first: the cache's concurrent stop stalls under it.
  head.stop = async () => {
    cacheStop.reject(new Error('stop failed'));
    await cacheStopping;
  };
  // Stopped in this order: `cache` (another caller's stop, skipped), `head`, during
  // whose stop the cache stalls, then `database`, which `slow`'s start needs.
  await manager.registerComponent(database);
  await manager.registerComponent(head);
  await manager.registerComponent(cache);
  await manager.registerComponent(slow);
  for (const name of ['database', 'cache', 'head']) {
    await manager.startComponent(name);
  }
  const slowStarting = manager.startComponent('slow');
  try {
    cacheStopping = manager.stopComponent('cache');
    const startedAt = Date.now();
    const result = await manager.stopAllComponents({
      timeoutMS: 1000,
      haltOnStall: true,
    });
    expect(result.code).not.toBe('shutdown_timeout');
    expect(Date.now() - startedAt).toBeLessThan(500);
    expect(manager.getStalledComponentNames()).toEqual(['cache']);
    expect(manager.isComponentRunning('database')).toBe(true);
  } finally {
    slowStart.resolve();
    await slowStarting;
    repair(cache);
    await manager.stopAllComponents({ retryStalled: true });
    await logger.close();
  }
});

test('a concurrent stop that stalls while the pass waits on another concurrent stop halts the pass', async () => {
  const { logger, manager } = setup();
  const database = new Plain(logger, 'database');
  const worker = new Plain(logger, 'worker', ['database']);
  const other = new Plain(logger, 'other');
  const workerStop = deferred();
  const otherStop = deferred();
  worker.stop = () => workerStop.promise;
  worker.onShutdownForce = () => {
    throw new Error('force failed');
  };
  other.stop = () => otherStop.promise;
  for (const component of [database, worker, other]) {
    await manager.registerComponent(component);
    await manager.startComponent(component.getName());
  }
  const workerStopping = manager.stopComponent('worker');
  const otherStopping = manager.stopComponent('other');
  try {
    const startedAt = Date.now();
    const shutdown = manager.stopAllComponents({
      timeoutMS: 1000,
      haltOnStall: true,
    });
    setTimeout(() => workerStop.reject(new Error('stop failed')), 20);
    const result = await shutdown;
    expect(result.code).not.toBe('shutdown_timeout');
    expect(Date.now() - startedAt).toBeLessThan(500);
    expect(manager.getStalledComponentNames()).toEqual(['worker']);
    expect(manager.isComponentRunning('database')).toBe(true);
  } finally {
    otherStop.resolve();
    await otherStopping;
    await workerStopping;
    repair(worker);
    await manager.stopAllComponents({ retryStalled: true });
    await logger.close();
  }
});

test('a start that comes up and stalls while the pass waits on an earlier start halts the pass', async () => {
  const { logger, manager } = setup();
  const database = new Plain(logger, 'database');
  const late = new Plain(logger, 'late');
  const first = new Plain(logger, 'first', ['database']);
  const firstStart = deferred();
  const lateStart = deferred();
  first.start = () => firstStart.promise;
  late.start = () => lateStart.promise;
  stallsOnStop(late);
  for (const component of [first, late]) {
    Object.defineProperty(component, 'startupTimeoutMS', { value: 0 });
  }
  // Joined in shutdown order: `first`, then `late`.
  await manager.registerComponent(database);
  await manager.registerComponent(late);
  await manager.registerComponent(first);
  await manager.startComponent('database');
  const firstStarting = manager.startComponent('first');
  const lateStarting = manager.startComponent('late');
  try {
    const shutdown = manager.stopAllComponents({
      timeoutMS: 1000,
      haltOnStall: true,
    });
    lateStart.resolve();
    setTimeout(() => firstStart.reject(new Error('start failed')), 20);
    await shutdown;
    expect(manager.getStalledComponentNames()).toEqual(['late']);
    expect(manager.isComponentRunning('database')).toBe(true);
  } finally {
    firstStart.resolve();
    await firstStarting;
    await lateStarting;
    repair(late);
    await manager.stopAllComponents({ retryStalled: true });
    await logger.close();
  }
});

test('a forced start of a stall that fails during the pass does not halt it when stalls are not retried', async () => {
  const { logger, manager } = setup();
  // `database` is unrelated to `worker`, but needed by `idle`, whose start is still
  // running as the pass begins: so the pass reaches it once the forced start failed.
  const database = new Plain(logger, 'database');
  const idle = new Plain(logger, 'idle', ['database']);
  const worker = new Plain(logger, 'worker');
  const forcedStart = deferred();
  stallsOnStop(worker);
  await manager.registerComponent(database);
  await manager.registerComponent(idle);
  await manager.registerComponent(worker);
  await manager.startComponent('database');
  await manager.startComponent('worker');
  try {
    await manager.stopComponent('worker');
    expect(manager.getStalledComponentNames()).toEqual(['worker']);
    worker.start = () => forcedStart.promise;
    Object.defineProperty(worker, 'startupTimeoutMS', { value: 0 });
    idle.start = () => new Promise<void>((resolve) => setTimeout(resolve, 30));
    const forcing = manager.startComponent('worker', { forceStalled: true });
    const idleStarting = manager.startComponent('idle');
    const shutdown = manager.stopAllComponents({
      timeoutMS: 1000,
      retryStalled: false,
      haltOnStall: true,
    });
    setTimeout(() => forcedStart.reject(new Error('start failed')), 5);
    await forcing;
    await idleStarting;
    await shutdown;
    expect(manager.getStalledComponentNames()).toEqual(['worker']);
    expect(manager.isComponentRunning('database')).toBe(false);
  } finally {
    repair(worker);
    await manager.stopAllComponents({ retryStalled: true });
    await logger.close();
  }
});

test('a start whose own stop under the pass crashes and leaves it running halts the pass', async () => {
  const { logger, manager } = setup();
  // `database` is unrelated to `worker`, but needed by `idle`, whose start is still
  // running as the pass begins: so the pass reaches it after joining `worker`.
  const database = new Plain(logger, 'database');
  const idle = new Plain(logger, 'idle', ['database']);
  const worker = new Plain(logger, 'worker');
  const workerStart = deferred();
  let databaseStops = 0;
  worker.start = () => workerStart.promise;
  Object.defineProperty(worker, 'startupTimeoutMS', { value: 0 });
  idle.start = () => new Promise<void>((resolve) => setTimeout(resolve, 30));
  database.stop = () => {
    databaseStops++;
    return Promise.resolve();
  };
  await manager.registerComponent(database);
  await manager.registerComponent(idle);
  await manager.registerComponent(worker);
  await manager.startComponent('database');
  const workerStarting = manager.startComponent('worker');
  const idleStarting = manager.startComponent('idle');
  try {
    Object.defineProperty(worker, 'shutdownGracefulTimeoutMS', {
      get: (): never => {
        throw new Error('getter exploded');
      },
      configurable: true,
    });
    const shutdown = manager.stopAllComponents({
      timeoutMS: 1000,
      haltOnStall: true,
    });
    setTimeout(() => workerStart.resolve(), 5);
    await shutdown;
    await idleStarting;
    expect(manager.isComponentRunning('worker')).toBe(true);
    expect(databaseStops).toBe(0);
  } finally {
    await workerStarting;
    Object.defineProperty(worker, 'shutdownGracefulTimeoutMS', {
      value: 1000,
      configurable: true,
    });
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('allowStopWithPendingStarts does not wait for a forced start of a stall still within its deadline', async () => {
  const { logger, manager } = setup();
  const worker = new Plain(logger, 'worker');
  const forcedStart = deferred();
  stallsOnStop(worker);
  await manager.registerComponent(worker);
  await manager.startComponent('worker');
  try {
    await manager.stopComponent('worker');
    worker.start = () => forcedStart.promise;
    Object.defineProperty(worker, 'startupTimeoutMS', { value: 0 });
    const forcing = manager.startComponent('worker', { forceStalled: true });
    const startedAt = Date.now();
    const result = await manager.stopAllComponents({
      timeoutMS: 2000,
      allowStopWithPendingStarts: true,
    });
    expect(result.code).toBe('cleanup_incomplete');
    expect(Date.now() - startedAt).toBeLessThan(1000);
    forcedStart.reject(new Error('start failed'));
    await forcing;
  } finally {
    forcedStart.reject(new Error('start failed'));
    repair(worker);
    await manager.stopAllComponents({ retryStalled: true });
    await logger.close();
  }
});

test('a skipped component another caller is stopping is retried by the pass when that stop stalls', async () => {
  const { logger, manager } = setup();
  const database = new Plain(logger, 'database');
  const cache = new Plain(logger, 'cache', ['database']);
  const worker = new Plain(logger, 'worker', ['cache']);
  const head = new Plain(logger, 'head');
  const workerStop = deferred();
  const cacheStop = deferred();
  const order: string[] = [];
  let forceCalls = 0;
  worker.stop = () => workerStop.promise;
  cache.stop = () => cacheStop.promise;
  cache.onShutdownForce = () => {
    forceCalls++;
    if (forceCalls === 1) {
      throw new Error('force failed');
    }
    order.push('cache');
  };
  database.stop = () => {
    order.push('database');
    return Promise.resolve();
  };
  // The pass skips `cache` for `worker`'s stop, comes back to it once that stop
  // settles - finding the cache's own stop still underway - and then that stop stalls.
  head.stop = () => {
    setTimeout(() => workerStop.resolve(), 5);
    setTimeout(() => cacheStop.reject(new Error('stop failed')), 30);
    return Promise.resolve();
  };
  for (const component of [database, cache, worker, head]) {
    await manager.registerComponent(component);
    await manager.startComponent(component.getName());
  }
  const workerStopping = manager.stopComponent('worker');
  const cacheStopping = manager.stopComponent('cache', {
    allowStopWithRunningDependents: true,
  });
  try {
    const result = await manager.stopAllComponents({
      timeoutMS: 2000,
      retryStalled: true,
      haltOnStall: false,
    });
    await workerStopping;
    await cacheStopping;
    expect(forceCalls).toBe(2);
    expect(order).toEqual(['cache', 'database']);
    expect(result.success).toBe(true);
  } finally {
    workerStop.resolve();
    cacheStop.resolve();
    repair(cache);
    await manager.stopAllComponents({ retryStalled: true });
    await logger.close();
  }
});

test('a stop in flight as the pass begins that stalls while the pass waits on a start halts it', async () => {
  const { logger, manager } = setup();
  const database = new Plain(logger, 'database');
  const worker = new Plain(logger, 'worker', ['database']);
  const workerStart = deferred();
  const databaseStop = deferred();
  database.stop = () => databaseStop.promise;
  database.onShutdownForce = () => {
    throw new Error('force failed');
  };
  worker.start = () => workerStart.promise;
  Object.defineProperty(worker, 'startupTimeoutMS', { value: 0 });
  await manager.registerComponent(database);
  await manager.registerComponent(worker);
  await manager.startComponent('database');
  const workerStarting = manager.startComponent('worker');
  const databaseStopping = manager.stopComponent('database', {
    allowStopWithRunningDependents: true,
  });
  try {
    const startedAt = Date.now();
    const shutdown = manager.stopAllComponents({
      timeoutMS: 1000,
      haltOnStall: true,
    });
    setTimeout(() => databaseStop.reject(new Error('stop failed')), 20);
    const result = await shutdown;
    expect(result.code).not.toBe('shutdown_timeout');
    expect(Date.now() - startedAt).toBeLessThan(500);
    expect(manager.getStalledComponentNames()).toEqual(['database']);
  } finally {
    workerStart.resolve();
    await workerStarting;
    await databaseStopping;
    repair(database);
    await manager.stopAllComponents({ retryStalled: true });
    await logger.close();
  }
});

test("a start's own stop begun under an earlier pass that stalls under a later one halts the later pass", async () => {
  const { logger, manager } = setup();
  const worker = new Plain(logger, 'worker');
  const other = new Plain(logger, 'other');
  const workerStart = deferred();
  const workerStop = deferred();
  const otherStart = deferred();
  worker.start = () => workerStart.promise;
  Object.defineProperty(worker, 'startupTimeoutMS', { value: 0 });
  worker.stop = () => workerStop.promise;
  worker.onShutdownForce = () => {
    throw new Error('force failed');
  };
  Object.defineProperty(worker, 'shutdownGracefulTimeoutMS', { value: 5000 });
  other.start = () => otherStart.promise;
  Object.defineProperty(other, 'startupTimeoutMS', { value: 0 });
  await manager.registerComponent(worker);
  await manager.registerComponent(other);
  const workerStarting = manager.startComponent('worker');
  let otherStarting: Promise<unknown> | undefined;
  try {
    const first = manager.stopAllComponents({ timeoutMS: 60 });
    setTimeout(() => workerStart.resolve(), 10);
    expect((await first).code).toBe('shutdown_timeout');
    otherStarting = manager.startComponent('other');
    const startedAt = Date.now();
    const second = manager.stopAllComponents({
      timeoutMS: 1000,
      haltOnStall: true,
    });
    setTimeout(() => workerStop.reject(new Error('stop failed')), 20);
    const result = await second;
    expect(result.code).not.toBe('shutdown_timeout');
    expect(Date.now() - startedAt).toBeLessThan(500);
    expect(manager.getStalledComponentNames()).toEqual(['worker']);
  } finally {
    otherStart.resolve();
    await otherStarting;
    await workerStarting;
    repair(worker);
    await manager.stopAllComponents({ retryStalled: true });
    await logger.close();
  }
});

test("a forced start's own stop refused under the pass is reported as failed to stop, not as not attempted", async () => {
  const { logger, manager } = setup();
  const db = new Plain(logger, 'db');
  const worker = new Plain(logger, 'worker', ['db']);
  const forcedStart = deferred();
  stallsOnStop(worker);
  await manager.registerComponent(db);
  await manager.registerComponent(worker);
  await manager.startComponent('db');
  await manager.startComponent('worker');
  try {
    await manager.stopComponent('worker');
    expect(manager.getStalledComponentNames()).toEqual(['worker']);
    worker.start = () => forcedStart.promise;
    Object.defineProperty(worker, 'startupTimeoutMS', { value: 0 });
    const forcing = manager.startComponent('worker', { forceStalled: true });
    Object.defineProperty(worker, 'shutdownGracefulTimeoutMS', {
      value: -1,
      configurable: true,
    });
    const shutdown = manager.stopAllComponents({
      timeoutMS: 1000,
      haltOnStall: true,
    });
    setTimeout(() => forcedStart.resolve(), 5);
    const result = await shutdown;
    await forcing;
    expect(result.code).toBe('invalid_options');
    expect(result.reason).toContain('Failed to stop: worker');
    expect(result.reason).toContain('Not attempted: db');
    expect(result.reason).not.toContain('Not attempted: worker');
  } finally {
    Object.defineProperty(worker, 'shutdownGracefulTimeoutMS', {
      value: 1000,
      configurable: true,
    });
    repair(worker);
    await manager.stopAllComponents({ retryStalled: true });
    await logger.close();
  }
});

test('a rollback stop that stalls while its start is still settling halts a pass waiting on another start', async () => {
  const { logger, manager } = setup({ attachSignalsOnStart: true });
  const worker = new Plain(logger, 'worker');
  const other = new Plain(logger, 'other');
  const workerStop = deferred();
  const otherStart = deferred();
  worker.stop = () => workerStop.promise;
  worker.onShutdownForce = () => {
    throw new Error('force failed');
  };
  other.start = () => otherStart.promise;
  Object.defineProperty(other, 'startupTimeoutMS', { value: 0 });
  manager.attachSignals = (): never => {
    throw new Error('attach exploded');
  };
  await manager.registerComponent(worker);
  await manager.registerComponent(other);
  const otherStarting = manager.startComponent('other');
  // Its start comes up, the signal attach fails, and its rollback stop is pending.
  const workerStarting = manager.startComponent('worker');
  try {
    await new Promise((resolve) => setTimeout(resolve, 10));
    const startedAt = Date.now();
    const shutdown = manager.stopAllComponents({
      timeoutMS: 1000,
      haltOnStall: true,
    });
    setTimeout(() => workerStop.reject(new Error('stop failed')), 20);
    const result = await shutdown;
    expect(result.code).not.toBe('shutdown_timeout');
    expect(Date.now() - startedAt).toBeLessThan(500);
    expect(manager.getStalledComponentNames()).toEqual(['worker']);
  } finally {
    otherStart.resolve();
    await otherStarting;
    await workerStarting;
    repair(worker);
    await manager.stopAllComponents({ retryStalled: true });
    await logger.close();
  }
});

test('a concurrent stop a haltOnStall break never reaches is reported as cleanup still in progress', async () => {
  const { logger, manager } = setup();
  const pending = new Plain(logger, 'still-stopping');
  const head = new Plain(logger, 'head');
  const pendingStop = deferred();
  pending.stop = () => pendingStop.promise;
  // Stopped first, and stalls: the break comes before the loop reaches `still-stopping`.
  stallsOnStop(head);
  await manager.registerComponent(pending);
  await manager.registerComponent(head);
  await manager.startComponent('still-stopping');
  await manager.startComponent('head');
  const pendingStopping = manager.stopComponent('still-stopping');
  try {
    const result = await manager.stopAllComponents({
      timeoutMS: 1000,
      haltOnStall: true,
    });
    expect(manager.getComponentStatus('still-stopping')?.state).toBe(
      'stopping',
    );
    expect(result.code).toBe('cleanup_incomplete');
    expect(result.reason).not.toContain('Not attempted: still-stopping');
  } finally {
    pendingStop.resolve();
    await pendingStopping;
    repair(head);
    await manager.stopAllComponents({ retryStalled: true });
    await logger.close();
  }
});

test('stalls recorded before the pass are not rescanned for every check it makes', async () => {
  const { logger, manager } = setup();
  const count = 60;
  const stalled: Plain[] = [];
  for (let index = 0; index < count; index++) {
    const component = new Plain(logger, `stalled-${index}`);
    stallsOnStop(component);
    stalled.push(component);
    await manager.registerComponent(component);
    await manager.registerComponent(new Plain(logger, `healthy-${index}`));
    await manager.startComponent(`stalled-${index}`);
    await manager.startComponent(`healthy-${index}`);
    await manager.stopComponent(`stalled-${index}`);
  }
  expect(manager.getStalledComponentNames()).toHaveLength(count);
  for (const component of stalled) {
    repair(component);
  }
  const stalls = coreOf(manager).state.stalledComponents;
  let visits = 0;
  const get = stalls.get.bind(stalls);
  const entries = stalls.entries.bind(stalls);
  stalls.get = (name) => {
    visits++;
    return get(name);
  };
  Object.defineProperty(stalls, Symbol.iterator, {
    configurable: true,
    value: function* () {
      for (const entry of entries()) {
        visits++;
        yield entry;
      }
    },
  });
  try {
    const result = await manager.stopAllComponents({
      timeoutMS: 5000,
      haltOnStall: true,
    });
    expect(result.success).toBe(true);
    // Linear in the components: a rescan per check would be about count * count * 2.
    expect(visits).toBeLessThan(count * 20);
  } finally {
    await logger.close();
  }
});

test('a force retry still running from an earlier pass is reported in progress when a new stall halts the pass', async () => {
  const { logger, manager } = setup();
  const worker = new Plain(logger, 'worker');
  const head = new Plain(logger, 'head');
  const forceRetry = deferred();
  stallsOnStop(worker);
  await manager.registerComponent(worker);
  await manager.registerComponent(head);
  await manager.startComponent('worker');
  try {
    await manager.stopComponent('worker');
    expect(manager.getStalledComponentNames()).toEqual(['worker']);
    Object.assign(worker, { onShutdownForce: () => forceRetry.promise });
    const first = await manager.stopAllComponents({
      timeoutMS: 50,
      retryStalled: true,
    });
    expect(first.code).toBe('shutdown_timeout');
    expect(manager.getComponentStatus('worker')?.state).toBe('force-stopping');
    stallsOnStop(head);
    await manager.startComponent('head');
    const result = await manager.stopAllComponents({
      timeoutMS: 1000,
      retryStalled: false,
      haltOnStall: true,
    });
    expect(manager.getComponentStatus('worker')?.state).toBe('force-stopping');
    expect(result.code).toBe('cleanup_incomplete');
    expect(result.reason).toContain(
      'Shutdown is still in progress for: worker',
    );
  } finally {
    forceRetry.resolve();
    repair(worker);
    repair(head);
    await manager.stopAllComponents({ retryStalled: true });
    await logger.close();
  }
});

test("a stall's forced start still running is reported in progress when a new stall halts the pass", async () => {
  const { logger, manager } = setup();
  const worker = new Plain(logger, 'worker');
  const head = new Plain(logger, 'head');
  const forcedStart = deferred();
  stallsOnStop(worker);
  await manager.registerComponent(worker);
  await manager.registerComponent(head);
  await manager.startComponent('worker');
  await manager.startComponent('head');
  try {
    await manager.stopComponent('worker');
    worker.start = () => forcedStart.promise;
    Object.defineProperty(worker, 'startupTimeoutMS', { value: 0 });
    const forcing = manager.startComponent('worker', { forceStalled: true });
    stallsOnStop(head);
    const result = await manager.stopAllComponents({
      timeoutMS: 1000,
      retryStalled: false,
      haltOnStall: true,
    });
    expect(manager.getComponentStatus('worker')?.state).toBe('starting');
    expect(result.code).toBe('cleanup_incomplete');
    expect(result.reason).toContain(
      'Shutdown is still in progress for: worker',
    );
    forcedStart.reject(new Error('start failed'));
    await forcing;
  } finally {
    forcedStart.reject(new Error('start failed'));
    repair(worker);
    repair(head);
    await manager.stopAllComponents({ retryStalled: true });
    await logger.close();
  }
});

test('a pass past its deadline does not halt or log for a failure recorded after it', async () => {
  const sink = new ArraySink();
  const logger = new Logger({ sinks: [sink], callProcessExit: false });
  const manager = new LifecycleManager({
    logger,
    shutdownWarningTimeoutMS: -1,
  });
  const worker = new Plain(logger, 'worker');
  const other = new Plain(logger, 'other');
  const workerStart = deferred();
  const workerStop = deferred();
  const otherStart = deferred();
  worker.start = () => workerStart.promise;
  Object.defineProperty(worker, 'startupTimeoutMS', { value: 0 });
  worker.stop = () => workerStop.promise;
  worker.onShutdownForce = () => {
    throw new Error('force failed');
  };
  Object.defineProperty(worker, 'shutdownGracefulTimeoutMS', { value: 5000 });
  other.start = () => otherStart.promise;
  Object.defineProperty(other, 'startupTimeoutMS', { value: 0 });
  const extra = new Plain(logger, 'extra');
  await manager.registerComponent(worker);
  await manager.registerComponent(other);
  await manager.registerComponent(extra);
  const otherStarting = manager.startComponent('other');
  const workerStarting = manager.startComponent('worker');
  try {
    const shutdown = manager.stopAllComponents({
      timeoutMS: 60,
      haltOnStall: true,
    });
    setTimeout(() => workerStart.resolve(), 10);
    expect((await shutdown).code).toBe('shutdown_timeout');
    // A start begun since cancels the follow-up shutdown, which would log a halt.
    await manager.startComponent('extra');
    workerStop.reject(new Error('stop failed'));
    await workerStarting;
    expect(manager.getStalledComponentNames()).toEqual(['worker']);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(
      sink.logs.filter((entry) =>
        entry.message.includes('Halting shutdown after component stop failure'),
      ),
    ).toEqual([]);
  } finally {
    otherStart.resolve();
    await otherStarting;
    repair(worker);
    await manager.stopAllComponents({ retryStalled: true });
    await logger.close();
  }
});

test('stalls that recover during the pass are not checked again', async () => {
  const { logger, manager } = setup();
  const count = 40;
  const stops: ReturnType<typeof deferred<void>>[] = [];
  const stopping: Promise<unknown>[] = [];
  for (let index = 0; index < count; index++) {
    const component = new Plain(logger, `flaky-${index}`);
    const stop = deferred();
    stops.push(stop);
    component.stop = () => stop.promise;
    component.onShutdownForce = () => {
      throw new Error('force failed');
    };
    Object.defineProperty(component, 'shutdownGracefulTimeoutMS', {
      value: 5,
    });
    await manager.registerComponent(component);
    await manager.registerComponent(new Plain(logger, `healthy-${index}`));
    await manager.startComponent(`flaky-${index}`);
    await manager.startComponent(`healthy-${index}`);
  }
  const head = new Plain(logger, 'head');
  // Stopped first: the concurrent stops stall under it, then complete late.
  head.stop = async () => {
    while (manager.getStalledComponentNames().length < count) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    for (const stop of stops) {
      stop.resolve();
    }
    while (manager.getStalledComponentNames().length > 0) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  };
  await manager.registerComponent(head);
  await manager.startComponent('head');
  for (let index = 0; index < count; index++) {
    stopping.push(manager.stopComponent(`flaky-${index}`));
  }
  const stalls = coreOf(manager).state.stalledComponents;
  let visits = 0;
  const get = stalls.get.bind(stalls);
  stalls.get = (name) => {
    visits++;
    return get(name);
  };
  try {
    const result = await manager.stopAllComponents({
      timeoutMS: 5000,
      haltOnStall: true,
    });
    expect(result.success).toBe(true);
    // Linear in the components: checking the recovered names on every check would be
    // about count * count * 2.
    expect(visits).toBeLessThan(count * 20);
  } finally {
    await Promise.all(stopping);
    await logger.close();
  }
});

test("a stall's forced start that timed out with start() still running is reported in progress when a new stall halts the pass", async () => {
  const { logger, manager } = setup();
  const worker = new Plain(logger, 'worker');
  const head = new Plain(logger, 'head');
  const forcedStart = deferred();
  stallsOnStop(worker);
  await manager.registerComponent(worker);
  await manager.registerComponent(head);
  await manager.startComponent('worker');
  await manager.startComponent('head');
  try {
    await manager.stopComponent('worker');
    worker.start = () => forcedStart.promise;
    Object.defineProperty(worker, 'startupTimeoutMS', { value: 10 });
    const forced = await manager.startComponent('worker', {
      forceStalled: true,
    });
    expect(forced.code).toBe('component_startup_timeout');
    expect(manager.getComponentStatus('worker')?.state).toBe('stalled');
    stallsOnStop(head);
    const result = await manager.stopAllComponents({
      timeoutMS: 1000,
      retryStalled: false,
      haltOnStall: true,
    });
    expect(result.code).toBe('cleanup_incomplete');
    expect(result.reason).toContain(
      'Shutdown is still in progress for: worker',
    );
  } finally {
    forcedStart.reject(new Error('start failed'));
    repair(worker);
    repair(head);
    await new Promise((resolve) => setTimeout(resolve, 10));
    await manager.stopAllComponents({ retryStalled: true });
    await logger.close();
  }
});

test("a pass's own stop that fails after its deadline does not halt or log for it", async () => {
  const sink = new ArraySink();
  const logger = new Logger({ sinks: [sink], callProcessExit: false });
  const manager = new LifecycleManager({
    logger,
    shutdownWarningTimeoutMS: -1,
  });
  const worker = new Plain(logger, 'worker');
  const workerStop = deferred();
  let isStopEntered = false;
  worker.stop = () => {
    isStopEntered = true;
    return workerStop.promise;
  };
  worker.onShutdownForce = () => {
    throw new Error('force failed');
  };
  Object.defineProperty(worker, 'shutdownGracefulTimeoutMS', { value: 5000 });
  await manager.registerComponent(worker);
  await manager.startComponent('worker');
  try {
    const result = await manager.stopAllComponents({
      timeoutMS: 200,
      haltOnStall: true,
    });
    expect(isStopEntered).toBe(true);
    expect(result.code).toBe('shutdown_timeout');
    // A status read that fails once the pass has answered does not cost it the log.
    Object.assign(manager, {
      isComponentRunning: (): never => {
        throw new Error('status exploded');
      },
    });
    workerStop.reject(new Error('stop failed'));
    while (manager.getStalledComponentNames().length === 0) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(
      sink.logs.filter((entry) =>
        entry.message.includes('Halting shutdown after component stop failure'),
      ),
    ).toEqual([]);
    // The failure itself is still logged.
    expect(
      sink.logs.some((entry) =>
        entry.message.startsWith('Component failed to stop'),
      ),
    ).toBe(true);
  } finally {
    Reflect.deleteProperty(manager, 'isComponentRunning');
    repair(worker);
    await manager.stopAllComponents({ retryStalled: true });
    await logger.close();
  }
});

test('a force retry from an earlier pass that succeeds while the pass waits is reported stopped', async () => {
  const { logger, manager } = setup();
  const worker = new Plain(logger, 'worker');
  const forceRetry = deferred();
  stallsOnStop(worker);
  await manager.registerComponent(worker);
  await manager.startComponent('worker');
  try {
    await manager.stopComponent('worker');
    let isForceEntered = false;
    Object.assign(worker, {
      onShutdownForce: () => {
        isForceEntered = true;
        return forceRetry.promise;
      },
    });
    const first = await manager.stopAllComponents({
      timeoutMS: 200,
      retryStalled: true,
    });
    expect(isForceEntered).toBe(true);
    expect(first.code).toBe('shutdown_timeout');
    const second = manager.stopAllComponents({
      timeoutMS: 1000,
      retryStalled: false,
    });
    setTimeout(() => forceRetry.resolve(), 10);
    const result = await second;
    expect(result.success).toBe(true);
    expect(result.stoppedComponents).toEqual(['worker']);
  } finally {
    forceRetry.resolve();
    repair(worker);
    await manager.stopAllComponents({ retryStalled: true });
    await logger.close();
  }
});

test('failed stops that recover during the pass are not checked again', async () => {
  const { logger, manager } = setup();
  const count = 30;
  const starts: ReturnType<typeof deferred<void>>[] = [];
  const stops: ReturnType<typeof deferred<void>>[] = [];
  const starting: Promise<unknown>[] = [];
  for (let index = 0; index < count; index++) {
    const worker = new Plain(logger, `worker-${index}`);
    const start = deferred();
    const stop = deferred();
    starts.push(start);
    stops.push(stop);
    worker.start = () => start.promise;
    Object.defineProperty(worker, 'startupTimeoutMS', { value: 0 });
    worker.stop = () => stop.promise;
    worker.onShutdownForce = () => {
      throw new Error('force failed');
    };
    Object.defineProperty(worker, 'shutdownGracefulTimeoutMS', { value: 5 });
    await manager.registerComponent(worker);
    await manager.registerComponent(new Plain(logger, `healthy-${index}`));
    await manager.startComponent(`healthy-${index}`);
  }
  const head = new Plain(logger, 'head');
  let isHeadDone = false;
  // Stopped first: each worker comes up under the pass, its own stop stalls, and then
  // completes late, all before the pass checks again.
  head.stop = async () => {
    for (const start of starts) {
      start.resolve();
    }
    while (manager.getStalledComponentNames().length < count) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    for (const stop of stops) {
      stop.resolve();
    }
    while (manager.getStalledComponentNames().length > 0) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    isHeadDone = true;
  };
  await manager.registerComponent(head);
  await manager.startComponent('head');
  for (let index = 0; index < count; index++) {
    starting.push(manager.startComponent(`worker-${index}`));
  }
  const isComponentRunning = manager.isComponentRunning.bind(manager);
  let workerReads = 0;
  manager.isComponentRunning = (name: string): boolean => {
    if (isHeadDone && name.startsWith('worker-')) {
      workerReads++;
    }
    return isComponentRunning(name);
  };
  try {
    const result = await manager.stopAllComponents({
      timeoutMS: 5000,
      haltOnStall: true,
    });
    expect(isHeadDone).toBe(true);
    expect(result.success).toBe(true);
    // Linear: reading every recovered worker on every check would be about
    // count * count * 2.
    expect(workerReads).toBeLessThan(count * 10);
  } finally {
    await Promise.all(starting);
    await logger.close();
  }
});

function busyWait(ms: number): void {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    // Holds the thread past the deadline, so continuations run before its timer.
  }
}

test('a last stop that succeeds past the deadline before its timer runs answers shutdown_timeout', async () => {
  const { logger, manager } = setup();
  const worker = new Plain(logger, 'worker');
  worker.stop = () => {
    busyWait(60);
    return Promise.resolve();
  };
  await manager.registerComponent(worker);
  await manager.startComponent('worker');
  try {
    const result = await manager.stopAllComponents({ timeoutMS: 30 });
    expect(result.code).toBe('shutdown_timeout');
    expect(result.stoppedComponents).toEqual(['worker']);
  } finally {
    await logger.close();
  }
});

test('a joined failure recorded past the deadline before its timer runs answers shutdown_timeout', async () => {
  const { logger, manager } = setup();
  const cache = new Plain(logger, 'cache');
  const cacheStop = deferred();
  cache.stop = () => cacheStop.promise;
  let forceCalls = 0;
  cache.onShutdownForce = () => {
    forceCalls++;
    busyWait(80);
    throw new Error('force failed');
  };
  await manager.registerComponent(cache);
  await manager.startComponent('cache');
  const cacheStopping = manager.stopComponent('cache');
  try {
    const passing = manager.stopAllComponents({
      timeoutMS: 40,
      haltOnStall: true,
    });
    // Once the pass has joined the stop: its graceful phase fails, and the force it
    // escalates to runs past the pass's deadline, ahead of the deadline's timer. Driven
    // by the failure rather than a graceful timer racing the deadline's.
    await new Promise((resolve) => setTimeout(resolve, 0));
    cacheStop.reject(new Error('stop failed'));
    const result = await passing;
    expect(forceCalls).toBe(1);
    expect(manager.getStalledComponentNames()).toEqual(['cache']);
    expect(result.code).toBe('shutdown_timeout');
  } finally {
    await cacheStopping;
    repair(cache);
    await manager.stopAllComponents({ retryStalled: true });
    await logger.close();
  }
});

test('a stall whose original stop completes late during the pass is reported stopped', async () => {
  const { logger, manager } = setup();
  const db = new Plain(logger, 'db');
  const worker = new Plain(logger, 'worker', ['db']);
  const head = new Plain(logger, 'head');
  const workerStop = deferred();
  worker.stop = () => workerStop.promise;
  Object.defineProperty(worker, 'shutdownGracefulTimeoutMS', { value: 5 });
  worker.onShutdownForce = () => {
    throw new Error('force failed');
  };
  head.stop = async () => {
    workerStop.resolve();
    while (manager.getComponentStatus('worker')?.state !== 'stopped') {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  };
  await manager.registerComponent(db);
  await manager.registerComponent(worker);
  await manager.registerComponent(head);
  await manager.startAllComponents();
  try {
    await manager.stopComponent('worker');
    expect(manager.getStalledComponentNames()).toEqual(['worker']);
    const result = await manager.stopAllComponents({
      timeoutMS: 1000,
      retryStalled: false,
    });
    expect(result.success).toBe(true);
    expect([...result.stoppedComponents].sort()).toEqual([
      'db',
      'head',
      'worker',
    ]);
  } finally {
    await logger.close();
  }
});

test('a pass whose last step skips a stall past the deadline answers shutdown_timeout without haltOnStall', async () => {
  const { logger, manager } = setup();
  const worker = new Plain(logger, 'worker');
  stallsOnStop(worker);
  await manager.registerComponent(worker);
  await manager.startComponent('worker');
  try {
    await manager.stopComponent('worker');
    expect(manager.getStalledComponentNames()).toEqual(['worker']);
    // Its retry finds no force handler, and reading it runs past the deadline: the
    // pass goes on to its end with no stop of its own to read the clock after.
    Object.defineProperty(worker, 'onShutdownForce', {
      configurable: true,
      get: (): undefined => {
        busyWait(60);
        return undefined;
      },
    });
    const result = await manager.stopAllComponents({
      timeoutMS: 30,
      retryStalled: true,
      haltOnStall: false,
      allowStopWithPendingStarts: true,
    });
    expect(result.code).toBe('shutdown_timeout');
  } finally {
    Object.defineProperty(worker, 'onShutdownForce', {
      configurable: true,
      writable: true,
      value: () => {},
    });
    repair(worker);
    await manager.stopAllComponents({ retryStalled: true });
    await logger.close();
  }
});

test('final accounting that reads dependencies past the deadline answers shutdown_timeout with its duration', async () => {
  const { logger, manager } = setup();
  const db = new Plain(logger, 'db');
  const worker = new Plain(logger, 'worker', ['db']);
  const head = new Plain(logger, 'head');
  const workerStop = deferred();
  let isHeadStopped = false;
  worker.stop = () => workerStop.promise;
  Object.defineProperty(worker, 'shutdownGracefulTimeoutMS', { value: 5000 });
  Object.defineProperty(worker, 'getDependencies', {
    configurable: true,
    value: (): string[] => {
      if (isHeadStopped) {
        busyWait(60);
      }
      return ['db'];
    },
  });
  head.stop = () => {
    isHeadStopped = true;
    return Promise.reject(new Error('stop failed'));
  };
  head.onShutdownForce = () => {
    throw new Error('force failed');
  };
  // Stopped in this order: `worker` (another caller's stop, so `db` is skipped for
  // it), then `head`, which stalls and halts the pass: the accounting then reads
  // `worker`'s dependencies to settle `db`.
  await manager.registerComponent(head);
  await manager.registerComponent(db);
  await manager.registerComponent(worker);
  await manager.startAllComponents();
  const workerStopping = manager.stopComponent('worker');
  try {
    const result = await manager.stopAllComponents({
      timeoutMS: 40,
      haltOnStall: true,
    });
    expect(isHeadStopped).toBe(true);
    expect(result.code).toBe('shutdown_timeout');
    // Timers and the clock can round apart by a millisecond or so.
    expect(result.durationMS).toBeGreaterThanOrEqual(35);
  } finally {
    isHeadStopped = false;
    workerStop.resolve();
    await workerStopping;
    repair(head);
    await manager.stopAllComponents({ retryStalled: true });
    await logger.close();
  }
});

test('no stop starts once dependency reads have spent the budget', async () => {
  const { logger, manager } = setup();
  const dbx = new Plain(logger, 'dbx');
  const unrelated = new Plain(logger, 'unrelated');
  const first = new Plain(logger, 'first');
  const owner = new Plain(logger, 'owner', ['dbx']);
  const ownerStop = deferred();
  let isReadSlow = false;
  let stopsCalled = 0;
  owner.stop = () => ownerStop.promise;
  Object.defineProperty(owner, 'shutdownGracefulTimeoutMS', { value: 5000 });
  Object.defineProperty(owner, 'getDependencies', {
    configurable: true,
    value: (): string[] => {
      if (isReadSlow) {
        busyWait(60);
      }
      return ['dbx'];
    },
  });
  for (const component of [first, unrelated, dbx]) {
    component.stop = () => {
      stopsCalled++;
      return Promise.resolve();
    };
  }
  await manager.registerComponent(dbx);
  await manager.registerComponent(unrelated);
  await manager.registerComponent(first);
  await manager.registerComponent(owner);
  await manager.startAllComponents();
  const ownerStopping = manager.stopComponent('owner');
  // Reads of `owner`'s dependencies made by the pass - ordering it and checking each
  // candidate against `owner`, another caller's stop - spend the whole budget.
  manager.on('lifecycle-manager:shutdown-initiated', () => {
    isReadSlow = true;
  });
  try {
    const result = await manager.stopAllComponents({ timeoutMS: 40 });
    expect(isReadSlow).toBe(true);
    expect(result.code).toBe('shutdown_timeout');
    expect(stopsCalled).toBe(0);
  } finally {
    isReadSlow = false;
    ownerStop.resolve();
    await ownerStopping;
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a halting failure whose status read runs past the deadline is not logged as a halt', async () => {
  const sink = new ArraySink();
  const logger = new Logger({ sinks: [sink], callProcessExit: false });
  const manager = new LifecycleManager({
    logger,
    shutdownWarningTimeoutMS: -1,
  });
  const database = new Plain(logger, 'database');
  const idle = new Plain(logger, 'idle', ['database']);
  const worker = new Plain(logger, 'worker');
  const head = new Plain(logger, 'head');
  const workerStart = deferred();
  // Stopped first: the worker comes up and its own stop crashes while this stop runs,
  // so the pass meets that failure before its next join.
  head.stop = async () => {
    workerStart.resolve();
    await new Promise((resolve) => setTimeout(resolve, 10));
  };
  let isReadSlow = false;
  let didSlowRead = false;
  worker.start = () => workerStart.promise;
  Object.defineProperty(worker, 'startupTimeoutMS', { value: 0 });
  idle.start = () => new Promise<void>((resolve) => setTimeout(resolve, 30));
  await manager.registerComponent(database);
  await manager.registerComponent(idle);
  await manager.registerComponent(worker);
  await manager.registerComponent(head);
  await manager.startComponent('database');
  await manager.startComponent('head');
  const workerStarting = manager.startComponent('worker');
  const idleStarting = manager.startComponent('idle');
  const isComponentRunning = manager.isComponentRunning.bind(manager);
  Object.assign(manager, {
    isComponentRunning: (name: string): boolean => {
      if (
        isReadSlow &&
        name === 'worker' &&
        /HaltingFailure/.test(new Error().stack ?? '')
      ) {
        isReadSlow = false;
        didSlowRead = true;
        busyWait(80);
      }
      return isComponentRunning(name);
    },
  });
  try {
    // Its own stop under the pass crashes and leaves it running: a halting failure.
    Object.defineProperty(worker, 'shutdownGracefulTimeoutMS', {
      get: (): never => {
        isReadSlow = true;
        throw new Error('getter exploded');
      },
      configurable: true,
    });
    const shutdown = manager.stopAllComponents({
      timeoutMS: 40,
      haltOnStall: true,
    });
    const result = await shutdown;
    await idleStarting;
    expect(didSlowRead).toBe(true);
    expect(result.code).toBe('shutdown_timeout');
    expect(
      sink.logs.filter((entry) =>
        entry.message.includes('Halting shutdown after component stop failure'),
      ),
    ).toEqual([]);
  } finally {
    isReadSlow = false;
    workerStart.resolve();
    await workerStarting;
    Object.defineProperty(worker, 'shutdownGracefulTimeoutMS', {
      value: 1000,
      configurable: true,
    });
    Reflect.deleteProperty(manager, 'isComponentRunning');
    await manager.stopAllComponents();
    await logger.close();
  }
});

function countRunningStartVisits(manager: LifecycleManager): () => number {
  const runningStarts = coreOf(manager).state.runningStarts;
  const values = runningStarts.values.bind(runningStarts);
  let visits = 0;
  Object.defineProperty(runningStarts, Symbol.iterator, {
    configurable: true,
    value: function* () {
      for (const settlement of values()) {
        visits++;
        yield settlement;
      }
    },
  });
  return () => visits;
}

test('stop boundaries do not rescan every pending start', async () => {
  const { logger, manager } = setup();
  const count = 60;
  const gates: ReturnType<typeof deferred<void>>[] = [];
  const starting: Promise<unknown>[] = [];
  for (let index = 0; index < count; index++) {
    const pending = new Plain(logger, `pending-${index}`);
    const gate = deferred();
    gates.push(gate);
    pending.start = () => gate.promise;
    Object.defineProperty(pending, 'startupTimeoutMS', { value: 0 });
    await manager.registerComponent(pending);
    await manager.registerComponent(new Plain(logger, `ready-${index}`));
    await manager.startComponent(`ready-${index}`);
    starting.push(manager.startComponent(`pending-${index}`));
  }
  const visits = countRunningStartVisits(manager);
  try {
    // The pending starts never settle: the pass stops every ready component, then
    // waits on them until its deadline.
    const result = await manager.stopAllComponents({ timeoutMS: 200 });
    // Every ready component was reached, so every boundary was measured.
    for (let index = 0; index < count; index++) {
      expect(result.stoppedComponents).toContain(`ready-${index}`);
    }
    // Linear in the starts: a scan per stop boundary would be about count * count * 4.
    expect(visits()).toBeLessThan(count * 20);
  } finally {
    for (const gate of gates) {
      gate.resolve();
    }
    await Promise.all(starting);
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a start that comes up under the pass does not scan every other start', async () => {
  const { logger, manager } = setup();
  const count = 60;
  const gates: ReturnType<typeof deferred<void>>[] = [];
  const starting: Promise<unknown>[] = [];
  for (let index = 0; index < count; index++) {
    const pending = new Plain(logger, `pending-${index}`);
    const gate = deferred();
    gates.push(gate);
    pending.start = () => gate.promise;
    Object.defineProperty(pending, 'startupTimeoutMS', { value: 0 });
    await manager.registerComponent(pending);
    starting.push(manager.startComponent(`pending-${index}`));
  }
  const visits = countRunningStartVisits(manager);
  try {
    const shutdown = manager.stopAllComponents({ timeoutMS: 5000 });
    for (const gate of gates) {
      gate.resolve();
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    expect((await shutdown).success).toBe(true);
    // Each start reads only its own name's: a scan of every start would be about
    // count * count.
    expect(visits()).toBeLessThan(count * 20);
  } finally {
    await Promise.all(starting);
    await logger.close();
  }
});
