import { expect, spyOn, test } from 'bun:test';
import { testMS } from '../internal/time-test-utils';
import { sleep } from '../sleep';
import type { ShutdownResult } from './types';
import {
  claimReports,
  coreOf,
  deferred,
  Plain,
  setup,
  stateWithin,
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
    let stopping: Promise<ShutdownResult> | undefined;
    try {
      stopping = manager.stopAllComponents({ timeoutMS: testMS(300) });
      await sleep(20);
      workerStart.resolve();
      // Before the shutdown's deadline: `worker`'s own stop is over, so `database` is
      // free.

      const databaseState = await stateWithin(
        manager,
        'database',
        'stopped',
        testMS(100),
      );
      expect(databaseState).toBe('stopped');
      expect(manager.getComponentStatus('worker')?.state).toBe('stopped');
      // `slow-worker` still starting keeps what it uses up: long enough for a wrong
      // stop of it to show.
      await sleep(testMS(20));
      expect(manager.getComponentStatus('slow-database')?.state).toBe(
        'running',
      );
      // All were read with `slow-worker` still starting: let the shutdown finish.
      slowStart.resolve();
      expect((await stopping).stoppedComponents).toContain('database');
    } finally {
      slowStart.resolve();
      workerStart.resolve();
      await slowStarting;
      await starting;
      await stopping;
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
    let stopping: Promise<ShutdownResult> | undefined;
    try {
      stopping = manager.stopAllComponents({ timeoutMS: testMS(1000) });
      await sleep(10);
      gates[0].reject(new Error('worker-1 failed'));

      const databaseState = await stateWithin(
        manager,
        'database-2',
        'stopped',
        testMS(500),
      );
      // No wait of its own: the pass stops one component at a time, and `database-2` is
      // free only once `worker-2` fails, which `database-1`'s stop makes happen.
      const firstDatabaseState =
        manager.getComponentStatus('database-1')?.state;
      // Both states were read with the third start still pending: let the shutdown finish.
      gates[2].resolve();
      const { stoppedComponents } = await stopping;
      expect(stoppedComponents).toContain('database-2');
      expect(firstDatabaseState).toBe('stopped');
      expect(databaseState).toBe('stopped');
    } finally {
      for (const gate of gates) {
        gate.resolve();
      }
      await Promise.all(starts);
      await stopping;
      await manager.stopAllComponents();
      await logger.close();
    }
    // Longer than the shutdown's own limit, so a check above is what fails.
  }, 20_000);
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
  const { logger, manager } = setup({ shutdownWarningTimeoutMS: testMS(1000) });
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
    Bun.sleepSync(testMS(60));
  };
  for (const component of [database, worker]) {
    await manager.registerComponent(component);
  }
  await manager.startComponent('database');
  const starting = manager.startComponent('worker');
  try {
    const result = await manager.stopAllComponents({ timeoutMS: testMS(30) });
    expect(result.code).toBe('shutdown_timeout');
    expect(passRef).toBeDefined();
    // One collection can miss it on a loaded runner, so it is asked for until it does.
    for (
      let attempt = 0;
      passRef?.deref() !== undefined && attempt < 50;
      attempt++
    ) {
      await sleep(20);
      Bun.gc(true);
    }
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
  const { logger, manager } = setup({ shutdownWarningTimeoutMS: testMS(1000) });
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
    const result = await manager.stopAllComponents({ timeoutMS: testMS(100) });
    expect(result.success).toBe(false);
    expect(manager.getComponentStatus('database')?.state).toBe('running');
  } finally {
    workerStart.resolve();
    await starting;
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
    let stopping: Promise<ShutdownResult> | undefined;
    try {
      stopping = manager.stopAllComponents({
        timeoutMS: testMS(400),
        retryStalled: true,
        keepStuckDependencies: false,
      });
      await sleep(20);
      workerStart.resolve();
      // Before the deadline, with `other` still starting.
      // `database` stops last, so `worker` is read after it.
      const databaseState = await stateWithin(
        manager,
        'database',
        'stopped',
        testMS(150),
      );
      const workerState = manager.getComponentStatus('worker')?.state;
      // Both states were read with `other` still starting: let the shutdown finish.
      otherStart.resolve();
      const { stoppedComponents } = await stopping;
      expect(stoppedComponents).toContain('database');
      expect(workerState).toBe('stopped');
      expect(databaseState).toBe('stopped');
    } finally {
      release();
      workerStart.resolve();
      otherStart.resolve();
      await starting;
      await otherStarting;
      await stopping;
      await manager.stopAllComponents();
      await logger.close();
    }
  });
}

