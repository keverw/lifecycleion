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

test('a stall whose retry outlasts every shutdown does not set off follow-ups one after another', async () => {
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
    expect(completions).toBe(1);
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
