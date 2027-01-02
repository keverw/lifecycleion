import { expect, test } from 'bun:test';
import { testMS } from '../internal/time-test-utils';
import { sleep } from '../sleep';
import type { ShutdownResult } from './types';
import {
  claimReports,
  coreOf,
  deferred,
  holdStop,
  Plain,
  seedRegistry,
  setup,
  stateWithin,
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
  let stopping: Promise<ShutdownResult> | undefined;
  try {
    stopping = manager.stopAllComponents({ timeoutMS: testMS(300) });
    await sleep(30);
    workerStop.resolve();
    // Before the deadline, with `other` still starting.
    const databaseState = await stateWithin(
      manager,
      'database',
      'stopped',
      testMS(100),
    );
    expect(databaseState).toBe('stopped');
    // Long enough for a wrong stop of `slow-database` to show.
    await sleep(testMS(20));
    expect(manager.getComponentStatus('slow-database')?.state).toBe('running');
    // Both states were read with `other` still starting: let the shutdown finish.
    otherStart.resolve();
    expect((await stopping).stoppedComponents).toContain('database');
  } finally {
    workerStop.resolve();
    otherStart.resolve();
    await setupResult.workerStopping;
    await setupResult.otherStarting;
    await stopping;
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
      keepStuckDependencies: false,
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
  let stopping: Promise<ShutdownResult> | undefined;
  worker.stop = function (this: Plain): Promise<void> {
    stopping = this.lifecycle.stopAllComponents({
      timeoutMS: testMS(400),
      keepStuckDependencies: false,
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
    // Before the deadline, with `other` still starting.
    const databaseState = await stateWithin(
      manager,
      'database',
      'stopped',
      testMS(100),
    );
    expect(databaseState).toBe('stopped');
    expect(manager.getComponentStatus('other')?.state).not.toBe('stopped');
    // Both states were read with `other` still starting: let the shutdown finish.
    otherStart.resolve();
    expect((await stopping)?.stoppedComponents).toContain('database');
  } finally {
    workerStop.resolve();
    otherStart.resolve();
    await workerStopping;
    await otherStarting;
    await stopping;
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
    let stopping: Promise<ShutdownResult> | undefined;
    try {
      stopping = manager.stopAllComponents({ timeoutMS: testMS(400) });
      await sleep(30);
      if (variant.isFulfilled) {
        workerStart.resolve();
      } else {
        workerStart.reject(new Error('late start failed'));
      }
      // Before the deadline, with `other` still starting.
      const databaseState = await stateWithin(
        manager,
        'database',
        'stopped',
        testMS(120),
      );
      expect(databaseState).toBe('stopped');
      // Long enough for a wrong stop of `slow-database` to show.
      await sleep(testMS(20));
      expect(manager.getComponentStatus('slow-database')?.state).toBe(
        'running',
      );
      // Both states were read with `other` still starting: let the shutdown finish.
      otherStart.resolve();
      expect((await stopping).stoppedComponents).toContain('database');
    } finally {
      release();
      workerStart.resolve();
      otherStart.resolve();
      await workerStarting;
      await otherStarting;
      await stopping;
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
  let stopping: Promise<ShutdownResult> | undefined;
  try {
    stopping = manager.stopAllComponents({
      timeoutMS: testMS(400),
      keepStuckDependencies: false,
    });
    await sleep(20);
    lateStart.resolve();
    await sleep(20);
    workerStart.reject(new Error('start failed'));
    await sleep(20);
    otherWorkerStart.reject(new Error('start failed'));
    // Before the deadline, with the cleanup of `late` still holding `database`.
    const otherDatabaseState = await stateWithin(
      manager,
      'other-database',
      'stopped',
      testMS(100),
    );
    // Long enough for a wrong stop of `database` to show, and well before the deadline.
    await sleep(testMS(40));
    const databaseState = manager.getComponentStatus('database')?.state;
    lateStop.resolve();
    const { stoppedComponents } = await stopping;
    expect(stoppedComponents).toContain('other-database');
    expect(databaseState).toBe('running');
    expect(otherDatabaseState).toBe('stopped');
  } finally {
    release();
    lateStart.resolve();
    lateStop.resolve();
    await lateStarting;
    await workerStarting;
    await otherWorkerStarting;
    await stopping;
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a shutdown stops a dependency whose other-caller stop ended while another such stop is still running', async () => {
  const { logger, manager } = setup();
  const finishStops: (() => void)[] = [];
  for (let index = 1; index <= 2; index++) {
    const database = new Plain(logger, `database-${index}`);
    const worker = new Plain(logger, `worker-${index}`, [`database-${index}`]);
    finishStops.push(holdStop(worker));
    await manager.registerComponent(database);
    await manager.registerComponent(worker);
  }
  await manager.startAllComponents();
  const workerStops = [1, 2].map((index) =>
    manager.stopComponent(`worker-${index}`),
  );
  await sleep(5);
  let stopping: Promise<ShutdownResult> | undefined;
  try {
    stopping = manager.stopAllComponents({ timeoutMS: testMS(400) });
    await sleep(30);
    finishStops[1]();
    // Before the deadline, with `worker-1` still stopping.
    const databaseState = await stateWithin(
      manager,
      'database-2',
      'stopped',
      testMS(100),
    );
    expect(databaseState).toBe('stopped');
    // Long enough for a wrong stop of `database-1` to show.
    await sleep(testMS(20));
    expect(manager.getComponentStatus('database-1')?.state).toBe('running');
    // Both states were read with `worker-1` still stopping: let the shutdown finish.
    finishStops[0]();
    expect((await stopping).stoppedComponents).toContain('database-2');
  } finally {
    for (const finishStop of finishStops) {
      finishStop();
    }
    await Promise.all(workerStops);
    await stopping;
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a shutdown stops a dependency a late start cleanup released while another cleanup is still running', async () => {
  const { logger, manager } = setup();
  const starts: ReturnType<typeof deferred<void>>[] = [];
  const finishStops: (() => void)[] = [];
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
    finishStops.push(holdStop(late));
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
  let stopping: Promise<ShutdownResult> | undefined;
  try {
    // Both come up: the manager's cleanup stops each, the first one's stop hung.
    starts[0].resolve();
    starts[1].resolve();
    await sleep(10);
    stopping = manager.stopAllComponents({ timeoutMS: testMS(400) });
    await sleep(10);
    // The ordinary start fails with both cleanups running; the second ends after.
    ordinaryStart.reject(new Error('start failed'));
    await sleep(20);
    finishStops[1]();
    // Before the deadline, with the first cleanup still running.
    const databaseState = await stateWithin(
      manager,
      'database-2',
      'stopped',
      testMS(100),
    );
    expect(databaseState).toBe('stopped');
    // Long enough for a wrong stop of `database-1` to show.
    await sleep(testMS(20));
    expect(manager.getComponentStatus('database-1')?.state).toBe('running');
    // Both states were read with the first cleanup still running: let the shutdown finish.
    finishStops[0]();
    expect((await stopping).stoppedComponents).toContain('database-2');
  } finally {
    release();
    for (const finishStop of finishStops) {
      finishStop();
    }
    for (const start of starts) {
      start.resolve();
    }
    await Promise.all(lateStarts);
    await ordinaryStarting;
    await sleep(20);
    await stopping;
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
    let stopping: Promise<ShutdownResult> | undefined;
    try {
      stopping = manager.stopAllComponents({
        timeoutMS: testMS(1000),
        keepStuckDependencies: false,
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
      // Before the deadline, with the cleanup of `late` holding `database`.
      const otherDatabaseState = await stateWithin(
        manager,
        'other-database',
        'stopped',
        testMS(500),
      );
      lateStop.resolve();
      const { stoppedComponents } = await stopping;
      expect(stoppedComponents).toContain('other-database');
      expect(otherDatabaseState).toBe('stopped');
    } finally {
      release();
      lateStart.resolve();
      lateStop.resolve();
      await lateStarting;
      await workerStarting;
      await otherWorkerStarting;
      await stopping;
      await manager.stopAllComponents();
      await logger.close();
    }
    // Longer than the shutdown's own limit, so a check above is what fails.
  }, 20_000);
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

// Both late starts come up a few microtasks into the shutdown, so their cleanups begin
// around the pass's last look for work in flight and as its answer is on its way out:
// swept across that window. Later, the pass has answered before they come up, as it does
// not wait for starts it gave up on.
async function runLateCleanupProbe(depth: number): Promise<{
  didBothBeginFirst: boolean;
  result: ShutdownResult;
  states: unknown[];
}> {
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
    const stopping = manager.stopAllComponents({ timeoutMS: testMS(250) });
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
    return {
      didBothBeginFirst: stopsEnteredAtCompletion === 2,
      result,
      states: ['first', 'second'].map(
        (name) => manager.getComponentStatus(name)?.state,
      ),
    };
  } finally {
    release();
    startGate.resolve();
    stopGate.resolve();
    await Promise.all(starts);
    await manager.stopAllComponents();
    await logger.close();
  }
}

test('a shutdown waits for late start cleanups that begin as it decides it is done, swept across microtask depths', async () => {
  let hits = 0;
  for (let depth = 0; depth <= 24; depth++) {
    const { didBothBeginFirst, result, states } =
      await runLateCleanupProbe(depth);
    expect({ depth, isAnyRunning: states.includes('running') }).toEqual({
      depth,
      isAnyRunning: false,
    });
    // Both cleanups began while the pass was still running: it waited for them.
    if (didBothBeginFirst) {
      hits++;
      expect({ depth, success: result.success }).toEqual({
        depth,
        success: true,
      });
    }
  }
  expect(hits).toBeGreaterThan(0);
}, 20_000);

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
  let stopping: Promise<ShutdownResult> | undefined;
  try {
    stopping = manager.stopAllComponents({
      timeoutMS: testMS(400),
      keepStuckDependencies: false,
    });
    await sleep(20);
    lateStart.resolve();
    await sleep(20);
    workerStart.reject(new Error('start failed'));
    await sleep(20);
    otherWorkerStart.reject(new Error('start failed'));

    const otherDatabaseState = await stateWithin(
      manager,
      'other-database',
      'stopped',
      testMS(100),
    );
    // Long enough for a wrong stop of `database` to show, and well before the deadline.
    await sleep(testMS(40));
    const databaseState = manager.getComponentStatus('database')?.state;
    lateStop.resolve();
    const { stoppedComponents } = await stopping;
    expect(stoppedComponents).toContain('other-database');
    expect(databaseState).toBe('running');
    expect(otherDatabaseState).toBe('stopped');
  } finally {
    release();
    lateStart.resolve();
    lateStop.resolve();
    await lateStarting;
    await workerStarting;
    await otherWorkerStarting;
    await stopping;
    await manager.stopAllComponents();
    await logger.close();
  }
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
  let stopping: Promise<ShutdownResult> | undefined;
  try {
    stopping = manager.stopAllComponents({ timeoutMS: testMS(300) });
    await sleep(10);
    lateStart.resolve();
    await sleep(10);
    workerStop.resolve();
    await sleep(30);
    // Held by the cleanup meanwhile.
    const dbStateDuringCleanup = manager.getComponentStatus('db')?.state;
    cleanupGate.resolve();
    // Before the deadline, with `other` still starting.
    const dbState = await stateWithin(manager, 'db', 'stopped', testMS(60));
    // Read with `other` still starting: let the shutdown finish.
    otherStart.resolve();
    const { stoppedComponents } = await stopping;
    expect(stoppedComponents).toContain('db');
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
    await stopping;
    await manager.stopAllComponents();
    await logger.close();
  }
});

// A timed-out start that owns its cleanup fails a few microtasks into the shutdown:
// swept, so it fails before, during, and after the pass's final waits. Later, the pass
// has answered before it fails, as it does not wait for a start it gave up on.
async function runLateFailureProbe(depth: number): Promise<{
  didFailFirst: boolean;
  result: ShutdownResult;
  dbState: unknown;
}> {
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
    const stopping = manager.stopAllComponents({ timeoutMS: testMS(250) });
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
    return {
      didFailFirst,
      result,
      dbState: manager.getComponentStatus('db')?.state,
    };
  } finally {
    release();
    workerStart.resolve();
    await workerStarting;
    await manager.stopAllComponents();
    await logger.close();
  }
}

test("a shutdown stops a dependency a timed-out start releases as it fails near the pass's end, swept across microtask depths", async () => {
  let hits = 0;
  for (let depth = 0; depth <= 60; depth += 2) {
    const { didFailFirst, result, dbState } = await runLateFailureProbe(depth);
    if (didFailFirst) {
      hits++;
      expect({ depth, success: result.success, dbState }).toEqual({
        depth,
        success: true,
        dbState: 'stopped',
      });
    }
  }
  expect(hits).toBeGreaterThan(0);
}, 20_000);

// One pending start uses every component, so each change is looked at against all of
// them, while the late cleanups that hold half of them begin one after another during
// the shutdown.
for (const size of [30, 60]) {
  test(`a shutdown beside many late cleanups and one start using every component looks up the running work a bounded number of times (${size} pairs)`, async () => {
    const { logger, manager } = setup();
    const lateStarts: ReturnType<typeof deferred<void>>[] = [];
    const lateStops: ReturnType<typeof deferred<void>>[] = [];
    const starting: Promise<unknown>[] = [];
    const everyName: string[] = [];
    for (let at = 0; at < size; at++) {
      await manager.registerComponent(new Plain(logger, `free-${at}`));
      await manager.registerComponent(new Plain(logger, `held-${at}`));
      everyName.push(`free-${at}`, `held-${at}`);
      // Times out, then comes up during the shutdown: its cleanup holds `held-N`.
      const late = new Timed(logger, `late-${at}`, [`held-${at}`], false);
      const lateStart = deferred();
      late.start = () => lateStart.promise;
      const lateStop = deferred();
      late.stop = () => lateStop.promise;
      lateStarts.push(lateStart);
      lateStops.push(lateStop);
      await manager.registerComponent(late);
    }
    const shared = new Plain(logger, 'shared', everyName);
    const sharedStart = deferred();
    sharedStart.promise.catch(() => {});
    shared.start = () => sharedStart.promise;
    await manager.registerComponent(shared);
    for (let at = 0; at < size; at++) {
      await manager.startComponent(`free-${at}`);
      await manager.startComponent(`held-${at}`);
      starting.push(manager.startComponent(`late-${at}`));
    }
    await sleep(40);
    starting.push(manager.startComponent('shared'));
    await sleep(5);
    const { release } = claimReports();
    const { registry } = coreOf(manager);
    const getComponent = registry.getComponent.bind(registry);
    let lookups = 0;
    registry.getComponent = (name: string) => {
      lookups++;
      return getComponent(name);
    };
    try {
      const stopping = manager.stopAllComponents({
        timeoutMS: 2_000,
        keepStuckDependencies: false,
      });
      await sleep(10);
      for (const lateStart of lateStarts) {
        lateStart.resolve();
        await sleep(0);
      }
      await sleep(10);
      sharedStart.reject(new Error('start failed'));
      await sleep(20);
      for (const lateStop of lateStops) {
        lateStop.resolve();
      }
      const result = await stopping;
      expect(result.success).toBe(true);
      // Grows with the square of the components, not their cube.
      expect(lookups).toBeLessThan(30 * size * size);
    } finally {
      registry.getComponent = getComponent;
      release();
      for (const deferredValue of [...lateStarts, ...lateStops]) {
        deferredValue.resolve();
      }
      sharedStart.resolve();
      await Promise.all(starting);
      await manager.stopAllComponents();
      await logger.close();
    }
  });
}