// Its stop fails and its first force fails: only the pass's retry stops it.
function failUntilRetried(component: Plain): void {
  component.stop = () => Promise.reject(new Error('stop failed'));
  component.onShutdownForce = (): void => {
    component.forceCalls++;
    if (component.forceCalls === 1) {
      throw new Error('force failed');
    }
  };
}

for (const order of ['slow pair first', 'slow pair last'] as const) {
  test(`a shutdown retries a stall while a pending start holds up an unrelated dependency (${order})`, async () => {
    const { logger, manager } = setup();
    const database = new Plain(logger, 'database');
    const worker = new Plain(logger, 'worker', ['database']);
    const slowDatabase = new Plain(logger, 'slow-database');
    const slowWorker = new Plain(logger, 'slow-worker', ['slow-database']);
    const workerStart = deferred();
    worker.start = () => workerStart.promise;
    const slowStart = deferred();
    slowWorker.start = () => slowStart.promise;
    failUntilRetried(worker);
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
    await manager.startComponent('database');
    await manager.startComponent('slow-database');
    const starting = manager.startComponent('worker');
    const slowStarting = manager.startComponent('slow-worker');
    const { release } = claimReports();
    let stopping: Promise<ShutdownResult> | undefined;
    try {
      stopping = manager.stopAllComponents({
        timeoutMS: testMS(400),
        retryStalled: true,
        keepStuckDependencies: false,
      });
      await sleep(20);
      workerStart.resolve();
      // Before the deadline, with `slow-worker` still starting.
      // `database` stops last, so `worker` is read after it.
      const databaseState = await stateWithin(
        manager,
        'database',
        'stopped',
        testMS(150),
      );
      const workerState = manager.getComponentStatus('worker')?.state;
      expect(workerState).toBe('stopped');
      expect(databaseState).toBe('stopped');
      // Long enough for a wrong stop of `slow-database` to show.
      await sleep(testMS(20));
      expect(manager.getComponentStatus('slow-database')?.state).toBe(
        'running',
      );
      // All were read with `slow-worker` still starting: let the shutdown finish.
      slowStart.resolve();
      expect((await stopping).stoppedComponents).toContain('database');
    } finally {
      release();
      slowStart.resolve();
      await starting;
      await slowStarting;
      await stopping;
      await manager.stopAllComponents();
      await logger.close();
    }
  });

  test(`a shutdown retries a stall that arises while it waits on an unrelated start after its stop loop (${order})`, async () => {
    const { logger, manager } = setup();
    const quick = new Plain(logger, 'quick');
    const slow = new Plain(logger, 'slow');
    const quickStart = deferred();
    quick.start = () => quickStart.promise;
    const slowStart = deferred();
    slow.start = () => slowStart.promise;
    failUntilRetried(quick);
    for (const component of order === 'slow pair first'
      ? [slow, quick]
      : [quick, slow]) {
      await manager.registerComponent(component);
    }
    const quickStarting = manager.startComponent('quick');
    const slowStarting = manager.startComponent('slow');
    const { release } = claimReports();
    let stopping: Promise<ShutdownResult> | undefined;
    try {
      stopping = manager.stopAllComponents({
        timeoutMS: testMS(400),
        retryStalled: true,
        keepStuckDependencies: false,
      });
      await sleep(20);
      quickStart.resolve();
      // Before the deadline, with `slow` still starting.
      const quickState = await stateWithin(
        manager,
        'quick',
        'stopped',
        testMS(150),
      );
      // Read with `slow` still starting: let the shutdown finish.
      slowStart.resolve();
      const { stoppedComponents } = await stopping;
      expect(stoppedComponents).toContain('quick');
      expect(quickState).toBe('stopped');
    } finally {
      release();
      slowStart.resolve();
      await quickStarting;
      await slowStarting;
      await stopping;
      await manager.stopAllComponents();
      await logger.close();
    }
  });
}
