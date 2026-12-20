import { expect, test } from 'bun:test';
import { sleep } from '../sleep';
import { Logger } from '../logger';
import { ArraySink } from '../logger/sinks/array';
import { LifecycleManager } from './lifecycle-manager';
import {
  claimReports,
  coreOf,
  deferred,
  Plain,
  seedRegistry,
  setup,
} from './test-helpers';

// A shutdown that would wait on a start in flight first goes back to what no pending
// start uses: a skipped dependency another caller's stop has released, or a stall to
// retry. It looks again whenever something changes, not only when a start settles, and
// goes back to each component once.

// `worker` uses `database` and another caller is stopping it behind `workerStop`;
// `other` uses `slow-database` and stays starting behind `otherStart`.
async function concurrentStopAndPendingStart(): Promise<{
  logger: ReturnType<typeof setup>['logger'];
  manager: ReturnType<typeof setup>['manager'];
  database: Plain;
  workerStop: ReturnType<typeof deferred<void>>;
  otherStart: ReturnType<typeof deferred<void>>;
  workerStopping: Promise<unknown>;
  otherStarting: Promise<unknown>;
}> {
  const { logger, manager } = setup();
  const database = new Plain(logger, 'database');
  const worker = new Plain(logger, 'worker', ['database']);
  const slowDatabase = new Plain(logger, 'slow-database');
  const other = new Plain(logger, 'other', ['slow-database']);
  const workerStop = deferred();
  worker.stop = () => workerStop.promise;
  const otherStart = deferred();
  other.start = () => otherStart.promise;
  for (const component of [database, worker, slowDatabase, other]) {
    await manager.registerComponent(component);
  }
  await manager.startComponent('database');
  await manager.startComponent('worker');
  await manager.startComponent('slow-database');
  const otherStarting = manager.startComponent('other');
  const workerStopping = manager.stopComponent('worker');
  await sleep(5);
  return {
    logger,
    manager,
    database,
    workerStop,
    otherStart,
    workerStopping,
    otherStarting,
  };
}

