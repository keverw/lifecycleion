import { expect, spyOn, test } from 'bun:test';
import { sleep } from '../sleep';
import {
  claimReports,
  coreOf,
  deferred,
  Plain,
  setup,
  Stalls,
} from './test-helpers';

// A shutdown waits for a start in flight before stopping what that start uses, and only
// for the starts that use it: an unrelated start does not hold up a dependency it does
// not use, whichever the loop reaches first.

for (const order of ['slow pair first', 'slow pair last'] as const) {
  test(`a shutdown stops a dependency once the start that uses it settles, while an unrelated start is still pending (${order})`, async () => {
    const { logger, manager } = setup();
    const slowDatabase = new Plain(logger, 'slow-database');
    const slowWorker = new Plain(logger, 'slow-worker', ['slow-database']);
    const database = new Plain(logger, 'database');
    const worker = new Plain(logger, 'worker', ['database']);
    const slowStart = deferred();
    slowWorker.start = () => slowStart.promise;
    const workerStart = deferred();
    worker.start = () => workerStart.promise;
    const pairs = [
      [slowDatabase, slowWorker],
      [database, worker],
    ];
    if (order === 'slow pair last') {
      pairs.reverse();
    }
    for (const component of pairs.flat()) {
      await manager.registerComponent(component);
    }
    await manager.startComponent('slow-database');
    await manager.startComponent('database');
    const slowStarting = manager.startComponent('slow-worker');
    const starting = manager.startComponent('worker');
    try {
      const stopping = manager.stopAllComponents({ timeoutMS: 300 });
      await sleep(20);
      workerStart.resolve();
      // Before the shutdown's deadline: `worker`'s own stop is over, so `database` is
      // free.
      await sleep(100);
      const databaseState = manager.getComponentStatus('database')?.state;
      await stopping;
      expect(databaseState).toBe('stopped');
      expect(manager.getComponentStatus('worker')?.state).toBe('stopped');
      // `slow-worker` still starting keeps what it uses up.
      expect(manager.getComponentStatus('slow-database')?.state).toBe(
        'running',
      );
    } finally {
      slowStart.resolve();
      workerStart.resolve();
      await slowStarting;
      await starting;
      await manager.stopAllComponents();
      await logger.close();
    }
  });
}

test('a shutdown reads each dependency list a bounded number of times however many starts are in flight', async () => {
  const { logger, manager } = setup();
  const count = 40;
  let reads = 0;
  const counted = (component: Plain): Plain => {
    const read = component.getDependencies.bind(component);
    component.getDependencies = () => {
      reads++;
      return read();
    };
    return component;
  };
  // A shared chain, and pairs of a database and a worker that uses it and the chain.
  const chain: Plain[] = [];
  for (let index = 0; index < count; index++) {
    chain.push(
      counted(
        new Plain(
          logger,
          `link-${index}`,
          index === 0 ? [] : [`link-${index - 1}`],
        ),
      ),
    );
  }
  const gates: ReturnType<typeof deferred<void>>[] = [];
  const pairs: Plain[] = [];
  for (let index = 0; index < count; index++) {
    const database = counted(new Plain(logger, `database-${index}`));
    const worker = counted(
      new Plain(logger, `worker-${index}`, [
        `database-${index}`,
        `link-${count - 1}`,
      ]),
    );
    const gate = deferred();
    gates.push(gate);
    worker.start = () => gate.promise;
    pairs.push(database, worker);
  }
  for (const component of [...chain, ...pairs]) {
    await manager.registerComponent(component);
  }
  for (const component of [...chain, ...pairs]) {
    if (!component.getName().startsWith('worker-')) {
      await manager.startComponent(component.getName());
    }
  }
  const starts = pairs
    .filter((component) => component.getName().startsWith('worker-'))
    .map((component) => manager.startComponent(component.getName()));
  try {
    reads = 0;
    const stopping = manager.stopAllComponents({ timeoutMS: 2000 });
    for (const gate of gates) {
      gate.reject(new Error('start failed'));
    }
    const result = await stopping;
    expect(result.success).toBe(true);
    const components = chain.length + pairs.length;
    expect(reads).toBeLessThan(components * 20);
  } finally {
    await Promise.all(starts);
    await manager.stopAllComponents();
    await logger.close();
  }
});

