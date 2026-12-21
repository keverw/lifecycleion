import { expect, test } from 'bun:test';
import { sleep } from '../sleep';
import { Logger } from '../logger';
import { ArraySink } from '../logger/sinks/array';
import type { LogEntry } from '../logger';
import { LifecycleManager } from './lifecycle-manager';
import {
  claimReports,
  coreOf,
  deferred,
  fakeSignals,
  Plain,
  sendSignal,
  setup,
} from './test-helpers';

// A shutdown that ends with components still up for work it could not wait for arms a
// follow-up shutdown, run each time any start, stop or late-start cleanup settles after
// it, until nothing is left up or the caller has moved on.

// Polls until nothing is running, so a loaded runner gets time for the follow-up.
async function waitUntilNothingRuns(manager: LifecycleManager): Promise<void> {
  for (
    let waited = 0;
    manager.getRunningComponentNames().length > 0 && waited < 2000;
    waited += 10
  ) {
    await sleep(10);
  }
}

function timedOutWorker(
  logger: Logger,
  name: string,
  dependencies: string[],
): { component: Plain; start: ReturnType<typeof deferred<void>> } {
  const component = new Plain(logger, name, dependencies);
  Object.defineProperty(component, 'startupTimeoutMS', { value: 10 });
  const start = deferred();
  start.promise.catch(() => {});
  component.start = () => start.promise;
  return { component, start };
}

