import { expect, test } from 'bun:test';
import { testMS } from '../internal/time-test-utils';
import type { LifecycleManager } from './lifecycle-manager';
import { coreOf, deferred, Plain, setup } from './test-helpers';

// Stalls and failed stops a shutdown meets as it runs, whoever's stop they are: its own, a
// concurrent stop, a start's own stop once it came up under the pass, or a late start's
// cleanup. They keep up what they depend on, not unrelated components, and the pass's
// checks stay linear however many there are.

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

test('a forced start of a stall that fails during the pass holds up nothing unrelated when stalls are not retried', async () => {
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
      keepStuckDependencies: true,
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

test('a start whose own stop under the pass crashes and leaves it running holds up only what it depends on', async () => {
  const { logger, manager } = setup();
  // `database` is unrelated to `worker`, but needed by `idle`, whose start is still
  // running as the pass begins: so the pass reaches it after joining `worker`.
  const database = new Plain(logger, 'database');
  const idle = new Plain(logger, 'idle', ['database']);
  const db = new Plain(logger, 'db');
  const worker = new Plain(logger, 'worker', ['db']);
  const workerStart = deferred();
  let databaseStops = 0;
  worker.start = () => workerStart.promise;
  Object.defineProperty(worker, 'startupTimeoutMS', { value: 0 });
  idle.start = () => new Promise<void>((resolve) => setTimeout(resolve, 30));
  database.stop = () => {
    databaseStops++;
    return Promise.resolve();
  };
  await manager.registerComponent(db);
  await manager.startComponent('db');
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
      keepStuckDependencies: true,
    });
    setTimeout(() => workerStart.resolve(), 5);
    await shutdown;
    await idleStarting;
    expect(manager.isComponentRunning('worker')).toBe(true);
    expect(databaseStops).toBe(1);
    expect(manager.isComponentRunning('db')).toBe(true);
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
      keepStuckDependencies: false,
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
      keepStuckDependencies: true,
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
      keepStuckDependencies: true,
    });
    expect(result.success).toBe(true);
    // Linear in the components: a rescan per check would be about count * count * 2.
    expect(visits).toBeLessThan(count * 20);
  } finally {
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
      keepStuckDependencies: true,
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

test("a stall's forced start that timed out with start() still running is reported in progress beside a new stall", async () => {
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
      keepStuckDependencies: true,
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
    // Its own limit is off, so it cannot end the retry before the shutdown does.
    Object.defineProperty(worker, 'shutdownForceTimeoutMS', { value: 0 });
    const first = await manager.stopAllComponents({
      timeoutMS: testMS(70),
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
      keepStuckDependencies: true,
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
    busyWait(testMS(60));
    return Promise.resolve();
  };
  await manager.registerComponent(worker);
  await manager.startComponent('worker');
  try {
    const result = await manager.stopAllComponents({ timeoutMS: testMS(30) });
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
    busyWait(testMS(80));
    throw new Error('force failed');
  };
  await manager.registerComponent(cache);
  await manager.startComponent('cache');
  const cacheStopping = manager.stopComponent('cache');
  try {
    const passing = manager.stopAllComponents({
      timeoutMS: testMS(40),
      keepStuckDependencies: true,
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

test('a pass whose last step skips a stall past the deadline answers shutdown_timeout without keepStuckDependencies', async () => {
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
        busyWait(testMS(60));
        return undefined;
      },
    });
    const result = await manager.stopAllComponents({
      timeoutMS: testMS(30),
      retryStalled: true,
      keepStuckDependencies: false,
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
        busyWait(testMS(60));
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
  // it), then `head`, which stalls: the accounting then reads
  // `worker`'s dependencies to settle `db`.
  await manager.registerComponent(head);
  await manager.registerComponent(db);
  await manager.registerComponent(worker);
  await manager.startAllComponents();
  const workerStopping = manager.stopComponent('worker');
  try {
    const result = await manager.stopAllComponents({
      timeoutMS: testMS(40),
      keepStuckDependencies: true,
    });
    expect(isHeadStopped).toBe(true);
    expect(result.code).toBe('shutdown_timeout');
    // Timers and the clock can round apart by a millisecond or so.
    expect(result.durationMS).toBeGreaterThanOrEqual(testMS(35));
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
        busyWait(testMS(60));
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
    const result = await manager.stopAllComponents({ timeoutMS: testMS(40) });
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
    const result = await manager.stopAllComponents({ timeoutMS: testMS(200) });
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

test('a force retry that requested the shutdown is reported in progress, not as a settled stall', async () => {
  const { logger, manager } = setup();
  const db = new Plain(logger, 'db');
  const app = new Plain(logger, 'app', ['db']);
  stallsOnStop(app);
  await manager.registerComponent(db);
  await manager.registerComponent(app);
  await manager.startAllComponents();
  await manager.stopComponent('app');
  expect(manager.getStalledComponentNames()).toEqual(['app']);
  const requested = deferred<{ code?: string; reason?: string }>();
  const retry = deferred();
  // Runs in the retry of the first shutdown, which runs out of budget beside it.
  Object.assign(app, {
    onShutdownForce: async function (this: Plain): Promise<void> {
      await new Promise((resolve) => setTimeout(resolve, testMS(40)));
      requested.resolve(
        await this.lifecycle.stopAllComponents({ retryStalled: false }),
      );
      await retry.promise;
    },
  });
  try {
    expect(
      (await manager.stopAllComponents({ timeoutMS: testMS(20) })).code,
    ).toBe('shutdown_timeout');
    const result = await requested.promise;
    expect(result.code).toBe('cleanup_incomplete');
    expect(result.reason).toMatch(/still in progress for: .*app/);
    expect(manager.isComponentRunning('db')).toBe(true);
  } finally {
    retry.resolve();
    repair(app);
    await manager.stopAllComponents();
    await logger.close();
  }
});

// The forced start settles after the pass skipped the stall for it: swept, so its
// automatic stop is refused at every step of the loop.
for (const refusal of ['a stalled dependent', 'its options'] as const) {
  test(`a stall whose forced start comes up mid-pass keeps its dependency up while its automatic stop is refused for ${refusal}`, async () => {
    let refused = 0;
    for (let depth = 0; depth <= 35; depth++) {
      const { logger, manager } = setup();
      const db = new Plain(logger, 'db');
      const worker = new Plain(logger, 'worker', ['db']);
      const client = new Plain(logger, 'client', ['worker']);
      const start = deferred();
      Object.defineProperty(worker, 'startupTimeoutMS', { value: 3 });
      Object.defineProperty(worker, 'onShutdownForce', { value: undefined });
      if (refusal === 'its options') {
        Object.defineProperty(worker, 'shutdownGracefulTimeoutMS', {
          value: -1,
          configurable: true,
        });
      }
      const workerAtDBStop: (string | undefined)[] = [];
      db.stop = (): Promise<void> => {
        workerAtDBStop.push(manager.getComponentStatus('worker')?.state);
        return Promise.resolve();
      };
      for (const component of [db, worker, client]) {
        await manager.registerComponent(component);
      }
      try {
        await manager.startComponent('db');
        await manager.startComponent('worker');
        if (refusal === 'a stalled dependent') {
          stallsOnStop(client);
          await manager.startComponent('client');
          await manager.stopComponent('client');
        }
        await manager.stopComponent('worker', {
          forceImmediate: true,
          allowStopWithRunningDependents: true,
        });
        worker.start = () => start.promise;
        await manager.startComponent('worker', { forceStalled: true });
        const stopping = manager.stopAllComponents({
          keepStuckDependencies: refusal === 'its options',
        });
        for (let turn = 0; turn < depth; turn++) {
          await Promise.resolve();
        }
        start.resolve();
        await stopping;
        refused += workerAtDBStop.length === 0 ? 1 : 0;
        expect({ depth, workerAtDBStop }).not.toEqual({
          depth,
          workerAtDBStop: ['running'],
        });
      } finally {
        start.resolve();
        repair(client);
        Object.defineProperty(worker, 'shutdownGracefulTimeoutMS', {
          value: 1000,
          configurable: true,
        });
        await manager.stopAllComponents();
        await logger.close();
      }
    }
    if (refusal === 'its options') {
      expect(refused).toBeGreaterThan(0);
    }
  });
}

for (const shouldKeep of [true, false]) {
  test(`allowStopWithPendingStarts beside a forced start of a stall ${shouldKeep ? 'keeps up what the stall holds' : 'stops what neither holds'} (keepStuckDependencies: ${shouldKeep})`, async () => {
    const { logger, manager } = setup();
    const db = new Plain(logger, 'db');
    const app = new Plain(logger, 'app', ['db']);
    const start = deferred();
    stallsOnStop(app);
    Object.defineProperty(app, 'startupTimeoutMS', { value: 0 });
    await manager.registerComponent(db);
    await manager.registerComponent(app);
    await manager.startAllComponents();
    await manager.stopComponent('app');
    app.start = () => start.promise;
    const starting = manager.startComponent('app', { forceStalled: true });
    try {
      const result = await manager.stopAllComponents({
        allowStopWithPendingStarts: true,
        retryStalled: false,
        keepStuckDependencies: shouldKeep,
        timeoutMS: 0,
      });
      expect(result.code).toBe('cleanup_incomplete');
      expect(manager.isComponentRunning('db')).toBe(shouldKeep);
    } finally {
      repair(app);
      start.reject(new Error('gave up'));
      await starting;
      await manager.stopAllComponents();
      await logger.close();
    }
  });
}

for (const hasForceHandler of [true, false]) {
  test(`allowStopWithPendingStarts beside a forced start of a stall stops what the stall used, though the stall would be retried (force handler: ${hasForceHandler})`, async () => {
    const { logger, manager } = setup();
    const db = new Plain(logger, 'db');
    const app = new Plain(logger, 'app', ['db']);
    const start = deferred();
    stallsOnStop(app);
    if (!hasForceHandler) {
      Object.defineProperty(app, 'onShutdownForce', { value: undefined });
    }
    Object.defineProperty(app, 'startupTimeoutMS', { value: 0 });
    await manager.registerComponent(db);
    await manager.registerComponent(app);
    await manager.startAllComponents();
    await manager.stopComponent('app');
    app.start = () => start.promise;
    const starting = manager.startComponent('app', { forceStalled: true });
    try {
      const result = await manager.stopAllComponents({
        allowStopWithPendingStarts: true,
        keepStuckDependencies: false,
      });
      expect(result.code).toBe('cleanup_incomplete');
      expect(manager.isComponentRunning('db')).toBe(false);
    } finally {
      app.stop = () => Promise.resolve();
      start.reject(new Error('gave up'));
      await starting;
      await manager.unregisterComponent('app', { stopIfRunning: false });
      await manager.stopAllComponents();
      await logger.close();
    }
  });
}

for (const outcome of ['succeeds', 'fails'] as const) {
  test(`a late start is not stopped under a force retry that outlasts the shutdown, and is once the retry ${outcome}`, async () => {
    const { logger, manager } = setup();
    const db = new Plain(logger, 'db');
    const app = new Plain(logger, 'app', ['db']);
    const opening = deferred();
    const retry = deferred();
    db.start = () => opening.promise;
    Object.defineProperty(db, 'startupTimeoutMS', { value: 10 });
    stallsOnStop(app);
    await manager.registerComponent(db);
    await manager.registerComponent(app);
    try {
      await manager.startComponent('db');
      await manager.startComponent('app', {
        allowNonRunningDependencies: true,
      });
      opening.resolve();
      for (
        let waited = 0;
        !manager.isComponentRunning('db') && waited < 5000;
        waited += 5
      ) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      expect(manager.isComponentRunning('db')).toBe(true);
      await manager.stopComponent('app');
      Object.assign(app, { onShutdownForce: () => retry.promise });
      const result = await manager.stopAllComponents({
        // Long enough that a slow machine still reaches the retry within it.
        timeoutMS: 300,
        keepStuckDependencies: false,
      });
      expect(result.code).toBe('shutdown_timeout');
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(manager.getComponentStatus('app')?.state).toBe('force-stopping');
      expect(manager.isComponentRunning('db')).toBe(true);
      if (outcome === 'succeeds') {
        retry.resolve();
      } else {
        retry.reject(new Error('force failed'));
      }
      for (
        let waited = 0;
        manager.isComponentRunning('db') && waited < 1000;
        waited += 10
      ) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(manager.isComponentRunning('db')).toBe(false);
    } finally {
      retry.resolve();
      repair(app);
      await manager.stopAllComponents();
      await logger.close();
    }
  });
}