// The second start fails a few microtasks into the end of the first database's stop:
// swept, so the moment its join ends falls on every step of the loop's choice of the next
// candidate.
for (let depth = 0; depth <= 12; depth++) {
  test(`a shutdown stops a dependency whose start settles as another dependency stops (${depth} microtasks)`, async () => {
    const { logger, manager } = setup();
    const gates: ReturnType<typeof deferred<void>>[] = [];
    const databases: Plain[] = [];
    const components: Plain[] = [];
    for (let index = 1; index <= 3; index++) {
      const database = new Plain(logger, `database-${index}`);
      const worker = new Plain(logger, `worker-${index}`, [
        `database-${index}`,
      ]);
      const gate = deferred();
      gate.promise.catch(() => {});
      worker.start = () => gate.promise;
      gates.push(gate);
      databases.push(database);
      components.push(database, worker);
    }
    databases[0].stop = (): Promise<void> => {
      let left = depth;
      const step = (): void => {
        if (left-- <= 0) {
          gates[1].reject(new Error('worker-2 failed'));
        } else {
          queueMicrotask(step);
        }
      };
      step();
      return Promise.resolve();
    };
    for (const component of components) {
      await manager.registerComponent(component);
    }
    for (let index = 1; index <= 3; index++) {
      await manager.startComponent(`database-${index}`);
    }
    const starts = [1, 2, 3].map((index) =>
      manager.startComponent(`worker-${index}`),
    );
    try {
      const stopping = manager.stopAllComponents({ timeoutMS: 200 });
      await sleep(10);
      gates[0].reject(new Error('worker-1 failed'));
      await sleep(60);
      const databaseState = manager.getComponentStatus('database-2')?.state;
      await stopping;
      expect(manager.getComponentStatus('database-1')?.state).toBe('stopped');
      expect(databaseState).toBe('stopped');
    } finally {
      for (const gate of gates) {
        gate.resolve();
      }
      await Promise.all(starts);
      await manager.stopAllComponents();
      await logger.close();
    }
  });
}