test('an unrelated start that never settles does not keep up what a requester kept up', async () => {
  const { logger, manager } = setup();
  const db = new Plain(logger, 'db');
  const app = new Plain(logger, 'app', ['db']);
  const workerDatabase = new Plain(logger, 'worker-db');
  const { component: worker, start: workerStart } = timedOutWorker(
    logger,
    'worker',
    ['worker-db'],
  );
  app.start = async function (this: Plain): Promise<void> {
    await this.lifecycle.stopAllComponents();
    throw new Error('bad config');
  };
  for (const component of [db, workerDatabase, worker, app]) {
    await manager.registerComponent(component);
  }
  await manager.startComponent('db');
  await manager.startComponent('worker-db');
  const { release } = claimReports();
  try {
    const workerStarting = manager.startComponent('worker');
    await sleep(30);
    await manager.startComponent('app');
    for (
      let waited = 0;
      manager.getComponentStatus('db')?.state !== 'stopped' && waited < 2000;
      waited += 10
    ) {
      await sleep(10);
    }
    expect(manager.getComponentStatus('db')?.state).toBe('stopped');
    // What the start still pending uses stays up for it.
    expect(manager.getComponentStatus('worker-db')?.state).toBe('running');
    workerStart.reject(new Error('late start failed'));
    await workerStarting;
    await waitUntilNothingRuns(manager);
    expect(manager.getRunningComponentNames()).toEqual([]);
  } finally {
    release();
    workerStart.resolve();
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a start that comes up during a shutdown and whose automatic stop outlasts it leaves nothing running', async () => {
  const { logger, manager } = setup();
  const db = new Plain(logger, 'db');
  const worker = new Plain(logger, 'worker', ['db']);
  const workerStart = deferred();
  const workerStop = deferred();
  const stopEntered = deferred();
  worker.start = () => workerStart.promise;
  worker.stop = () => {
    stopEntered.resolve();
    return workerStop.promise;
  };
  await manager.registerComponent(db);
  await manager.registerComponent(worker);
  await manager.startComponent('db');
  const { release } = claimReports();
  try {
    const workerStarting = manager.startComponent('worker');
    await sleep(5);
    const stopping = manager.stopAllComponents({ timeoutMS: 60 });
    await sleep(10);
    workerStart.resolve();
    await stopEntered.promise;
    expect((await stopping).code).toBe('shutdown_timeout');
    expect(manager.getComponentStatus('db')?.state).toBe('running');
    workerStop.resolve();
    await workerStarting;
    await waitUntilNothingRuns(manager);
    expect(manager.getRunningComponentNames()).toEqual([]);
  } finally {
    release();
    workerStart.resolve();
    workerStop.resolve();
    await manager.stopAllComponents();
    await logger.close();
  }
});

// Rejects the pending start from the sink that receives the deadline's log line: after
// the pass's last look, before it releases its latch.
class RejectOnTimeoutSink extends ArraySink {
  public onTimeout: () => void = () => {};

  public override write(entry: LogEntry): void {
    super.write(entry);
    if (entry.message.includes('Shutdown timeout exceeded')) {
      this.onTimeout();
    }
  }
}

test('a start that settles between the deadline and the end of the pass leaves nothing running', async () => {
  const sink = new RejectOnTimeoutSink();
  const logger = new Logger({ sinks: [sink], callProcessExit: false });
  const manager = new LifecycleManager({ logger });
  const db = new Plain(logger, 'db');
  const worker = new Plain(logger, 'worker', ['db']);
  const workerStart = deferred();
  workerStart.promise.catch(() => {});
  worker.start = () => workerStart.promise;
  sink.onTimeout = () => workerStart.reject(new Error('late start failed'));
  await manager.registerComponent(db);
  await manager.registerComponent(worker);
  await manager.startComponent('db');
  const { release } = claimReports();
  try {
    const workerStarting = manager.startComponent('worker');
    await sleep(5);
    const result = await manager.stopAllComponents({ timeoutMS: 30 });
    expect(result.code).toBe('shutdown_timeout');
    await workerStarting;
    await waitUntilNothingRuns(manager);
    expect(manager.getRunningComponentNames()).toEqual([]);
  } finally {
    release();
    workerStart.resolve();
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('repeated shutdowns beside a start that never settles add no waits on it, and one follow-up runs once it does', async () => {
  const { logger, manager } = setup();
  const db = new Plain(logger, 'db');
  const { component: worker, start: workerStart } = timedOutWorker(
    logger,
    'worker',
    ['db'],
  );
  await manager.registerComponent(db);
  await manager.registerComponent(worker);
  await manager.startComponent('db');
  const { release } = claimReports();
  try {
    const workerStarting = manager.startComponent('worker');
    await sleep(30);
    const settlement = [...coreOf(manager).state.runningStarts][0];
    let subscriptions = 0;
    for (const promise of [settlement.promise, settlement.rawStartSettled]) {
      const then = promise.then.bind(promise);
      Reflect.defineProperty(promise, 'then', {
        configurable: true,
        value: (...args: Parameters<typeof then>) => {
          subscriptions++;
          return then(...args);
        },
      });
    }
    for (let attempt = 0; attempt < 50; attempt++) {
      expect((await manager.stopAllComponents()).code).toBe(
        'cleanup_incomplete',
      );
    }
    expect(subscriptions).toBe(0);
    let completions = 0;
    manager.on('lifecycle-manager:shutdown-completed', () => {
      completions++;
    });
    workerStart.reject(new Error('late start failed'));
    await workerStarting;
    await waitUntilNothingRuns(manager);
    await sleep(20);
    expect(manager.getRunningComponentNames()).toEqual([]);
    expect(completions).toBe(1);
  } finally {
    release();
    workerStart.resolve();
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a timed-out start unregistered after the shutdown does not hold up the follow-up for another that settles', async () => {
  const { logger, manager } = setup();
  const db = new Plain(logger, 'db');
  const first = timedOutWorker(logger, 'first', ['db']);
  const second = timedOutWorker(logger, 'second', ['db']);
  await manager.registerComponent(db);
  await manager.registerComponent(first.component);
  await manager.registerComponent(second.component);
  await manager.startComponent('db');
  const { release } = claimReports();
  try {
    const starting = [
      manager.startComponent('first'),
      manager.startComponent('second'),
    ];
    await sleep(30);
    expect((await manager.stopAllComponents()).code).toBe('cleanup_incomplete');
    await manager.unregisterComponent('first');
    second.start.reject(new Error('late start failed'));
    await starting[1];
    await waitUntilNothingRuns(manager);
    expect(manager.getRunningComponentNames()).toEqual([]);
  } finally {
    release();
    first.start.resolve();
    second.start.resolve();
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('the follow-up shutdown runs under the options of the shutdown that armed it', async () => {
  const { logger, manager } = setup();
  const stuck = new Plain(logger, 'stuck');
  stuck.stop = () => new Promise<void>(() => {});
  Object.defineProperty(stuck, 'shutdownGracefulTimeoutMS', { value: 10 });
  Object.defineProperty(stuck, 'shutdownForceTimeoutMS', { value: 10 });
  let forceCalls = 0;
  Object.assign(stuck, {
    onShutdownForce: (): Promise<void> => {
      forceCalls++;
      return new Promise<void>(() => {});
    },
  });
  const { component: worker, start: workerStart } = timedOutWorker(
    logger,
    'worker',
    [],
  );
  await manager.registerComponent(stuck);
  await manager.registerComponent(worker);
  await manager.startComponent('stuck');
  const { release } = claimReports();
  try {
    const workerStarting = manager.startComponent('worker');
    await sleep(30);
    await manager.stopAllComponents({ retryStalled: false });
    expect(manager.getComponentStatus('stuck')?.state).toBe('stalled');
    const forceCallsAfterPass = forceCalls;
    let followUps = 0;
    manager.on('lifecycle-manager:shutdown-completed', () => {
      followUps++;
    });
    workerStart.reject(new Error('late start failed'));
    await workerStarting;
    for (let waited = 0; followUps === 0 && waited < 2000; waited += 10) {
      await sleep(10);
    }
    // The follow-up ran, and did not retry the stall the caller asked not to retry.
    expect(followUps).toBe(1);
    expect(forceCalls).toBe(forceCallsAfterPass);
  } finally {
    release();
    workerStart.resolve();
    await logger.close();
  }
});

for (const outcome of ['resolves', 'rejects'] as const) {
  test(`what a startup rollback kept up for a timed-out start is stopped once that start ${outcome}`, async () => {
    const { logger, manager } = setup();
    const db = new Plain(logger, 'db');
    const { component: worker, start: workerStart } = timedOutWorker(
      logger,
      'worker',
      ['db'],
    );
    await manager.registerComponent(db);
    await manager.registerComponent(worker);
    const { release } = claimReports();
    try {
      const result = await manager.startAllComponents();
      expect(result.success).toBe(false);
      expect(manager.getComponentStatus('db')?.state).toBe('running');
      if (outcome === 'resolves') {
        workerStart.resolve();
      } else {
        workerStart.reject(new Error('late start failed'));
      }
      await waitUntilNothingRuns(manager);
      expect(manager.getRunningComponentNames()).toEqual([]);
    } finally {
      release();
      workerStart.resolve();
      await manager.stopAllComponents();
      await logger.close();
    }
  });
}

test('a start begun after a rollback keeps what the rollback left up running', async () => {
  const { logger, manager } = setup();
  const db = new Plain(logger, 'db');
  const other = new Plain(logger, 'other');
  const { component: worker, start: workerStart } = timedOutWorker(
    logger,
    'worker',
    ['db'],
  );
  await manager.registerComponent(db);
  await manager.registerComponent(worker);
  const { release } = claimReports();
  try {
    expect((await manager.startAllComponents()).success).toBe(false);
    await manager.registerComponent(other);
    await manager.startComponent('other');
    workerStart.reject(new Error('late start failed'));
    await sleep(30);
    expect(manager.getComponentStatus('db')?.state).toBe('running');
    expect(manager.getComponentStatus('other')?.state).toBe('running');
  } finally {
    release();
    workerStart.resolve();
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a stall whose retry outlasts every shutdown sets off one follow-up, not one after another', async () => {
  const { logger, manager } = setup();
  const stuck = new Plain(logger, 'stuck');
  stuck.stop = () => new Promise<void>(() => {});
  Object.assign(stuck, {
    onShutdownForce: (): Promise<void> => new Promise<void>(() => {}),
  });
  Object.defineProperty(stuck, 'shutdownGracefulTimeoutMS', { value: 40 });
  Object.defineProperty(stuck, 'shutdownForceTimeoutMS', { value: 40 });
  await manager.registerComponent(stuck);
  await manager.startComponent('stuck');
  let completions = 0;
  manager.on('lifecycle-manager:shutdown-completed', () => {
    completions++;
  });
  const { release } = claimReports();
  try {
    expect((await manager.stopAllComponents({ timeoutMS: 20 })).code).toBe(
      'shutdown_timeout',
    );
    await sleep(500);
    // The first stall wakes one follow-up, which retries it. That retry failing again
    // wakes nothing.
    expect(completions).toBe(2);
  } finally {
    release();
    await logger.close();
  }
});

test('a requester whose stop an earlier timed-out shutdown runs has its dependencies stopped once that stop settles', async () => {
  const { logger, manager } = setup();
  const db = new Plain(logger, 'db');
  const app = new Plain(logger, 'app', ['db']);
  app.stop = async function (this: Plain): Promise<void> {
    await sleep(60);
    await this.lifecycle.stopAllComponents();
  };
  await manager.registerComponent(db);
  await manager.registerComponent(app);
  await manager.startAllComponents();
  const { release } = claimReports();
  try {
    expect((await manager.stopAllComponents({ timeoutMS: 30 })).code).toBe(
      'shutdown_timeout',
    );
    await sleep(100);
    await waitUntilNothingRuns(manager);
    expect(manager.getRunningComponentNames()).toEqual([]);
  } finally {
    release();
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a rollback resume leaves a component another stop already has to that stop', async () => {
  const { logger, manager } = setup();
  const db = new Plain(logger, 'db');
  db.stop = () => sleep(150);
  const { component: worker, start: workerStart } = timedOutWorker(
    logger,
    'worker',
    ['db'],
  );
  await manager.registerComponent(db);
  await manager.registerComponent(worker);
  const componentStop = coreOf(manager).componentStop;
  const stopAutomatically =
    componentStop.stopComponentAutomatically.bind(componentStop);
  let automaticStops = 0;
  componentStop.stopComponentAutomatically = (name: string) => {
    automaticStops++;
    return stopAutomatically(name);
  };
  const { release } = claimReports();
  try {
    expect((await manager.startAllComponents()).success).toBe(false);
    workerStart.reject(new Error('late start failed'));
    // The caller stops `db` itself before the resume looks, once `worker` settled.
    await sleep(0);
    const stopping = manager.stopComponent('db');
    await sleep(10);
    expect(manager.getComponentStatus('db')?.state).toBe('stopping');
    await stopping;
    await sleep(20);
    expect(manager.getComponentStatus('db')?.state).toBe('stopped');
    expect(automaticStops).toBeLessThan(5);
  } finally {
    componentStop.stopComponentAutomatically = stopAutomatically;
    release();
    workerStart.resolve();
    await manager.stopAllComponents();
    await logger.close();
  }
});

test("a shutdown's own stop that succeeds after its deadline has its dependencies stopped", async () => {
  const { logger, manager } = setup();
  const db = new Plain(logger, 'db');
  const app = new Plain(logger, 'app', ['db']);
  const appStop = deferred();
  app.stop = () => appStop.promise;
  await manager.registerComponent(db);
  await manager.registerComponent(app);
  await manager.startAllComponents();
  const { release } = claimReports();
  try {
    expect((await manager.stopAllComponents({ timeoutMS: 25 })).code).toBe(
      'shutdown_timeout',
    );
    appStop.resolve();
    await waitUntilNothingRuns(manager);
    expect(manager.getRunningComponentNames()).toEqual([]);
  } finally {
    release();
    appStop.resolve();
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a follow-up queued before another shutdown does not run that shutdown’s own follow-up early', async () => {
  const { logger, manager } = setup();
  const first = timedOutWorker(logger, 'first', ['db-a']);
  const second = timedOutWorker(logger, 'second', ['db-b']);
  for (const component of [
    new Plain(logger, 'db-a'),
    new Plain(logger, 'db-b'),
    first.component,
    second.component,
  ]) {
    await manager.registerComponent(component);
  }
  await manager.startComponent('db-a');
  await manager.startComponent('db-b');
  const { release } = claimReports();
  try {
    const starting = [
      manager.startComponent('first'),
      manager.startComponent('second'),
    ];
    await sleep(30);
    await manager.stopAllComponents();
    let completions = 0;
    manager.on('lifecycle-manager:shutdown-completed', () => {
      completions++;
    });
    first.start.reject(new Error('late start failed'));
    await starting[0];
    // Before the follow-up's timer turn: this shutdown stops `db-a` itself.
    await manager.stopAllComponents();
    await sleep(30);
    expect(completions).toBe(1);
    expect(manager.getComponentStatus('db-b')?.state).toBe('running');
  } finally {
    release();
    first.start.resolve();
    second.start.resolve();
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a start refused before it began does not set off a follow-up', async () => {
  const { logger, manager } = setup();
  const db = new Plain(logger, 'db');
  const { component: worker, start: workerStart } = timedOutWorker(
    logger,
    'worker',
    ['db'],
  );
  await manager.registerComponent(db);
  await manager.registerComponent(worker);
  await manager.startComponent('db');
  const { release } = claimReports();
  try {
    const workerStarting = manager.startComponent('worker');
    await sleep(30);
    await manager.stopAllComponents();
    let completions = 0;
    manager.on('lifecycle-manager:shutdown-completed', () => {
      completions++;
    });
    expect((await manager.startComponent('missing')).code).toBe(
      'component_not_found',
    );
    await sleep(30);
    expect(completions).toBe(0);
    workerStart.reject(new Error('late start failed'));
    await workerStarting;
  } finally {
    release();
    workerStart.resolve();
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a follow-up is kept while nothing is up but a start is still running, and retries the stall its late cleanup leaves', async () => {
  const { logger, manager } = setup();
  const first = timedOutWorker(logger, 'first', []);
  const second = timedOutWorker(logger, 'second', []);
  let forceCalls = 0;
  second.component.stop = () => Promise.reject(new Error('stop failed'));
  Object.assign(second.component, {
    onShutdownForce: (): void => {
      forceCalls++;
      if (forceCalls === 1) {
        throw new Error('force failed');
      }
    },
  });
  await manager.registerComponent(first.component);
  await manager.registerComponent(second.component);
  const { release } = claimReports();
  try {
    const starting = [
      manager.startComponent('first'),
      manager.startComponent('second'),
    ];
    await sleep(30);
    await manager.stopAllComponents();
    // Nothing is up or stalled as this settles.
    first.start.reject(new Error('late start failed'));
    await starting[0];
    await sleep(30);
    // Comes up late: its cleanup stalls, and the follow-up retries it.
    second.start.resolve();
    await starting[1];
    for (
      let waited = 0;
      (forceCalls < 2 || manager.getStalledComponentNames().length > 0) &&
      waited < 2000;
      waited += 10
    ) {
      await sleep(10);
    }
    expect(forceCalls).toBe(2);
    expect(manager.getStalledComponentNames()).toEqual([]);
    expect(manager.isComponentRunning('second')).toBe(false);
  } finally {
    release();
    first.start.resolve();
    second.start.resolve();
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a follow-up does not take the count of an escalation window that lapsed before its timer turn', async () => {
  let forceCalls = 0;
  const { logger, manager } = setup({
    repeatedShutdownRequestPolicy: {
      forceAfterCount: 2,
      withinMS: 2000,
      armedAfterFailureMS: 25,
      onForceShutdown: () => {
        forceCalls++;
      },
    },
  });
  fakeSignals(manager);
  const db = new Plain(logger, 'db');
  const slow = new Plain(logger, 'slow');
  const slowStopEntered = deferred();
  slow.stop = async (): Promise<void> => {
    slowStopEntered.resolve();
    await sleep(30);
  };
  const dbStopEntered = deferred();
  const dbStop = deferred();
  db.stop = () => {
    dbStopEntered.resolve();
    return dbStop.promise;
  };
  const { component: worker, start: workerStart } = timedOutWorker(
    logger,
    'worker',
    ['db'],
  );
  for (const component of [db, slow, worker]) {
    await manager.registerComponent(component);
  }
  await manager.startComponent('db');
  await manager.startComponent('slow');
  const { release } = claimReports();
  try {
    const workerStarting = manager.startComponent('worker');
    await sleep(30);
    const stopping = manager.stopAllComponents();
    // One press during the first shutdown.
    await slowStopEntered.promise;
    sendSignal(manager, 'SIGINT');
    expect((await stopping).code).toBe('cleanup_incomplete');
    workerStart.reject(new Error('late start failed'));
    await workerStarting;
    // The event loop is held past the window before either timer runs.
    const until = Date.now() + 55;
    while (Date.now() < until) {
      // Busy.
    }
    await dbStopEntered.promise;
    // A press during the follow-up: the first of a fresh count, not the second.
    sendSignal(manager, 'SIGINT');
    await sleep(10);
    expect(forceCalls).toBe(0);
    dbStop.resolve();
    await waitUntilNothingRuns(manager);
  } finally {
    release();
    workerStart.resolve();
    dbStop.resolve();
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a rollback resume does not retry a stop that failed on its own', async () => {
  const { logger, manager } = setup();
  const db = new Plain(logger, 'db');
  const { component: worker, start: workerStart } = timedOutWorker(
    logger,
    'worker',
    ['db'],
  );
  // Optional, so its timeout does not fail the startup: its start stays pending, work
  // in flight throughout.
  const idle = timedOutWorker(logger, 'idle', []);
  Object.defineProperty(idle.component, 'optional', { value: true });
  for (const component of [idle.component, db, worker]) {
    await manager.registerComponent(component);
  }
  const componentStop = coreOf(manager).componentStop;
  const stopAutomatically =
    componentStop.stopComponentAutomatically.bind(componentStop);
  let automaticStops = 0;
  componentStop.stopComponentAutomatically = (name: string) => {
    if (name === 'db') {
      automaticStops++;
    }
    return stopAutomatically(name);
  };
  const { release } = claimReports();
  try {
    expect((await manager.startAllComponents()).success).toBe(false);
    expect(manager.getComponentStatus('db')?.state).toBe('running');
    // Its stop is now refused as `invalid_options` each time it is tried.
    Object.defineProperty(db, 'shutdownGracefulTimeoutMS', {
      value: Number.NaN,
    });
    workerStart.reject(new Error('late start failed'));
    await sleep(60);
    expect(automaticStops).toBe(1);
  } finally {
    componentStop.stopComponentAutomatically = stopAutomatically;
    release();
    workerStart.resolve();
    idle.start.resolve();
    Object.defineProperty(db, 'shutdownGracefulTimeoutMS', { value: 1000 });
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a rollback resume leaves the rest to a shutdown that began while it awaited a stop', async () => {
  const { logger, manager } = setup();
  const b = new Plain(logger, 'b');
  const a = new Plain(logger, 'a', ['b']);
  const aStop = deferred();
  const aStopEntered = deferred();
  a.stop = () => {
    aStopEntered.resolve();
    return aStop.promise;
  };
  const bStopsOutsideAShutdown: number[] = [];
  b.stop = (): Promise<void> => {
    if (coreOf(manager).state.activeShutdownPass === null) {
      bStopsOutsideAShutdown.push(Date.now());
    }
    return Promise.resolve();
  };
  const { component: worker, start: workerStart } = timedOutWorker(
    logger,
    'worker',
    ['a'],
  );
  for (const component of [b, a, worker]) {
    await manager.registerComponent(component);
  }
  const { release } = claimReports();
  try {
    expect((await manager.startAllComponents()).success).toBe(false);
    workerStart.reject(new Error('late start failed'));
    await aStopEntered.promise;
    expect((await manager.stopAllComponents({ timeoutMS: 40 })).success).toBe(
      false,
    );
    aStop.resolve();
    await waitUntilNothingRuns(manager);
    expect(manager.getRunningComponentNames()).toEqual([]);
    expect(bStopsOutsideAShutdown).toEqual([]);
  } finally {
    release();
    workerStart.resolve();
    aStop.resolve();
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a rollback resume goes back to a component released while it awaited another stop', async () => {
  const { logger, manager } = setup();
  const dbA = new Plain(logger, 'db-a');
  const dbB = new Plain(logger, 'db-b');
  const dbAStop = deferred();
  const dbAStopEntered = deferred();
  dbA.stop = () => {
    dbAStopEntered.resolve();
    return dbAStop.promise;
  };
  const workerA = timedOutWorker(logger, 'worker-a', ['db-a']);
  Object.defineProperty(workerA.component, 'optional', { value: true });
  const workerB = timedOutWorker(logger, 'worker-b', ['db-b']);
  for (const component of [dbA, dbB, workerA.component, workerB.component]) {
    await manager.registerComponent(component);
  }
  const { release } = claimReports();
  try {
    expect((await manager.startAllComponents()).success).toBe(false);
    workerA.start.reject(new Error('late start failed'));
    await dbAStopEntered.promise;
    // Released while the resume awaits `db-a`'s stop.
    workerB.start.reject(new Error('late start failed'));
    await sleep(20);
    dbAStop.resolve();
    await waitUntilNothingRuns(manager);
    expect(manager.getRunningComponentNames()).toEqual([]);
  } finally {
    release();
    workerA.start.resolve();
    workerB.start.resolve();
    dbAStop.resolve();
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('what a rollback kept up for a late cleanup that stalled is stopped once that stall recovers', async () => {
  const { logger, manager } = setup();
  const db = new Plain(logger, 'db');
  const { component: worker, start: workerStart } = timedOutWorker(
    logger,
    'worker',
    ['db'],
  );
  const workerStop = deferred();
  worker.stop = () => workerStop.promise;
  Object.defineProperty(worker, 'shutdownGracefulTimeoutMS', { value: 20 });
  Object.assign(worker, {
    onShutdownForce: (): void => {
      throw new Error('force failed');
    },
  });
  await manager.registerComponent(db);
  await manager.registerComponent(worker);
  const { release } = claimReports();
  try {
    expect((await manager.startAllComponents()).success).toBe(false);
    workerStart.resolve();
    for (
      let waited = 0;
      manager.getStalledComponentNames().length === 0 && waited < 2000;
      waited += 10
    ) {
      await sleep(10);
    }
    expect(manager.getStalledComponentNames()).toEqual(['worker']);
    expect(manager.getComponentStatus('db')?.state).toBe('running');
    // The original stop finishes late: the stall recovers.
    workerStop.resolve();
    await waitUntilNothingRuns(manager);
    expect(manager.getRunningComponentNames()).toEqual([]);
  } finally {
    release();
    workerStart.resolve();
    workerStop.resolve();
    await manager.stopAllComponents();
    await logger.close();
  }
});

// Polls `isDone` on a loaded runner, giving up after two seconds.
async function waitFor(isDone: () => boolean): Promise<void> {
  for (let waited = 0; !isDone() && waited < 2000; waited += 10) {
    await sleep(10);
  }
}

test('what a rollback kept up for its own stop that stalled is stopped once that stall recovers', async () => {
  const { logger, manager } = setup();
  const db = new Plain(logger, 'db');
  const worker = new Plain(logger, 'worker', ['db']);
  const broken = new Plain(logger, 'broken', ['worker']);
  const workerStop = deferred();
  broken.start = () => Promise.reject(new Error('bad config'));
  worker.stop = () => workerStop.promise;
  Object.assign(worker, {
    onShutdownForce: (): void => {
      throw new Error('force failed');
    },
  });
  Object.defineProperty(worker, 'shutdownGracefulTimeoutMS', { value: 25 });
  for (const component of [db, worker, broken]) {
    await manager.registerComponent(component);
  }
  const { release } = claimReports();
  try {
    expect((await manager.startAllComponents()).code).toBe(
      'required_component_failed',
    );
    expect(manager.getStalledComponentNames()).toEqual(['worker']);
    expect(manager.getRunningComponentNames()).toEqual(['db']);
    workerStop.resolve();
    await waitUntilNothingRuns(manager);
    expect(manager.getStalledComponentNames()).toEqual([]);
    expect(manager.getRunningComponentNames()).toEqual([]);
  } finally {
    workerStop.resolve();
    await manager.stopAllComponents();
    release();
    await logger.close();
  }
});

test('what a halted shutdown kept up for a stall is stopped once that stall recovers', async () => {
  const { logger, manager } = setup();
  const db = new Plain(logger, 'db');
  const app = new Plain(logger, 'app', ['db']);
  const appStop = deferred();
  app.stop = () => appStop.promise;
  Object.assign(app, {
    onShutdownForce: (): void => {
      throw new Error('force failed');
    },
  });
  Object.defineProperty(app, 'shutdownGracefulTimeoutMS', { value: 25 });
  await manager.registerComponent(db);
  await manager.registerComponent(app);
  await manager.startAllComponents();
  const { release } = claimReports();
  try {
    expect((await manager.stopAllComponents()).success).toBe(false);
    expect(manager.getStalledComponentNames()).toEqual(['app']);
    expect(manager.isComponentRunning('db')).toBe(true);
    appStop.resolve();
    await waitUntilNothingRuns(manager);
    expect(manager.getStalledComponentNames()).toEqual([]);
    expect(manager.getRunningComponentNames()).toEqual([]);
  } finally {
    appStop.resolve();
    await manager.stopAllComponents();
    release();
    await logger.close();
  }
});

test("a shutdown's own stop that stalls after its deadline is retried once, and its dependencies stopped", async () => {
  const { logger, manager } = setup();
  const db = new Plain(logger, 'db');
  const app = new Plain(logger, 'app', ['db']);
  app.stop = async (): Promise<void> => {
    await sleep(40);
    throw new Error('stop failed');
  };
  let forceCalls = 0;
  Object.assign(app, {
    onShutdownForce: (): void => {
      forceCalls++;
      if (forceCalls === 1) {
        throw new Error('force failed');
      }
    },
  });
  await manager.registerComponent(db);
  await manager.registerComponent(app);
  await manager.startAllComponents();
  const { release } = claimReports();
  try {
    expect(
      (await manager.stopAllComponents({ timeoutMS: 20, haltOnStall: false }))
        .code,
    ).toBe('shutdown_timeout');
    await waitFor(
      () => forceCalls >= 2 && manager.getRunningComponentNames().length === 0,
    );
    expect(forceCalls).toBe(2);
    expect(manager.getStalledComponentNames()).toEqual([]);
    expect(manager.getRunningComponentNames()).toEqual([]);
  } finally {
    await manager.stopAllComponents();
    release();
    await logger.close();
  }
});

test('a requester whose stop fails under an earlier shutdown has that stall retried and its dependencies stopped', async () => {
  const { logger, manager } = setup();
  const db = new Plain(logger, 'db');
  const app = new Plain(logger, 'app', ['db']);
  app.stop = async function (this: Plain): Promise<void> {
    await sleep(40);
    await this.lifecycle.stopAllComponents();
    throw new Error('stop failed');
  };
  let forceCalls = 0;
  Object.assign(app, {
    onShutdownForce: (): void => {
      forceCalls++;
      if (forceCalls === 1) {
        throw new Error('force failed');
      }
    },
  });
  await manager.registerComponent(db);
  await manager.registerComponent(app);
  await manager.startAllComponents();
  const { release } = claimReports();
  try {
    expect((await manager.stopAllComponents({ timeoutMS: 20 })).code).toBe(
      'shutdown_timeout',
    );
    await waitFor(
      () => forceCalls >= 2 && manager.getRunningComponentNames().length === 0,
    );
    expect(manager.getStalledComponentNames()).toEqual([]);
    expect(manager.getRunningComponentNames()).toEqual([]);
  } finally {
    await manager.stopAllComponents();
    release();
    await logger.close();
  }
});

test('a stop request during a restart whose stop phase timed out has what it kept up stopped', async () => {
  const { logger, manager } = setup();
  const db = new Plain(logger, 'db');
  const app = new Plain(logger, 'app', ['db']);
  const appStop = deferred();
  const appStopEntered = deferred();
  app.stop = () => {
    appStopEntered.resolve();
    return appStop.promise;
  };
  await manager.registerComponent(db);
  await manager.registerComponent(app);
  await manager.startAllComponents();
  const { release } = claimReports();
  try {
    const appStopping = manager.stopComponent('app');
    await appStopEntered.promise;
    const restarting = manager.restartAllComponents({ shutdownTimeoutMS: 40 });
    // Refused as already in progress, and recorded on the restart's stop phase.
    await manager.stopAllComponents();
    const restart = await restarting;
    expect(restart.startupResult.code).toBe(
      'shutdown_requested_during_restart',
    );
    expect(manager.isComponentRunning('db')).toBe(true);
    appStop.resolve();
    await appStopping;
    await waitUntilNothingRuns(manager);
    expect(manager.getRunningComponentNames()).toEqual([]);
  } finally {
    appStop.resolve();
    await manager.stopAllComponents();
    release();
    await logger.close();
  }
});

test('a rollback resume yields to a restart whose stop phase ran while it awaited a stop', async () => {
  const { logger, manager } = setup();
  const a = new Plain(logger, 'a');
  const bad = new Plain(logger, 'bad');
  const b = new Plain(logger, 'b');
  const worker = new Plain(logger, 'worker', ['a', 'bad', 'b']);
  const workerStart = deferred();
  const bStop = deferred();
  const bStopEntered = deferred();
  workerStart.promise.catch(() => {});
  worker.start = () => workerStart.promise;
  Object.defineProperty(worker, 'startupTimeoutMS', { value: 15 });
  b.stop = () => {
    bStopEntered.resolve();
    return bStop.promise;
  };
  bad.stop = () => Promise.reject(new Error('stop failed'));
  Object.assign(bad, {
    onShutdownForce: (): void => {
      throw new Error('force failed');
    },
  });
  for (const component of [a, bad, b, worker]) {
    await manager.registerComponent(component);
  }
  const { release } = claimReports();
  try {
    expect((await manager.startAllComponents()).success).toBe(false);
    workerStart.reject(new Error('late start failed'));
    await bStopEntered.promise;
    const restart = await manager.restartAllComponents({
      shutdownTimeoutMS: 500,
    });
    expect(restart.shutdownResult.success).toBe(false);
    expect(manager.getStalledComponentNames()).toEqual(['bad']);
    expect(manager.isComponentRunning('a')).toBe(true);
    bStop.resolve();
    await sleep(60);
    expect(manager.isComponentRunning('b')).toBe(false);
    expect(manager.isComponentRunning('a')).toBe(true);
  } finally {
    workerStart.resolve();
    bStop.resolve();
    await manager.stopAllComponents({ haltOnStall: false });
    release();
    await logger.close();
  }
});

test('a stop refused before it began does not set off a follow-up', async () => {
  const { logger, manager } = setup();
  const live = new Plain(logger, 'live');
  const slow = new Plain(logger, 'slow');
  const idle = new Plain(logger, 'idle');
  const slowStop = deferred();
  slow.stop = () => slowStop.promise;
  let passes = 0;
  manager.on('lifecycle-manager:shutdown-initiated', () => {
    passes++;
  });
  for (const component of [live, slow, idle]) {
    await manager.registerComponent(component);
  }
  await manager.startComponent('live');
  await manager.startComponent('slow');
  const { release } = claimReports();
  try {
    expect((await manager.stopAllComponents({ timeoutMS: 60 })).code).toBe(
      'shutdown_timeout',
    );
    expect(manager.getComponentStatus('slow')?.state).toBe('stopping');
    expect((await manager.stopComponent('idle')).code).toBe(
      'component_not_running',
    );
    await sleep(60);
    expect(passes).toBe(1);
    expect(manager.isComponentRunning('live')).toBe(true);
    slowStop.resolve();
    await waitUntilNothingRuns(manager);
    expect(manager.getRunningComponentNames()).toEqual([]);
  } finally {
    slowStop.resolve();
    await manager.stopAllComponents();
    release();
    await logger.close();
  }
});

test('a follow-up does not take the count of an earlier cycle when post-failure arming is off', async () => {
  let forceCalls = 0;
  const { logger, manager } = setup({
    repeatedShutdownRequestPolicy: {
      forceAfterCount: 2,
      withinMS: 2000,
      armedAfterFailureMS: 0,
      onForceShutdown: () => {
        forceCalls++;
      },
    },
  });
  fakeSignals(manager);
  const db = new Plain(logger, 'db');
  const slow = new Plain(logger, 'slow');
  const slowStopEntered = deferred();
  slow.stop = async (): Promise<void> => {
    slowStopEntered.resolve();
    await sleep(30);
  };
  const dbStopEntered = deferred();
  const dbStop = deferred();
  db.stop = () => {
    dbStopEntered.resolve();
    return dbStop.promise;
  };
  const { component: worker, start: workerStart } = timedOutWorker(
    logger,
    'worker',
    ['db'],
  );
  for (const component of [db, slow, worker]) {
    await manager.registerComponent(component);
  }
  await manager.startComponent('db');
  await manager.startComponent('slow');
  const { release } = claimReports();
  try {
    const workerStarting = manager.startComponent('worker');
    await sleep(30);
    const stopping = manager.stopAllComponents();
    // One press during the first shutdown.
    await slowStopEntered.promise;
    sendSignal(manager, 'SIGINT');
    expect((await stopping).code).toBe('cleanup_incomplete');
    workerStart.reject(new Error('late start failed'));
    await workerStarting;
    await dbStopEntered.promise;
    // A press during the follow-up: the first of a fresh count, not the second.
    sendSignal(manager, 'SIGINT');
    await sleep(10);
    expect(forceCalls).toBe(0);
    dbStop.resolve();
    await waitUntilNothingRuns(manager);
  } finally {
    release();
    workerStart.resolve();
    dbStop.resolve();
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a follow-up put off for a bulk startup does not run a newer shutdown’s follow-up as that startup ends', async () => {
  const { logger, manager } = setup();
  const first = timedOutWorker(logger, 'first', ['db-a']);
  const second = timedOutWorker(logger, 'second', ['db-b']);
  Object.defineProperty(first.component, 'optional', { value: true });
  Object.defineProperty(second.component, 'optional', { value: true });
  const requester = new Plain(logger, 'requester');
  requester.start = async function (this: Plain): Promise<void> {
    await this.lifecycle.stopAllComponents();
    // Settles during the startup: the first shutdown's follow-up waits for it to end.
    first.start.reject(new Error('late start failed'));
    await sleep(30);
    // Stops `db-a`, and arms a follow-up of its own for `second`.
    await this.lifecycle.stopAllComponents();
  };
  for (const component of [
    new Plain(logger, 'db-a'),
    new Plain(logger, 'db-b'),
    first.component,
    second.component,
    requester,
  ]) {
    await manager.registerComponent(component);
  }
  const { release } = claimReports();
  try {
    await manager.startAllComponents();
    // The caller's own start, before any follow-up's timer turn: it is a startup the
    // caller wants, so it runs, and no follow-up runs over it.
    expect((await manager.startComponent('db-a')).success).toBe(true);
    await sleep(30);
    expect(manager.isComponentRunning('db-a')).toBe(true);
  } finally {
    first.start.resolve();
    second.start.resolve();
    await manager.stopAllComponents();
    release();
    await logger.close();
  }
});

test('a follow-up kept only for a stall is not run by an unrelated stop later', async () => {
  const { logger, manager } = setup();
  const y = new Plain(logger, 'y');
  const x = new Plain(logger, 'x');
  const stuck = new Plain(logger, 'stuck');
  stuck.stop = () => Promise.reject(new Error('stop failed'));
  Object.assign(stuck, {
    onShutdownForce: (): void => {
      throw new Error('force failed');
    },
  });
  for (const component of [y, x, stuck]) {
    await manager.registerComponent(component);
  }
  await manager.startAllComponents();
  let passes = 0;
  manager.on('lifecycle-manager:shutdown-initiated', () => {
    passes++;
  });
  const { release } = claimReports();
  try {
    expect(
      (await manager.stopAllComponents({ retryStalled: false })).code,
    ).toBe('partial_state');
    expect(manager.getStalledComponentNames()).toEqual(['stuck']);
    expect(manager.isComponentRunning('x')).toBe(true);
    expect((await manager.stopComponent('y')).success).toBe(true);
    await sleep(60);
    expect(passes).toBe(1);
    expect(manager.isComponentRunning('x')).toBe(true);
  } finally {
    await manager.stopAllComponents({ haltOnStall: false });
    release();
    await logger.close();
  }
});

test('a stall that ends as its component is unregistered lets the follow-up stop what it kept up', async () => {
  const { logger, manager } = setup();
  const db = new Plain(logger, 'db');
  const app = new Plain(logger, 'app', ['db']);
  app.stop = () => Promise.reject(new Error('stop failed'));
  Object.assign(app, {
    onShutdownForce: (): void => {
      throw new Error('force failed');
    },
  });
  await manager.registerComponent(db);
  await manager.registerComponent(app);
  await manager.startAllComponents();
  const { release } = claimReports();
  try {
    expect((await manager.stopAllComponents()).success).toBe(false);
    expect(manager.getStalledComponentNames()).toEqual(['app']);
    expect(manager.isComponentRunning('db')).toBe(true);
    expect(
      (await manager.unregisterComponent('app', { stopIfRunning: false }))
        .success,
    ).toBe(true);
    await waitUntilNothingRuns(manager);
    expect(manager.getRunningComponentNames()).toEqual([]);
  } finally {
    await manager.stopAllComponents();
    release();
    await logger.close();
  }
});

test('a follow-up kept only for a stall is not run by an operator stop that stalls another component', async () => {
  const { logger, manager } = setup();
  const x = new Plain(logger, 'x');
  const y = new Plain(logger, 'y');
  const stuck = new Plain(logger, 'stuck');
  for (const component of [y, stuck]) {
    component.stop = () => Promise.reject(new Error('stop failed'));
    Object.assign(component, {
      onShutdownForce: (): void => {
        throw new Error('force failed');
      },
    });
  }
  for (const component of [x, y, stuck]) {
    await manager.registerComponent(component);
  }
  await manager.startAllComponents();
  let passes = 0;
  manager.on('lifecycle-manager:shutdown-initiated', () => {
    passes++;
  });
  const { release } = claimReports();
  try {
    expect(
      (await manager.stopAllComponents({ retryStalled: false })).code,
    ).toBe('partial_state');
    expect(manager.getStalledComponentNames()).toEqual(['stuck']);
    expect((await manager.stopComponent('y')).success).toBe(false);
    expect(manager.getStalledComponentNames().sort()).toEqual(['stuck', 'y']);
    await sleep(60);
    expect(passes).toBe(1);
    expect(manager.isComponentRunning('x')).toBe(true);
  } finally {
    await manager.stopAllComponents({ haltOnStall: false });
    release();
    await logger.close();
  }
});