test('a shutdown stops a dependency another caller released while it waits on an unrelated start', async () => {
  const setupResult = await concurrentStopAndPendingStart();
  const { logger, manager, workerStop, otherStart } = setupResult;
  try {
    const stopping = manager.stopAllComponents({ timeoutMS: 300 });
    await sleep(30);
    workerStop.resolve();
    await sleep(100);
    // Before the deadline, with `other` still starting.
    const databaseState = manager.getComponentStatus('database')?.state;
    await stopping;
    expect(databaseState).toBe('stopped');
    expect(manager.getComponentStatus('slow-database')?.state).toBe('running');
  } finally {
    workerStop.resolve();
    otherStart.resolve();
    await setupResult.workerStopping;
    await setupResult.otherStarting;
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a refused stop of a component gone back to while waiting halts the shutdown', async () => {
  const setupResult = await concurrentStopAndPendingStart();
  const { logger, manager, database, workerStop, otherStart } = setupResult;
  Object.defineProperty(database, 'shutdownGracefulTimeoutMS', {
    configurable: true,
    value: Number.NaN,
  });
  const { release } = claimReports();
  try {
    const stopping = manager.stopAllComponents({
      timeoutMS: 300,
      haltOnStall: true,
    });
    await sleep(30);
    workerStop.resolve();
    const result = await stopping;
    // Halted at the refusal, well before the deadline. With `other` still starting the
    // pass reports cleanup in progress, the refusal's error kept.
    expect(result.durationMS).toBeLessThan(250);
    expect(result.code).toBe('cleanup_incomplete');
    expect(result.error).toBeDefined();
    expect(result.reason).toContain('Failed to stop: database');
    expect(manager.getComponentStatus('slow-database')?.state).toBe('running');
  } finally {
    release();
    workerStop.resolve();
    otherStart.resolve();
    await setupResult.workerStopping;
    await setupResult.otherStarting;
    Object.defineProperty(database, 'shutdownGracefulTimeoutMS', {
      configurable: true,
      value: 1000,
    });
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a shutdown tries a component gone back to while waiting once', async () => {
  const setupResult = await concurrentStopAndPendingStart();
  const { logger, manager, database, workerStop, otherStart } = setupResult;
  database.stop = () => Promise.reject(new Error('stop failed'));
  database.onShutdownForce = (): void => {
    database.forceCalls++;
    if (database.forceCalls === 1) {
      throw new Error('force failed');
    }
  };
  const { release } = claimReports();
  try {
    const stopping = manager.stopAllComponents({
      timeoutMS: 2000,
      haltOnStall: false,
    });
    await sleep(30);
    workerStop.resolve();
    await sleep(100);
    // `slow-database` is stopped once `other` settles, and the pass goes back to
    // what it skipped: not to `database`, which it has tried.
    otherStart.resolve();
    await stopping;
    expect(database.forceCalls).toBe(1);
    expect(manager.getComponentStatus('database')?.state).toBe('stalled');
  } finally {
    release();
    workerStop.resolve();
    otherStart.resolve();
    await setupResult.workerStopping;
    await setupResult.otherStarting;
    await manager.stopAllComponents({ retryStalled: true });
    await logger.close();
  }
});

test('a shutdown checks availability a bounded number of times as independent starts settle one by one', async () => {
  const { logger, manager } = setup();
  const count = 100;
  const gates: ReturnType<typeof deferred<void>>[] = [];
  for (let index = 0; index < count; index++) {
    const component = new Plain(logger, `service-${index}`);
    const gate = deferred();
    gate.promise.catch(() => {});
    component.start = () => gate.promise;
    gates.push(gate);
    await manager.registerComponent(component);
  }
  const starts = gates.map((_, index) =>
    manager.startComponent(`service-${index}`),
  );
  await sleep(5);
  const internals = manager as unknown as {
    isComponentRunning: (name: string) => boolean;
  };
  const original = internals.isComponentRunning;
  let calls = 0;
  internals.isComponentRunning = (name: string): boolean => {
    calls++;
    return original.call(manager, name);
  };
  try {
    const stopping = manager.stopAllComponents({ timeoutMS: 5000 });
    for (const gate of gates) {
      await sleep(0);
      gate.reject(new Error('start failed'));
    }
    const result = await stopping;
    expect(result.success).toBe(true);
    expect(calls).toBeLessThan(count * 10);
  } finally {
    internals.isComponentRunning = original;
    await Promise.all(starts);
    await logger.close();
  }
});

// The failure check throws while the pass is stopping `database-1`, with only the
// join of `worker-2` waiting, whose start has just failed: the check runs a few
// microtasks later, swept, so the join's work settles before and after its wait
// resumes. The pass answers with the error the check threw.
for (let depth = 0; depth <= 12; depth++) {
  test(`a failure check error is answered when the work its waiter awaited settles first (${depth} microtasks)`, async () => {
    const { logger, manager } = setup();
    const gates: ReturnType<typeof deferred<void>>[] = [];
    const components: Plain[] = [];
    for (let index = 1; index <= 2; index++) {
      const worker = new Plain(logger, `worker-${index}`, [
        `database-${index}`,
      ]);
      const gate = deferred();
      gate.promise.catch(() => {});
      worker.start = () => gate.promise;
      gates.push(gate);
      components.push(new Plain(logger, `database-${index}`), worker);
    }
    const internals = manager as unknown as {
      isComponentRunning: (name: string) => boolean;
    };
    const original = internals.isComponentRunning;
    const core = coreOf(manager);
    let throws = 1;
    components[0].stop = async (): Promise<void> => {
      const pass = core.state.activeShutdownPass;
      internals.isComponentRunning = (name: string): boolean => {
        if (pass?.unsettledFailedStops.has('marker') && throws-- > 0) {
          pass.unsettledFailedStops.delete('marker');
          throw new Error('override exploded');
        }
        return original.call(manager, name);
      };
      gates[1].reject(new Error('worker-2 failed'));
      let left = depth;
      const step = (): void => {
        if (left-- <= 0) {
          pass?.unsettledFailedStops.add('marker');
          pass?.notifyFailure();
        } else {
          queueMicrotask(step);
        }
      };
      step();
      await sleep(20);
    };
    for (const component of components) {
      await manager.registerComponent(component);
    }
    await manager.startComponent('database-1');
    await manager.startComponent('database-2');
    const starts = [1, 2].map((index) =>
      manager.startComponent(`worker-${index}`),
    );
    await sleep(5);
    const { release } = claimReports();
    try {
      const stopping = manager.stopAllComponents({
        timeoutMS: 500,
        haltOnStall: true,
      });
      await sleep(10);
      gates[0].resolve();
      const result = await stopping;
      // The check threw, and the pass answers with that error.
      expect(throws).toBe(0);
      expect(result.code).toBe('operation_crashed');
      expect(result.error?.message).toBe('override exploded');
    } finally {
      internals.isComponentRunning = original;
      release();
      for (const gate of gates) {
        gate.resolve();
      }
      await Promise.all(starts);
      await manager.stopAllComponents();
      await logger.close();
    }
  });
}

test('a shutdown stops a dependency released through an already stopped link while an unrelated start is pending', async () => {
  const { logger, manager } = setup();
  const database = new Plain(logger, 'database');
  const middle = new Plain(logger, 'middle', ['database']);
  const worker = new Plain(logger, 'worker', ['middle']);
  const other = new Plain(logger, 'other');
  const workerStop = deferred();
  // `worker` asks for the shutdown itself, so the pass does not wait for its stop:
  // `database` is released only when that stop ends, through the already stopped
  // `middle` between them.
  worker.stop = function (this: Plain): Promise<void> {
    void this.lifecycle.stopAllComponents({
      timeoutMS: 400,
      haltOnStall: false,
    });
    return workerStop.promise;
  };
  const otherStart = deferred();
  other.start = () => otherStart.promise;
  for (const component of [database, middle, worker, other]) {
    await manager.registerComponent(component);
  }
  await manager.startComponent('database');
  await manager.startComponent('middle');
  await manager.startComponent('worker');
  await manager.stopComponent('middle', {
    allowStopWithRunningDependents: true,
  });
  const otherStarting = manager.startComponent('other');
  const workerStopping = manager.stopComponent('worker');
  await sleep(5);
  try {
    await sleep(30);
    workerStop.resolve();
    await sleep(100);
    // Before the deadline, with `other` still starting.
    const databaseState = manager.getComponentStatus('database')?.state;
    expect(databaseState).toBe('stopped');
    expect(manager.getComponentStatus('other')?.state).not.toBe('stopped');
  } finally {
    workerStop.resolve();
    otherStart.resolve();
    await workerStopping;
    await otherStarting;
    await manager.stopAllComponents();
    await logger.close();
  }
});

// A component with its own options, for the timed-out starts below.
class Timed extends Plain {
  constructor(
    logger: ReturnType<typeof setup>['logger'],
    name: string,
    dependencies: string[],
    doesOwnLateStartCleanup: boolean,
  ) {
    super(logger, name, dependencies);
    Object.defineProperty(this, 'startupTimeoutMS', { value: 20 });
    Object.defineProperty(this, 'ownsLateStartCleanup', {
      value: doesOwnLateStartCleanup,
    });
  }
}

for (const variant of [
  { ownsLateStartCleanup: false, isFulfilled: false },
  { ownsLateStartCleanup: true, isFulfilled: false },
  { ownsLateStartCleanup: true, isFulfilled: true },
] as const) {
  test(`a shutdown stops a dependency a timed-out start releases as its start settles late, while an unrelated start is pending (${variant.ownsLateStartCleanup ? 'owns its cleanup, ' : ''}${variant.isFulfilled ? 'fulfills' : 'rejects'})`, async () => {
    const { logger, manager } = setup();
    const database = new Plain(logger, 'database');
    const worker = new Timed(
      logger,
      'worker',
      ['database'],
      variant.ownsLateStartCleanup,
    );
    const slowDatabase = new Plain(logger, 'slow-database');
    const other = new Plain(logger, 'other', ['slow-database']);
    const workerStart = deferred();
    workerStart.promise.catch(() => {});
    worker.start = () => workerStart.promise;
    const otherStart = deferred();
    other.start = () => otherStart.promise;
    for (const component of [database, worker, slowDatabase, other]) {
      await manager.registerComponent(component);
    }
    await manager.startComponent('database');
    await manager.startComponent('slow-database');
    const workerStarting = manager.startComponent('worker');
    const otherStarting = manager.startComponent('other');
    // `worker` times out, its `start()` still pending.
    await sleep(40);
    const { release } = claimReports();
    try {
      const stopping = manager.stopAllComponents({ timeoutMS: 400 });
      await sleep(30);
      if (variant.isFulfilled) {
        workerStart.resolve();
      } else {
        workerStart.reject(new Error('late start failed'));
      }
      await sleep(120);
      // Before the deadline, with `other` still starting.
      const databaseState = manager.getComponentStatus('database')?.state;
      await stopping;
      expect(databaseState).toBe('stopped');
      expect(manager.getComponentStatus('slow-database')?.state).toBe(
        'running',
      );
    } finally {
      release();
      workerStart.resolve();
      otherStart.resolve();
      await workerStarting;
      await otherStarting;
      await manager.stopAllComponents();
      await logger.close();
    }
  });
}

test('a shutdown stops an independent dependency while a late start cleanup holds another', async () => {
  const { logger, manager } = setup();
  // Registered first, so it comes after `database` in shutdown order.
  const otherDatabase = new Plain(logger, 'other-database');
  const database = new Plain(logger, 'database');
  // Times out, then comes up during the shutdown: the manager's cleanup stops it, and
  // that stop is held, which holds `database` up.
  const late = new Timed(logger, 'late', ['database'], false);
  const lateStart = deferred();
  late.start = () => lateStart.promise;
  const lateStop = deferred();
  late.stop = () => lateStop.promise;
  // Pending as the shutdown begins; each fails during it.
  const worker = new Plain(logger, 'worker', ['database']);
  const workerStart = deferred();
  workerStart.promise.catch(() => {});
  worker.start = () => workerStart.promise;
  const otherWorker = new Plain(logger, 'other-worker', ['other-database']);
  const otherWorkerStart = deferred();
  otherWorkerStart.promise.catch(() => {});
  otherWorker.start = () => otherWorkerStart.promise;
  for (const component of [
    otherDatabase,
    database,
    late,
    worker,
    otherWorker,
  ]) {
    await manager.registerComponent(component);
  }
  await manager.startComponent('other-database');
  await manager.startComponent('database');
  const lateStarting = manager.startComponent('late');
  await sleep(40);
  const workerStarting = manager.startComponent('worker');
  const otherWorkerStarting = manager.startComponent('other-worker');
  await sleep(5);
  const { release } = claimReports();
  try {
    const stopping = manager.stopAllComponents({
      timeoutMS: 400,
      haltOnStall: false,
    });
    await sleep(20);
    lateStart.resolve();
    await sleep(20);
    workerStart.reject(new Error('start failed'));
    await sleep(20);
    otherWorkerStart.reject(new Error('start failed'));
    await sleep(100);
    // Before the deadline, with the cleanup of `late` still holding `database`.
    const otherDatabaseState =
      manager.getComponentStatus('other-database')?.state;
    const databaseState = manager.getComponentStatus('database')?.state;
    lateStop.resolve();
    await stopping;
    expect(databaseState).toBe('running');
    expect(otherDatabaseState).toBe('stopped');
  } finally {
    release();
    lateStart.resolve();
    lateStop.resolve();
    await lateStarting;
    await workerStarting;
    await otherWorkerStarting;
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a failure check error saved while the pass awaits a stop answers before the deadline', async () => {
  const sink = new ArraySink();
  const logger = new Logger({ sinks: [sink], callProcessExit: false });
  const manager = new LifecycleManager({
    logger,
    shutdownWarningTimeoutMS: -1,
  });
  const gates: ReturnType<typeof deferred<void>>[] = [];
  const components: Plain[] = [];
  for (let index = 1; index <= 2; index++) {
    const worker = new Plain(logger, `worker-${index}`, [`database-${index}`]);
    const gate = deferred();
    gate.promise.catch(() => {});
    worker.start = () => gate.promise;
    gates.push(gate);
    components.push(new Plain(logger, `database-${index}`), worker);
  }
  const internals = manager as unknown as {
    isComponentRunning: (name: string) => boolean;
  };
  const original = internals.isComponentRunning;
  const core = coreOf(manager);
  const databaseStop = deferred();
  // Throws once, while the pass awaits this stop with `worker-2`'s join waiting; the
  // stop then outlasts the deadline.
  components[0].stop = (): Promise<void> => {
    const pass = core.state.activeShutdownPass;
    let throws = 1;
    internals.isComponentRunning = (name: string): boolean => {
      if (pass?.unsettledFailedStops.has('marker') && throws-- > 0) {
        pass.unsettledFailedStops.delete('marker');
        throw new Error('override exploded');
      }
      return original.call(manager, name);
    };
    pass?.unsettledFailedStops.add('marker');
    pass?.notifyFailure();
    return databaseStop.promise;
  };
  for (const component of components) {
    await manager.registerComponent(component);
  }
  await manager.startComponent('database-1');
  await manager.startComponent('database-2');
  const starts = [1, 2].map((index) =>
    manager.startComponent(`worker-${index}`),
  );
  await sleep(5);
  const { release } = claimReports();
  try {
    const stopping = manager.stopAllComponents({
      timeoutMS: 200,
      haltOnStall: true,
    });
    await sleep(10);
    gates[0].reject(new Error('worker-1 failed'));
    const result = await stopping;
    expect(result.code).toBe('operation_crashed');
    expect(result.error?.message).toBe('override exploded');
    expect(result.durationMS).toBeLessThan(150);
    // The stop outlasts the deadline the pass no longer has: no timeout fires, and the
    // error it answered is not reported again.
    await sleep(250);
    databaseStop.resolve();
    await sleep(20);
    const messages = sink.logs.map((entry) => entry.message);
    expect(
      messages.filter((message) =>
        message.includes('Shutdown timeout exceeded'),
      ),
    ).toEqual([]);
    expect(
      messages.filter((message) =>
        message.includes('failed after the global timeout'),
      ),
    ).toEqual([]);
  } finally {
    internals.isComponentRunning = original;
    release();
    databaseStop.resolve();
    for (const gate of gates) {
      gate.resolve();
    }
    await Promise.all(starts);
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a failure check error saved during a late warning answers once that warning is over', async () => {
  const { logger, manager } = setup({ shutdownWarningTimeoutMS: 1000 });
  const db = new Plain(logger, 'db');
  const app = new Plain(logger, 'app', ['db']);
  const otherDatabase = new Plain(logger, 'other-database');
  const worker = new Plain(logger, 'worker', ['other-database']);
  const workerStart = deferred();
  worker.start = () => workerStart.promise;
  const events: string[] = [];
  manager.on('component:shutdown-warning-completed', () => {
    events.push('warning-completed');
  });
  manager.on('lifecycle-manager:shutdown-completed', () => {
    events.push('shutdown-completed');
  });
  const internals = manager as unknown as {
    isComponentRunning: (name: string) => boolean;
  };
  const original = internals.isComponentRunning;
  const core = coreOf(manager);
  let request: Promise<unknown> | undefined;
  // Requests the shutdown and fails soon after, which releases `db`: warned in a phase
  // of its own just before its stop.
  app.start = async function (this: Plain): Promise<void> {
    request = this.lifecycle.stopAllComponents({ timeoutMS: 2000 });
    await sleep(20);
    throw new Error('bad config');
  };
  // The failure check throws while this warning is pending, with `worker`'s join
  // waiting.
  db.onShutdownWarning = async (): Promise<void> => {
    const pass = core.state.activeShutdownPass;
    let throws = 1;
    internals.isComponentRunning = (name: string): boolean => {
      if (pass?.unsettledFailedStops.has('marker') && throws-- > 0) {
        pass.unsettledFailedStops.delete('marker');
        throw new Error('override exploded');
      }
      return original.call(manager, name);
    };
    pass?.unsettledFailedStops.add('marker');
    pass?.notifyFailure();
    await sleep(60);
  };
  for (const component of [db, app, otherDatabase, worker]) {
    await manager.registerComponent(component);
  }
  await manager.startComponent('db');
  await manager.startComponent('other-database');
  const workerStarting = manager.startComponent('worker');
  const { release } = claimReports();
  try {
    await manager.startComponent('app');
    const result = (await request) as { code?: string };
    expect(result.code).toBe('operation_crashed');
    expect(events.indexOf('warning-completed')).toBeGreaterThan(-1);
    expect(events.indexOf('warning-completed')).toBeLessThan(
      events.indexOf('shutdown-completed'),
    );
  } finally {
    internals.isComponentRunning = original;
    release();
    workerStart.resolve();
    await workerStarting;
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a shutdown stops a dependency whose other-caller stop ended while another such stop is still running', async () => {
  const { logger, manager } = setup();
  const stops: ReturnType<typeof deferred<void>>[] = [];
  for (let index = 1; index <= 2; index++) {
    const database = new Plain(logger, `database-${index}`);
    const worker = new Plain(logger, `worker-${index}`, [`database-${index}`]);
    const stop = deferred();
    worker.stop = () => stop.promise;
    stops.push(stop);
    await manager.registerComponent(database);
    await manager.registerComponent(worker);
  }
  await manager.startAllComponents();
  const workerStops = [1, 2].map((index) =>
    manager.stopComponent(`worker-${index}`),
  );
  await sleep(5);
  try {
    const stopping = manager.stopAllComponents({ timeoutMS: 400 });
    await sleep(30);
    stops[1].resolve();
    await sleep(100);
    // Before the deadline, with `worker-1` still stopping.
    const databaseState = manager.getComponentStatus('database-2')?.state;
    await stopping;
    expect(databaseState).toBe('stopped');
    expect(manager.getComponentStatus('database-1')?.state).toBe('running');
  } finally {
    for (const stop of stops) {
      stop.resolve();
    }
    await Promise.all(workerStops);
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a shutdown stops a dependency a late start cleanup released while another cleanup is still running', async () => {
  const { logger, manager } = setup();
  const starts: ReturnType<typeof deferred<void>>[] = [];
  const hungStop = deferred();
  const secondStop = deferred();
  for (const index of [1, 2]) {
    const database = new Plain(logger, `database-${index}`);
    const late = new Timed(
      logger,
      `late-${index}`,
      [`database-${index}`],
      false,
    );
    const start = deferred();
    late.start = () => start.promise;
    starts.push(start);
    if (index === 1) {
      late.stop = () => hungStop.promise;
    } else {
      late.stop = () => secondStop.promise;
    }
    await manager.registerComponent(database);
    await manager.registerComponent(late);
  }
  // An ordinary start, pending as the shutdown begins, that fails early in it.
  const ordinary = new Plain(logger, 'ordinary');
  const ordinaryStart = deferred();
  ordinaryStart.promise.catch(() => {});
  ordinary.start = () => ordinaryStart.promise;
  await manager.registerComponent(ordinary);
  await manager.startComponent('database-1');
  await manager.startComponent('database-2');
  const lateStarts = [1, 2].map((index) =>
    manager.startComponent(`late-${index}`),
  );
  // Both time out, their `start()` still pending.
  await sleep(40);
  const ordinaryStarting = manager.startComponent('ordinary');
  await sleep(5);
  const { release } = claimReports();
  try {
    const stopping = manager.stopAllComponents({ timeoutMS: 400 });
    await sleep(10);
    // Both come up: the manager's cleanup stops each, the first one's stop hung.
    starts[0].resolve();
    starts[1].resolve();
    await sleep(10);
    // The ordinary start fails with both cleanups running; the second ends after.
    ordinaryStart.reject(new Error('start failed'));
    await sleep(20);
    secondStop.resolve();
    await sleep(100);
    // Before the deadline, with the first cleanup still running.
    const databaseState = manager.getComponentStatus('database-2')?.state;
    await stopping;
    expect(databaseState).toBe('stopped');
    expect(manager.getComponentStatus('database-1')?.state).toBe('running');
  } finally {
    release();
    hungStop.resolve();
    secondStop.resolve();
    for (const start of starts) {
      start.resolve();
    }
    await Promise.all(lateStarts);
    await ordinaryStarting;
    await sleep(20);
    await manager.stopAllComponents();
    await logger.close();
  }
});

// The late start comes up, and its cleanup begins, a few microtasks after the start
// that held `database` fails: swept, so the cleanup begins before and after the loop
// picks `database`.
for (let depth = 0; depth <= 60; depth += 2) {
  test(`a shutdown stops an independent dependency when a late start cleanup begins as another is picked (${depth} microtasks)`, async () => {
    const { logger, manager } = setup();
    const otherDatabase = new Plain(logger, 'other-database');
    const database = new Plain(logger, 'database');
    const late = new Timed(logger, 'late', ['database'], false);
    const lateStart = deferred();
    late.start = () => lateStart.promise;
    const lateStop = deferred();
    late.stop = () => lateStop.promise;
    const worker = new Plain(logger, 'worker', ['database']);
    const workerStart = deferred();
    workerStart.promise.catch(() => {});
    worker.start = () => workerStart.promise;
    const otherWorker = new Plain(logger, 'other-worker', ['other-database']);
    const otherWorkerStart = deferred();
    otherWorkerStart.promise.catch(() => {});
    otherWorker.start = () => otherWorkerStart.promise;
    for (const component of [
      otherDatabase,
      database,
      late,
      worker,
      otherWorker,
    ]) {
      await manager.registerComponent(component);
    }
    await manager.startComponent('other-database');
    await manager.startComponent('database');
    const lateStarting = manager.startComponent('late');
    await sleep(40);
    const workerStarting = manager.startComponent('worker');
    const otherWorkerStarting = manager.startComponent('other-worker');
    await sleep(5);
    const { release } = claimReports();
    try {
      const stopping = manager.stopAllComponents({
        timeoutMS: 300,
        haltOnStall: false,
      });
      await sleep(20);
      otherWorkerStart.reject(new Error('start failed'));
      workerStart.reject(new Error('start failed'));
      let left = depth;
      const step = (): void => {
        if (left-- <= 0) {
          lateStart.resolve();
        } else {
          queueMicrotask(step);
        }
      };
      step();
      await sleep(120);
      // Before the deadline, with the cleanup of `late` holding `database`.
      const otherDatabaseState =
        manager.getComponentStatus('other-database')?.state;
      lateStop.resolve();
      await stopping;
      expect(otherDatabaseState).toBe('stopped');
    } finally {
      release();
      lateStart.resolve();
      lateStop.resolve();
      await lateStarting;
      await workerStarting;
      await otherWorkerStarting;
      await manager.stopAllComponents();
      await logger.close();
    }
  });
}

test('a shutdown looks up a stopped chain a bounded number of times while an unrelated start is pending', async () => {
  const { logger, manager } = setup();
  const length = 400;
  const chain = Array.from(
    { length },
    (_, index) =>
      new Plain(
        logger,
        `link-${index}`,
        index === 0 ? [] : [`link-${index - 1}`],
      ),
  );
  const independent = new Plain(logger, 'independent');
  const independentStart = deferred();
  independent.start = () => independentStart.promise;
  const states = new Map<string, string>(
    chain.map((link) => [link.getName(), 'running']),
  );
  states.set('independent', 'registered');
  seedRegistry(manager, [...chain, independent], {
    states,
    running: new Set(chain.map((link) => link.getName())),
  });
  const starting = manager.startComponent('independent');
  await sleep(5);
  const running = coreOf(manager).state.runningComponents;
  const has = running.has.bind(running);
  let lookups = 0;
  running.has = (name: string): boolean => {
    lookups++;
    return has(name);
  };
  try {
    const stopping = manager.stopAllComponents({ timeoutMS: 5000 });
    await sleep(50);
    independentStart.resolve();
    const result = await stopping;
    expect(result.success).toBe(true);
    expect(lookups).toBeLessThan(length * 20);
  } finally {
    running.has = has;
    independentStart.resolve();
    await starting;
    await logger.close();
  }
});

test('a shutdown stops an independent dependency while a late start cleanup holds one it gained mid-pass', async () => {
  const { logger, manager } = setup();
  const otherDatabase = new Plain(logger, 'other-database');
  const database = new Plain(logger, 'database');
  // Gains `database` as its cleanup begins, after the pass has read its list.
  const lateDependencies: string[] = [];
  const late = new Timed(logger, 'late', [], false);
  late.getDependencies = () => lateDependencies;
  const lateStart = deferred();
  late.start = () => lateStart.promise;
  const lateStop = deferred();
  late.stop = (): Promise<void> => {
    lateDependencies.push('database');
    return lateStop.promise;
  };
  const worker = new Plain(logger, 'worker', ['database']);
  const workerStart = deferred();
  workerStart.promise.catch(() => {});
  worker.start = () => workerStart.promise;
  const otherWorker = new Plain(logger, 'other-worker', ['other-database']);
  const otherWorkerStart = deferred();
  otherWorkerStart.promise.catch(() => {});
  otherWorker.start = () => otherWorkerStart.promise;
  for (const component of [
    otherDatabase,
    database,
    late,
    worker,
    otherWorker,
  ]) {
    await manager.registerComponent(component);
  }
  await manager.startComponent('other-database');
  await manager.startComponent('database');
  const lateStarting = manager.startComponent('late');
  await sleep(40);
  const workerStarting = manager.startComponent('worker');
  const otherWorkerStarting = manager.startComponent('other-worker');
  await sleep(5);
  const { release } = claimReports();
  try {
    const stopping = manager.stopAllComponents({
      timeoutMS: 400,
      haltOnStall: false,
    });
    await sleep(20);
    lateStart.resolve();
    await sleep(20);
    workerStart.reject(new Error('start failed'));
    await sleep(20);
    otherWorkerStart.reject(new Error('start failed'));
    await sleep(100);
    const otherDatabaseState =
      manager.getComponentStatus('other-database')?.state;
    const databaseState = manager.getComponentStatus('database')?.state;
    lateStop.resolve();
    await stopping;
    expect(databaseState).toBe('running');
    expect(otherDatabaseState).toBe('stopped');
  } finally {
    release();
    lateStart.resolve();
    lateStop.resolve();
    await lateStarting;
    await workerStarting;
    await otherWorkerStarting;
    await manager.stopAllComponents();
    await logger.close();
  }
});

// How many depths of each sweep below reached the case it checks: checked by the test
// after each sweep, so a change that makes every depth skip it fails.
const sweepHits = { lateCleanups: 0, lateFailures: 0 };

// Both late starts come up a few microtasks into the shutdown, so their cleanups begin
// around the pass's last look for work in flight and as its answer is on its way out:
// swept across that window. Later, the pass has answered before they come up, as it does
// not wait for starts it gave up on.
for (let depth = 0; depth <= 24; depth++) {
  test(`a shutdown waits for late start cleanups that begin as it decides it is done (${depth} microtasks)`, async () => {
    const { logger, manager } = setup();
    const startGate = deferred();
    const stopGate = deferred();
    let stopsEntered = 0;
    for (const name of ['first', 'second']) {
      const component = new Plain(logger, name);
      Object.defineProperty(component, 'startupTimeoutMS', { value: 4 });
      component.start = () => startGate.promise;
      component.stop = () => {
        stopsEntered++;
        return stopGate.promise;
      };
      await manager.registerComponent(component);
    }
    let stopsEnteredAtCompletion = -1;
    manager.once('lifecycle-manager:shutdown-completed', () => {
      stopsEnteredAtCompletion = stopsEntered;
    });
    const starts = ['first', 'second'].map((name) =>
      manager.startComponent(name),
    );
    await sleep(20);
    const { release } = claimReports();
    try {
      const stopping = manager.stopAllComponents({ timeoutMS: 250 });
      let left = depth;
      const step = (): void => {
        if (left-- <= 0) {
          startGate.resolve();
        } else {
          queueMicrotask(step);
        }
      };
      step();
      setTimeout(() => stopGate.resolve(), 15);
      const result = await stopping;
      // Both cleanups began while the pass was still running: it waited for them.
      if (stopsEnteredAtCompletion === 2) {
        sweepHits.lateCleanups++;
        expect(result.success).toBe(true);
      }
      expect(manager.getComponentStatus('first')?.state).not.toBe('running');
      expect(manager.getComponentStatus('second')?.state).not.toBe('running');
    } finally {
      release();
      startGate.resolve();
      stopGate.resolve();
      await Promise.all(starts);
      await manager.stopAllComponents();
      await logger.close();
    }
  });
}

test('the late cleanup sweep reached cleanups that began before the pass answered', () => {
  expect(sweepHits.lateCleanups).toBeGreaterThan(0);
});

test('a shutdown stops a dependency a late start cleanup gained and then released while an unrelated start is pending', async () => {
  const { logger, manager } = setup();
  const db = new Plain(logger, 'db');
  const worker = new Plain(logger, 'worker', ['db']);
  const slowDatabase = new Plain(logger, 'slow-db');
  const other = new Plain(logger, 'other', ['slow-db']);
  const otherStart = deferred();
  other.start = () => otherStart.promise;
  const workerStop = deferred();
  worker.stop = () => workerStop.promise;
  // Times out, then comes up during the shutdown: its cleanup gains `db` as it begins.
  const lateDependencies: string[] = [];
  const late = new Timed(logger, 'late', [], false);
  late.getDependencies = () => lateDependencies;
  const lateStart = deferred();
  late.start = () => lateStart.promise;
  const cleanupGate = deferred();
  late.stop = (): Promise<void> => {
    lateDependencies.push('db');
    return cleanupGate.promise;
  };
  for (const component of [db, worker, slowDatabase, other, late]) {
    await manager.registerComponent(component);
  }
  await manager.startComponent('db');
  await manager.startComponent('worker');
  await manager.startComponent('slow-db');
  const otherStarting = manager.startComponent('other');
  const lateStarting = manager.startComponent('late');
  await sleep(40);
  const workerStopping = manager.stopComponent('worker');
  await sleep(5);
  const { release } = claimReports();
  try {
    const stopping = manager.stopAllComponents({ timeoutMS: 300 });
    await sleep(10);
    lateStart.resolve();
    await sleep(10);
    workerStop.resolve();
    await sleep(30);
    // Held by the cleanup meanwhile.
    const dbStateDuringCleanup = manager.getComponentStatus('db')?.state;
    cleanupGate.resolve();
    await sleep(60);
    // Before the deadline, with `other` still starting.
    const dbState = manager.getComponentStatus('db')?.state;
    await stopping;
    expect(dbStateDuringCleanup).toBe('running');
    expect(dbState).toBe('stopped');
  } finally {
    release();
    otherStart.resolve();
    lateStart.resolve();
    cleanupGate.resolve();
    workerStop.resolve();
    await otherStarting;
    await lateStarting;
    await workerStopping;
    await manager.stopAllComponents();
    await logger.close();
  }
});

for (const change of ['gains', 'drops'] as const) {
  test(`a shutdown stops what it can while a late start cleanup ${change} a dependency after an await`, async () => {
    const { logger, manager } = setup();
    const otherDatabase = new Plain(logger, 'other-database');
    const database = new Plain(logger, 'database');
    const lateDependencies: string[] = change === 'gains' ? [] : ['database'];
    const late = new Timed(logger, 'late', [], false);
    late.getDependencies = () => lateDependencies;
    const lateStart = deferred();
    late.start = () => lateStart.promise;
    const changeGate = deferred();
    const lateStop = deferred();
    // Changes its list once the pass has looked at the cleanup, with no change of state
    // reported for it.
    late.stop = async (): Promise<void> => {
      await changeGate.promise;
      if (change === 'gains') {
        lateDependencies.push('database');
      } else {
        lateDependencies.length = 0;
      }
      await lateStop.promise;
    };
    const worker = new Plain(logger, 'worker', ['database']);
    const workerStart = deferred();
    workerStart.promise.catch(() => {});
    worker.start = () => workerStart.promise;
    const otherWorker = new Plain(logger, 'other-worker', ['other-database']);
    const otherWorkerStart = deferred();
    otherWorkerStart.promise.catch(() => {});
    otherWorker.start = () => otherWorkerStart.promise;
    for (const component of [
      otherDatabase,
      database,
      late,
      worker,
      otherWorker,
    ]) {
      await manager.registerComponent(component);
    }
    await manager.startComponent('other-database');
    await manager.startComponent('database');
    const lateStarting = manager.startComponent('late');
    await sleep(40);
    const workerStarting = manager.startComponent('worker');
    const otherWorkerStarting = manager.startComponent('other-worker');
    await sleep(5);
    const { release } = claimReports();
    try {
      const stopping = manager.stopAllComponents({
        timeoutMS: 300,
        haltOnStall: false,
      });
      await sleep(20);
      lateStart.resolve();
      await sleep(20);
      changeGate.resolve();
      await sleep(10);
      workerStart.reject(new Error('start failed'));
      await sleep(10);
      otherWorkerStart.reject(new Error('start failed'));
      await sleep(100);
      // Before the deadline, with the cleanup of `late` still running.
      const otherDatabaseState =
        manager.getComponentStatus('other-database')?.state;
      const databaseState = manager.getComponentStatus('database')?.state;
      lateStop.resolve();
      await stopping;
      expect(otherDatabaseState).toBe('stopped');
      expect(databaseState).toBe(change === 'gains' ? 'running' : 'stopped');
    } finally {
      release();
      lateStart.resolve();
      changeGate.resolve();
      lateStop.resolve();
      await lateStarting;
      await workerStarting;
      await otherWorkerStarting;
      await manager.stopAllComponents();
      await logger.close();
    }
  });
}

// A timed-out start that owns its cleanup fails a few microtasks into the shutdown:
// swept, so it fails before, during, and after the pass's final waits. Later, the pass
// has answered before it fails, as it does not wait for a start it gave up on.
for (let depth = 0; depth <= 60; depth += 2) {
  test(`a shutdown stops a dependency a timed-out start releases as it fails near the pass's end (${depth} microtasks)`, async () => {
    const { logger, manager } = setup();
    const db = new Plain(logger, 'db');
    const worker = new Timed(logger, 'worker', ['db'], true);
    const workerStart = deferred();
    workerStart.promise.catch(() => {});
    worker.start = () => workerStart.promise;
    await manager.registerComponent(db);
    await manager.registerComponent(worker);
    await manager.startComponent('db');
    const workerStarting = manager.startComponent('worker');
    await sleep(40);
    const { release } = claimReports();
    try {
      // Whether the manager had taken in the failure as the pass completed.
      let didFailFirst = false;
      manager.once('lifecycle-manager:shutdown-completed', () => {
        didFailFirst = ![...coreOf(manager).state.runningStarts].some(
          (settlement) => settlement.name === 'worker',
        );
      });
      const stopping = manager.stopAllComponents({ timeoutMS: 250 });
      let left = depth;
      const step = (): void => {
        if (left-- <= 0) {
          workerStart.reject(new Error('late start failed'));
        } else {
          queueMicrotask(step);
        }
      };
      step();
      const result = await stopping;
      if (didFailFirst) {
        sweepHits.lateFailures++;
        expect(result.success).toBe(true);
        expect(manager.getComponentStatus('db')?.state).toBe('stopped');
      }
    } finally {
      release();
      workerStart.resolve();
      await workerStarting;
      await manager.stopAllComponents();
      await logger.close();
    }
  });
}

test('the late failure sweep reached failures taken in before the pass answered', () => {
  expect(sweepHits.lateFailures).toBeGreaterThan(0);
});

test('independent stops beside many held components do not look up the running work for each candidate on each look', async () => {
  const { logger, manager } = setup();
  const size = 30;
  const lateStops: ReturnType<typeof deferred<void>>[] = [];
  const starting: Promise<unknown>[] = [];
  for (let at = 0; at < size; at++) {
    await manager.registerComponent(new Plain(logger, `free-${at}`));
  }
  const lateStarts: ReturnType<typeof deferred<void>>[] = [];
  for (let at = 0; at < size; at++) {
    await manager.registerComponent(new Plain(logger, `held-${at}`));
    // Times out, then comes up: its cleanup holds `held-N` up through the shutdown.
    const late = new Timed(logger, `late-${at}`, [`held-${at}`], false);
    const lateStart = deferred();
    late.start = () => lateStart.promise;
    const lateStop = deferred();
    late.stop = () => lateStop.promise;
    lateStarts.push(lateStart);
    lateStops.push(lateStop);
    await manager.registerComponent(late);
  }
  for (let at = 0; at < size; at++) {
    await manager.startComponent(`free-${at}`);
    await manager.startComponent(`held-${at}`);
    starting.push(manager.startComponent(`late-${at}`));
  }
  await sleep(40);
  for (const lateStart of lateStarts) {
    lateStart.resolve();
  }
  await sleep(10);
  const { release } = claimReports();
  const { registry } = coreOf(manager);
  const getComponent = registry.getComponent.bind(registry);
  let lookups = 0;
  let lookupsAtLastFreeStop = 0;
  registry.getComponent = (name: string) => {
    lookups++;
    return getComponent(name);
  };
  manager.on('component:stopped', ({ name }: { name: string }) => {
    if (name.startsWith('free-')) {
      lookupsAtLastFreeStop = lookups;
    }
  });
  try {
    const stopping = manager.stopAllComponents({
      timeoutMS: 400,
      haltOnStall: false,
    });
    await sleep(60);
    for (let at = 0; at < size; at++) {
      expect(manager.getComponentStatus(`free-${at}`)?.state).toBe('stopped');
    }
    for (const lateStop of lateStops) {
      lateStop.resolve();
    }
    await stopping;
    // A bounded number of lookups for each change, not for each candidate on each look.
    expect(lookupsAtLastFreeStop).toBeLessThan(12 * size * size);
  } finally {
    registry.getComponent = getComponent;
    release();
    for (const deferredValue of [...lateStarts, ...lateStops]) {
      deferredValue.resolve();
    }
    await Promise.all(starting);
    await manager.stopAllComponents();
    await logger.close();
  }
});