test('a shutdown subscribes to start settlements a bounded number of times as starts settle one by one', async () => {
  const { logger, manager } = setup();
  const count = 60;
  const gates: ReturnType<typeof deferred<void>>[] = [];
  const components: Plain[] = [];
  for (let index = 0; index < count; index++) {
    const worker = new Plain(logger, `worker-${index}`, [`database-${index}`]);
    const gate = deferred();
    gate.promise.catch(() => {});
    worker.start = () => gate.promise;
    gates.push(gate);
    components.push(new Plain(logger, `database-${index}`), worker);
  }
  for (const component of components) {
    await manager.registerComponent(component);
  }
  for (let index = 0; index < count; index++) {
    await manager.startComponent(`database-${index}`);
  }
  const starts = gates.map((_, index) =>
    manager.startComponent(`worker-${index}`),
  );
  const race = spyOn(Promise, 'race');
  try {
    const stopping = manager.stopAllComponents({ timeoutMS: 5000 });
    for (const gate of gates) {
      await sleep(0);
      gate.reject(new Error('start failed'));
    }
    const result = await stopping;
    expect(result.success).toBe(true);
    expect(race.mock.calls.length).toBeLessThan(count * 10);
  } finally {
    race.mockRestore();
    await Promise.all(starts);
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a shutdown whose budget runs out during the warning phase begins no start join', async () => {
  const { logger, manager } = setup({ shutdownWarningTimeoutMS: 1000 });
  const database = new Plain(logger, 'database');
  const worker = new Plain(logger, 'worker', ['database']);
  const workerStart = deferred();
  worker.start = () => workerStart.promise;
  let passRef: WeakRef<object> | undefined;
  // Spends the shutdown's budget while it warns.
  database.onShutdownWarning = (): void => {
    const pass = coreOf(manager).state.activeShutdownPass;
    if (pass) {
      passRef = new WeakRef(pass);
    }
    const until = Date.now() + 60;
    while (Date.now() < until) {
      // Busy.
    }
  };
  for (const component of [database, worker]) {
    await manager.registerComponent(component);
  }
  await manager.startComponent('database');
  const starting = manager.startComponent('worker');
  try {
    const result = await manager.stopAllComponents({ timeoutMS: 30 });
    expect(result.code).toBe('shutdown_timeout');
    await sleep(20);
    Bun.gc(true);
    await sleep(0);
    Bun.gc(true);
    expect(passRef).toBeDefined();
    // Nothing waits on the pending start for the pass, so the pass is released.
    expect(passRef?.deref()).toBeUndefined();
  } finally {
    workerStart.resolve();
    await starting;
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a shutdown keeps up a dependency that a pending start gains during the warning phase', async () => {
  const { logger, manager } = setup({ shutdownWarningTimeoutMS: 1000 });
  const database = new Plain(logger, 'database');
  const worker = new Plain(logger, 'worker');
  let workerDependencies: string[] = [];
  worker.getDependencies = () => workerDependencies;
  const workerStart = deferred();
  worker.start = () => workerStart.promise;
  database.onShutdownWarning = (): void => {
    workerDependencies = ['database'];
  };
  await manager.registerComponent(database);
  await manager.registerComponent(worker);
  await manager.startComponent('database');
  const starting = manager.startComponent('worker');
  try {
    const result = await manager.stopAllComponents({ timeoutMS: 100 });
    expect(result.success).toBe(false);
    expect(manager.getComponentStatus('database')?.state).toBe('running');
  } finally {
    workerStart.resolve();
    await starting;
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a failure check whose isComponentRunning() override throws ends the shutdown as crashed', async () => {
  const { logger, manager } = setup();
  const database = new Plain(logger, 'database');
  const worker = new Plain(logger, 'worker', ['database']);
  const workerStart = deferred();
  worker.start = () => workerStart.promise;
  await manager.registerComponent(database);
  await manager.registerComponent(worker);
  await manager.startComponent('database');
  const starting = manager.startComponent('worker');
  const internals = manager as unknown as {
    isComponentRunning: (name: string) => boolean;
  };
  const original = internals.isComponentRunning;
  const uncaught: unknown[] = [];
  const onUncaught = (error: unknown): void => {
    uncaught.push(error);
  };
  process.on('uncaughtException', onUncaught);
  const { release } = claimReports();
  try {
    const stopping = manager.stopAllComponents({
      timeoutMS: 300,
      haltOnStall: true,
    });
    await sleep(20);
    // A stop under the pass failed and left `database` running: the pass checks it
    // through the override, which throws.
    const pass = coreOf(manager).state.activeShutdownPass;
    expect(pass).not.toBeNull();
    pass?.unsettledFailedStops.add('database');
    internals.isComponentRunning = (): never => {
      throw new Error('override exploded');
    };
    pass?.notifyFailure();
    const result = await stopping;
    internals.isComponentRunning = original;
    await sleep(10);
    expect(uncaught).toEqual([]);
    expect(result.code).toBe('operation_crashed');
  } finally {
    internals.isComponentRunning = original;
    process.off('uncaughtException', onUncaught);
    release();
    workerStart.resolve();
    await starting;
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a shutdown halted before its start joins begin subscribes to no pending start', async () => {
  const { logger, manager } = setup({ shutdownWarningTimeoutMS: 1000 });
  const database = new Plain(logger, 'database');
  const worker = new Plain(logger, 'worker', ['database']);
  const workerStart = deferred();
  worker.start = () => workerStart.promise;
  // Comes up during the warnings: its automatic stop stalls, which halts the pass under
  // `haltOnStall` before any start join begins.
  const stuck = new Stalls(logger, 'stuck');
  const stuckStart = deferred();
  stuck.start = () => stuckStart.promise;
  // Subscriptions to the pending start's settlement made once the warnings began.
  let subscriptions = 0;
  database.onShutdownWarning = async (): Promise<void> => {
    const promise = coreOf(manager)
      .startSettlements.currentStartSettlements()
      .get('worker')?.promise;
    if (promise) {
      const then = promise.then.bind(promise);
      Reflect.defineProperty(promise, 'then', {
        configurable: true,
        value: (...args: Parameters<typeof then>) => {
          subscriptions++;
          return then(...args);
        },
      });
    }
    stuckStart.resolve();
    await sleep(50);
  };
  for (const component of [database, worker, stuck]) {
    await manager.registerComponent(component);
  }
  await manager.startComponent('database');
  const starting = manager.startComponent('worker');
  const stuckStarting = manager.startComponent('stuck');
  await sleep(5);
  const { release } = claimReports();
  try {
    const result = await manager.stopAllComponents({
      timeoutMS: 5000,
      haltOnStall: true,
    });
    expect(result.success).toBe(false);
    expect(manager.getComponentStatus('stuck')?.state).toBe('stalled');
    expect(subscriptions).toBe(0);
  } finally {
    release();
    workerStart.resolve();
    await starting;
    await stuckStarting;
    await manager.stopAllComponents();
    await logger.close();
  }
});

for (const shouldFailFirst of [false, true]) {
  test(`a shutdown goes back to a start that came up mid-pass while an unrelated start is still pending${shouldFailFirst ? ' (stop and first force fail)' : ''}`, async () => {
    const { logger, manager } = setup();
    const database = new Plain(logger, 'database');
    const worker = new Plain(logger, 'worker', ['database']);
    const other = new Plain(logger, 'other');
    const workerStart = deferred();
    worker.start = () => workerStart.promise;
    const otherStart = deferred();
    other.start = () => otherStart.promise;
    if (shouldFailFirst) {
      worker.stop = () => Promise.reject(new Error('stop failed'));
      worker.onShutdownForce = (): void => {
        worker.forceCalls++;
        if (worker.forceCalls === 1) {
          throw new Error('force failed');
        }
      };
    }
    for (const component of [database, worker, other]) {
      await manager.registerComponent(component);
    }
    await manager.startComponent('database');
    const starting = manager.startComponent('worker');
    const otherStarting = manager.startComponent('other');
    const { release } = claimReports();
    try {
      const stopping = manager.stopAllComponents({
        timeoutMS: 400,
        retryStalled: true,
        haltOnStall: false,
      });
      await sleep(20);
      workerStart.resolve();
      await sleep(150);
      // Before the deadline, with `other` still starting.
      const workerState = manager.getComponentStatus('worker')?.state;
      const databaseState = manager.getComponentStatus('database')?.state;
      await stopping;
      expect(workerState).toBe('stopped');
      expect(databaseState).toBe('stopped');
    } finally {
      release();
      workerStart.resolve();
      otherStart.resolve();
      await starting;
      await otherStarting;
      await manager.stopAllComponents();
      await logger.close();
    }
  });
}
