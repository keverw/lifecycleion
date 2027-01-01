import { expect, test } from 'bun:test';
import { testMS } from '../internal/time-test-utils';
import { sleep } from '../sleep';
import { Logger } from '../logger';
import { ArraySink } from '../logger/sinks/array';
import type { LogEntry } from '../logger';
import { LifecycleManager } from './lifecycle-manager';
import type { ShutdownResult } from './types';
import {
  claimReports,
  coreOf,
  deferred,
  failStartupBeside,
  fakeSignals,
  Plain,
  sendSignal,
  setup,
} from './test-helpers';

// A shutdown that ends with components still up for work it could not wait for arms a
// follow-up shutdown, run each time any start, stop or late-start cleanup settles after
// it, until nothing is left up or the caller has moved on. What a startup rollback left
// up is stopped the same way, one component at a time (see leftover-stops.test.ts).

// Polls `isDone` on a loaded runner. Gives up after longer than any time a test here waits
// out, and within the test's own limit. Throws then, so a wait that never ends cannot be
// missed.
async function waitFor(isDone: () => boolean): Promise<void> {
  for (let waited = 0; !isDone(); waited += 10) {
    if (waited >= testMS(700)) {
      throw new Error(`Still not done after the wait: ${isDone.toString()}`);
    }
    await sleep(10);
  }
}

// Ends what a test holds, also when one of its checks failed, so nothing outlives the test.
// The reports and the logger are released even if `settle` throws.
async function cleanUp(
  logger: Logger,
  release: () => void,
  settle: () => Promise<unknown>,
): Promise<void> {
  try {
    await settle();
  } finally {
    release();
    await logger.close();
  }
}

// Waits until nothing is running, so a loaded runner gets time for the follow-up.
// The follow-up gets the budget of the shutdown before it, so a test that waits for one
// gives that shutdown a budget a loaded runner does not use up.
async function waitUntilNothingRuns(manager: LifecycleManager): Promise<void> {
  await waitFor(() => manager.getRunningComponentNames().length === 0);
}

// Its `start()` stays pending within its timeout until the test settles it, so what it
// depends on is held up.
function pendingWorker(
  logger: Logger,
  name: string,
  dependencies: string[],
): { component: Plain; start: ReturnType<typeof deferred<void>> } {
  const worker = timedOutWorker(logger, name, dependencies);
  Object.defineProperty(worker.component, 'startupTimeoutMS', { value: 0 });
  return worker;
}

function timedOutWorker(
  logger: Logger,
  name: string,
  dependencies: string[],
): { component: Plain; start: ReturnType<typeof deferred<void>> } {
  const component = new Plain(logger, name, dependencies);
  Object.defineProperty(component, 'startupTimeoutMS', {
    value: 10,
    configurable: true,
  });
  const start = deferred();
  start.promise.catch(() => {});
  component.start = () => start.promise;
  return { component, start };
}

test('an unrelated start that never settles does not keep up what a requester kept up without keepStuckDependencies', async () => {
  const { logger, manager } = setup({
    shutdownOptions: { keepStuckDependencies: false },
  });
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
    await waitFor(() => manager.getComponentStatus('db')?.state === 'stopped');
    expect(manager.getComponentStatus('db')?.state).toBe('stopped');
    // Nor does it keep up what it uses itself: the manager gave up on it.
    expect(manager.getComponentStatus('worker-db')?.state).toBe('stopped');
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
  let hasShutdownEnded = false;
  worker.start = () => workerStart.promise;
  worker.stop = () => {
    stopEntered.resolve();
    return workerStop.promise;
  };
  manager.once('lifecycle-manager:shutdown-completed', () => {
    hasShutdownEnded = true;
  });
  await manager.registerComponent(db);
  await manager.registerComponent(worker);
  await manager.startComponent('db');
  const { release } = claimReports();
  try {
    const workerStarting = manager.startComponent('worker');
    await sleep(5);
    const stopping = manager.stopAllComponents({ timeoutMS: testMS(200) });
    await sleep(10);
    workerStart.resolve();
    await stopEntered.promise;
    // The automatic stop began while the shutdown was still running.
    expect(hasShutdownEnded).toBe(false);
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
    const result = await manager.stopAllComponents({ timeoutMS: testMS(70) });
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

test('repeated shutdowns beside a start that never settles add no waits on it, and leave nothing for a follow-up without keepStuckDependencies', async () => {
  const { logger, manager } = setup({
    shutdownOptions: { keepStuckDependencies: false },
  });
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
    expect(completions).toBe(0);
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
    ['db'],
  );
  await manager.registerComponent(new Plain(logger, 'db'));
  await manager.registerComponent(stuck);
  await manager.registerComponent(worker);
  await manager.startComponent('db');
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
    await waitFor(() => followUps > 0);
    // The follow-up ran, and did not retry the stall the caller asked not to retry.
    expect(followUps).toBe(1);
    expect(manager.isComponentRunning('db')).toBe(false);
    expect(forceCalls).toBe(forceCallsAfterPass);
  } finally {
    release();
    workerStart.resolve();
    await logger.close();
  }
});

test('a startup rollback stops the dependencies of a start that timed out and never settles without keepStuckDependencies', async () => {
  const { logger, manager } = setup({
    startupOptions: { keepStuckDependencies: false },
  });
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
    expect(result.code).toBe('required_component_failed');
    expect(result.startedComponents).toEqual([]);
    expect(manager.getComponentStatus('db')?.state).toBe('stopped');
  } finally {
    release();
    workerStart.resolve();
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('what a startup rollback kept up for a start still within its timeout is stopped once that start fails', async () => {
  const { logger, manager } = setup();
  const db = new Plain(logger, 'db');
  const { component: worker, start: workerStart } = pendingWorker(
    logger,
    'worker',
    ['db'],
  );
  await manager.registerComponent(db);
  await manager.registerComponent(worker);
  await failStartupBeside(logger, manager, ['worker']);
  const { release } = claimReports();
  try {
    expect((await manager.startAllComponents()).success).toBe(false);
    expect(manager.getComponentStatus('db')?.state).toBe('running');
    workerStart.reject(new Error('start failed'));
    await waitUntilNothingRuns(manager);
    expect(manager.getRunningComponentNames()).toEqual([]);
  } finally {
    release();
    workerStart.resolve();
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a start begun after a rollback keeps what the rollback left up running', async () => {
  const { logger, manager } = setup();
  const db = new Plain(logger, 'db');
  const other = new Plain(logger, 'other');
  const { component: worker, start: workerStart } = pendingWorker(
    logger,
    'worker',
    ['db'],
  );
  await manager.registerComponent(db);
  await manager.registerComponent(worker);
  await failStartupBeside(logger, manager, ['worker']);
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
  Object.defineProperty(stuck, 'shutdownGracefulTimeoutMS', {
    value: testMS(40),
  });
  Object.defineProperty(stuck, 'shutdownForceTimeoutMS', { value: testMS(40) });
  await manager.registerComponent(stuck);
  await manager.startComponent('stuck');
  const codes: (string | undefined)[] = [];
  manager.on(
    'lifecycle-manager:shutdown-completed',
    ({ code }: { code?: string }) => {
      codes.push(code);
    },
  );
  const { release } = claimReports();
  try {
    expect(
      (await manager.stopAllComponents({ timeoutMS: testMS(20) })).code,
    ).toBe('shutdown_timeout');
    await sleep(testMS(500));
    // The first stall wakes one follow-up, which retries it. That retry failing again
    // wakes nothing. Both ran out of budget with the stop or its retry still going.
    expect(codes).toEqual(['shutdown_timeout', 'shutdown_timeout']);
  } finally {
    release();
    await logger.close();
  }
  // The wait alone is five seconds on macOS CI.
}, 15_000);

test('a requester whose stop an earlier timed-out shutdown runs has its dependencies stopped once that stop settles', async () => {
  const { logger, manager } = setup();
  const db = new Plain(logger, 'db');
  const app = new Plain(logger, 'app', ['db']);
  app.stop = async function (this: Plain): Promise<void> {
    await sleep(testMS(100));
    await this.lifecycle.stopAllComponents();
  };
  // Its own limit is off, so it cannot end the stop before the shutdown does.
  Object.defineProperty(app, 'shutdownGracefulTimeoutMS', { value: 0 });
  await manager.registerComponent(db);
  await manager.registerComponent(app);
  await manager.startAllComponents();
  const { release } = claimReports();
  try {
    expect(
      (await manager.stopAllComponents({ timeoutMS: testMS(70) })).code,
    ).toBe('shutdown_timeout');
    await sleep(testMS(70));
    await waitUntilNothingRuns(manager);
    expect(manager.getRunningComponentNames()).toEqual([]);
  } finally {
    release();
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('stopping rollback leftovers leaves a component another stop already has to that stop', async () => {
  const { logger, manager } = setup();
  const db = new Plain(logger, 'db');
  let dbStops = 0;
  db.stop = () => {
    dbStops++;
    return sleep(50);
  };
  const { component: worker, start: workerStart } = pendingWorker(
    logger,
    'worker',
    ['db'],
  );
  await manager.registerComponent(db);
  await manager.registerComponent(worker);
  await failStartupBeside(logger, manager, ['worker']);
  const { release } = claimReports();
  try {
    expect((await manager.startAllComponents()).success).toBe(false);
    // Past the look the rollback itself asked for, which `worker` still holds off.
    await sleep(10);
    workerStart.reject(new Error('late start failed'));
    // The caller stops `db` itself before the manager looks again, once `worker` settled.
    await sleep(0);
    const stopping = manager.stopComponent('db');
    await sleep(10);
    expect(manager.getComponentStatus('db')?.state).toBe('stopping');
    await stopping;
    await sleep(20);
    expect(manager.getComponentStatus('db')?.state).toBe('stopped');
    expect(dbStops).toBe(1);
  } finally {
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
  // Its own limit is off, so it cannot end the stop before the shutdown does.
  Object.defineProperty(app, 'shutdownGracefulTimeoutMS', { value: 0 });
  await manager.registerComponent(db);
  await manager.registerComponent(app);
  await manager.startAllComponents();
  const { release } = claimReports();
  try {
    expect(
      (await manager.stopAllComponents({ timeoutMS: testMS(70) })).code,
    ).toBe('shutdown_timeout');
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
  const first = pendingWorker(logger, 'first', ['db-a']);
  const second = pendingWorker(logger, 'second', ['db-b']);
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
    await manager.stopAllComponents({ timeoutMS: testMS(20) });
    // Counted as they begin: a follow-up that should not run could outlast the wait below.
    let shutdowns = 0;
    manager.on('lifecycle-manager:shutdown-initiated', () => {
      shutdowns++;
    });
    first.start.reject(new Error('late start failed'));
    await starting[0];
    // Before the follow-up's timer turn: this shutdown stops `db-a` itself.
    await manager.stopAllComponents({ timeoutMS: testMS(20) });
    await sleep(30);
    expect(shutdowns).toBe(1);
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
    await waitFor(
      () => forceCalls >= 2 && manager.getStalledComponentNames().length === 0,
    );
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
      withinMS: testMS(2000),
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
  const { component: worker, start: workerStart } = pendingWorker(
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
    const stopping = manager.stopAllComponents({ timeoutMS: testMS(60) });
    // One press during the first shutdown.
    await slowStopEntered.promise;
    sendSignal(manager, 'SIGINT');
    expect((await stopping).code).toBe('shutdown_timeout');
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

test('stopping rollback leftovers does not retry a stop that failed on its own', async () => {
  const { logger, manager } = setup();
  const db = new Plain(logger, 'db');
  const { component: worker, start: workerStart } = pendingWorker(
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
  const stopInternal = componentStop.stopComponentInternal.bind(componentStop);
  let leftoverStops = 0;
  componentStop.stopComponentInternal = (name, ...rest) => {
    if (name === 'db') {
      leftoverStops++;
    }
    return stopInternal(name, ...rest);
  };
  await failStartupBeside(logger, manager, ['worker']);
  const { release } = claimReports();
  try {
    expect((await manager.startAllComponents()).success).toBe(false);
    expect(manager.getComponentStatus('db')?.state).toBe('running');
    // Its stop is now refused as `invalid_options` each time it is tried.
    Object.defineProperty(db, 'shutdownGracefulTimeoutMS', {
      value: Number.NaN,
    });
    leftoverStops = 0;
    workerStart.reject(new Error('late start failed'));
    await sleep(60);
    expect(leftoverStops).toBe(1);
  } finally {
    componentStop.stopComponentInternal = stopInternal;
    release();
    workerStart.resolve();
    idle.start.resolve();
    Object.defineProperty(db, 'shutdownGracefulTimeoutMS', { value: 1000 });
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('stopping rollback leftovers leaves the rest to a shutdown that began while it awaited a stop', async () => {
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
  const { component: worker, start: workerStart } = pendingWorker(
    logger,
    'worker',
    ['a'],
  );
  for (const component of [b, a, worker]) {
    await manager.registerComponent(component);
  }
  await failStartupBeside(logger, manager, ['worker']);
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

test('stopping rollback leftovers goes back to a component released while it awaited another stop', async () => {
  const { logger, manager } = setup();
  const dbA = new Plain(logger, 'db-a');
  const dbB = new Plain(logger, 'db-b');
  const dbAStop = deferred();
  const dbAStopEntered = deferred();
  dbA.stop = () => {
    dbAStopEntered.resolve();
    return dbAStop.promise;
  };
  const workerA = pendingWorker(logger, 'worker-a', ['db-a']);
  const workerB = pendingWorker(logger, 'worker-b', ['db-b']);
  for (const component of [dbA, dbB, workerA.component, workerB.component]) {
    await manager.registerComponent(component);
  }
  await failStartupBeside(logger, manager, ['worker-a', 'worker-b']);
  const { release } = claimReports();
  try {
    expect((await manager.startAllComponents()).success).toBe(false);
    workerA.start.reject(new Error('late start failed'));
    await dbAStopEntered.promise;
    // Released while the manager awaits `db-a`'s stop.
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
  Object.defineProperty(worker, 'optional', { value: true });
  Object.defineProperty(worker, 'shutdownGracefulTimeoutMS', { value: 60 });
  // Fails the startup with the late start's cleanup still stopping it.
  const failing = new Plain(logger, 'failing');
  const badConfig = new Error('bad config');
  failing.start = async (): Promise<void> => {
    workerStart.resolve();
    await waitFor(
      () => manager.getComponentStatus('worker')?.state === 'stopping',
    );
    throw badConfig;
  };
  Object.assign(worker, {
    onShutdownForce: (): void => {
      throw new Error('force failed');
    },
  });
  await manager.registerComponent(db);
  await manager.registerComponent(worker);
  await manager.registerComponent(failing);
  const { release } = claimReports();
  try {
    // That exact error: a wait that ran out in `start()` fails the startup too.
    const startup = await manager.startAllComponents();
    expect(startup.success).toBe(false);
    expect(startup.error).toBe(badConfig);
    await waitFor(() => manager.getStalledComponentNames().length > 0);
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

test('what a shutdown kept up for a stall is stopped once that stall recovers', async () => {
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
    await sleep(testMS(40));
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
      (
        await manager.stopAllComponents({
          timeoutMS: testMS(20),
          keepStuckDependencies: false,
        })
      ).code,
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
    await sleep(testMS(100));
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
  // Its own limit is off, so it cannot end the stop before the shutdown does.
  Object.defineProperty(app, 'shutdownGracefulTimeoutMS', { value: 0 });
  await manager.registerComponent(db);
  await manager.registerComponent(app);
  await manager.startAllComponents();
  const { release } = claimReports();
  try {
    expect(
      (await manager.stopAllComponents({ timeoutMS: testMS(70) })).code,
    ).toBe('shutdown_timeout');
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

test('stopping rollback leftovers yields to a restart whose stop phase ran while it awaited a stop', async () => {
  const { logger, manager } = setup();
  const a = new Plain(logger, 'a');
  const bad = new Plain(logger, 'bad', ['a']);
  const b = new Plain(logger, 'b');
  const worker = new Plain(logger, 'worker', ['a', 'bad', 'b']);
  const workerStart = deferred();
  const bStop = deferred();
  const bStopEntered = deferred();
  workerStart.promise.catch(() => {});
  worker.start = () => workerStart.promise;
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
  await failStartupBeside(logger, manager, ['worker']);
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
    await waitFor(() => !manager.isComponentRunning('b'));
    expect(manager.isComponentRunning('b')).toBe(false);
    expect(manager.isComponentRunning('a')).toBe(true);
  } finally {
    workerStart.resolve();
    bStop.resolve();
    await manager.stopAllComponents({ keepStuckDependencies: false });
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
    expect(
      (await manager.stopAllComponents({ timeoutMS: testMS(60) })).code,
    ).toBe('shutdown_timeout');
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
      withinMS: testMS(2000),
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
  const { component: worker, start: workerStart } = pendingWorker(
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
    const stopping = manager.stopAllComponents({ timeoutMS: testMS(60) });
    // One press during the first shutdown.
    await slowStopEntered.promise;
    sendSignal(manager, 'SIGINT');
    expect((await stopping).code).toBe('shutdown_timeout');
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
  const stuck = new Plain(logger, 'stuck', ['x', 'y']);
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
    expect(
      (
        await manager.stopComponent('y', {
          allowStopWithRunningDependents: true,
        })
      ).success,
    ).toBe(true);
    await sleep(60);
    expect(passes).toBe(1);
    expect(manager.isComponentRunning('x')).toBe(true);
  } finally {
    await manager.stopAllComponents({ keepStuckDependencies: false });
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
  const stuck = new Plain(logger, 'stuck', ['x', 'y']);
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
    expect(
      (
        await manager.stopComponent('y', {
          allowStopWithRunningDependents: true,
        })
      ).success,
    ).toBe(false);
    expect(manager.getStalledComponentNames().sort()).toEqual(['stuck', 'y']);
    await sleep(60);
    expect(passes).toBe(1);
    expect(manager.isComponentRunning('x')).toBe(true);
  } finally {
    await manager.stopAllComponents({ keepStuckDependencies: false });
    release();
    await logger.close();
  }
});

test('a stall that clears as the shutdown that kept its dependency up ends still has what it kept up stopped', async () => {
  const missed: number[] = [];
  for (let depth = 0; depth <= 20; depth++) {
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
    Object.defineProperty(app, 'shutdownGracefulTimeoutMS', { value: 12 });
    // Clears a few microtasks after the stall, while the pass ends and hands off its result.
    manager.on('component:stalled', () => {
      void (async () => {
        for (let turn = 0; turn < depth; turn++) {
          await Promise.resolve();
        }
        appStop.resolve();
      })();
    });
    await manager.registerComponent(db);
    await manager.registerComponent(app);
    await manager.startAllComponents();
    const { release } = claimReports();
    try {
      await manager.stopAllComponents({ timeoutMS: 300 });
      await waitUntilNothingRuns(manager);
      if (manager.isComponentRunning('db')) {
        missed.push(depth);
      }
    } finally {
      appStop.resolve();
      await manager.stopAllComponents();
      release();
      await logger.close();
    }
  }
  expect(missed).toEqual([]);
});

test('a later stall of another component that clears does not run a follow-up waiting on the first', async () => {
  const { logger, manager } = setup();
  const x = new Plain(logger, 'x');
  const y = new Plain(logger, 'y');
  const stuck = new Plain(logger, 'stuck', ['x', 'y']);
  const yStop = deferred();
  const fail = (): never => {
    throw new Error('stop failed');
  };
  stuck.stop = fail;
  Object.assign(stuck, { onShutdownForce: fail });
  y.stop = () => yStop.promise;
  Object.assign(y, { onShutdownForce: fail });
  Object.defineProperty(y, 'shutdownGracefulTimeoutMS', { value: 20 });
  let passes = 0;
  manager.on('lifecycle-manager:shutdown-initiated', () => {
    passes++;
  });
  const { release } = claimReports();
  try {
    for (const component of [x, y, stuck]) {
      await manager.registerComponent(component);
    }
    await manager.startAllComponents();
    await manager.stopAllComponents({ retryStalled: false });
    expect(manager.getStalledComponentNames()).toEqual(['stuck']);
    await manager.stopComponent('y', { allowStopWithRunningDependents: true });
    expect(manager.getStalledComponentNames().sort()).toEqual(['stuck', 'y']);
    yStop.resolve();
    await waitFor(() => manager.getStalledComponentNames().length === 1);
    await sleep(60);
    expect(manager.getStalledComponentNames()).toEqual(['stuck']);
    expect(passes).toBe(1);
    expect(manager.isComponentRunning('x')).toBe(true);
  } finally {
    yStop.resolve();
    await manager.stopAllComponents({ keepStuckDependencies: false });
    release();
    await logger.close();
  }
});

test('unregistering a later stall of another component does not run a follow-up waiting on the first', async () => {
  const { logger, manager } = setup();
  const x = new Plain(logger, 'x');
  const y = new Plain(logger, 'y');
  const stuck = new Plain(logger, 'stuck', ['x', 'y']);
  const fail = (): never => {
    throw new Error('stop failed');
  };
  for (const component of [y, stuck]) {
    component.stop = fail;
    Object.assign(component, { onShutdownForce: fail });
  }
  let passes = 0;
  manager.on('lifecycle-manager:shutdown-initiated', () => {
    passes++;
  });
  const { release } = claimReports();
  try {
    for (const component of [x, y, stuck]) {
      await manager.registerComponent(component);
    }
    await manager.startAllComponents();
    await manager.stopAllComponents({ retryStalled: false });
    expect(manager.getStalledComponentNames()).toEqual(['stuck']);
    expect(
      (
        await manager.stopComponent('y', {
          allowStopWithRunningDependents: true,
        })
      ).success,
    ).toBe(false);
    expect(
      (await manager.unregisterComponent('y', { stopIfRunning: false }))
        .success,
    ).toBe(true);
    await sleep(60);
    expect(passes).toBe(1);
    expect(manager.isComponentRunning('x')).toBe(true);
  } finally {
    await manager.stopAllComponents({ keepStuckDependencies: false });
    release();
    await logger.close();
  }
});

test('a stall retry that fails after its shutdown ran out of budget has unrelated components stopped, without another retry', async () => {
  const { logger, manager } = setup();
  const x = new Plain(logger, 'x');
  const y = new Plain(logger, 'y');
  const stuck = new Plain(logger, 'stuck');
  const retry = deferred();
  retry.promise.catch(() => {});
  let forces = 0;
  stuck.stop = () => Promise.reject(new Error('stop failed'));
  Object.assign(stuck, {
    onShutdownForce: (): Promise<void> | undefined => {
      forces++;
      if (forces === 1) {
        throw new Error('force failed');
      }
      // The retry outlasts the shutdown, and a third attempt would succeed.
      return forces === 2 ? retry.promise : undefined;
    },
  });
  let passes = 0;
  manager.on('lifecycle-manager:shutdown-initiated', () => {
    passes++;
  });
  const { release } = claimReports();
  try {
    for (const component of [x, y, stuck]) {
      await manager.registerComponent(component);
    }
    await manager.startAllComponents();
    await manager.stopComponent('stuck');
    expect(
      (await manager.stopAllComponents({ timeoutMS: testMS(60) })).code,
    ).toBe('shutdown_timeout');
    expect(forces).toBe(2);
    retry.reject(new Error('late retry failure'));
    await waitFor(
      () => manager.getComponentStatus('stuck')?.state === 'stalled',
    );
    await waitUntilNothingRuns(manager);
    expect(manager.getRunningComponentNames()).toEqual([]);
    await sleep(30);
    expect(passes).toBe(2);
    expect(forces).toBe(2);
  } finally {
    retry.resolve();
    await manager.stopAllComponents({ keepStuckDependencies: false });
    release();
    await logger.close();
  }
});

for (const settles of ['while the restart stops', 'after the restart']) {
  test(`a restart is not canceled by a follow-up whose stall clears ${settles}`, async () => {
    const { logger, manager } = setup();
    const x = new Plain(logger, 'x');
    const stuck = new Plain(logger, 'stuck', ['x']);
    const stuckStop = deferred();
    stuck.stop = () => stuckStop.promise;
    Object.assign(stuck, {
      onShutdownForce: (): void => {
        throw new Error('force failed');
      },
    });
    Object.defineProperty(stuck, 'shutdownGracefulTimeoutMS', { value: 20 });
    const xStopEntered = deferred();
    const xStop = deferred();
    for (const component of [x, stuck]) {
      await manager.registerComponent(component);
    }
    await manager.startAllComponents();
    const { release } = claimReports();
    try {
      // `stuck` stalls, which keeps `x` up.
      expect((await manager.stopAllComponents()).code).toBe('partial_state');
      expect(manager.isComponentRunning('x')).toBe(true);
      x.stop = () => {
        xStopEntered.resolve();
        return xStop.promise;
      };
      const restarting = manager.restartComponent('x', {
        stopOptions: { allowStopWithRunningDependents: true },
      });
      await xStopEntered.promise;
      if (settles === 'while the restart stops') {
        stuckStop.resolve();
        await waitFor(() => manager.getStalledComponentNames().length === 0);
        await sleep(20);
      }
      xStop.resolve();
      const result = await restarting;
      if (settles === 'after the restart') {
        stuckStop.resolve();
        await waitFor(() => manager.getStalledComponentNames().length === 0);
        await sleep(20);
      }
      expect(result.success).toBe(true);
      expect(manager.isComponentRunning('x')).toBe(true);
    } finally {
      stuckStop.resolve();
      xStop.resolve();
      await manager.stopAllComponents();
      release();
      await logger.close();
    }
  });
}

test('stopping rollback leftovers is not held back by a stall from before the startup', async () => {
  const { logger, manager } = setup();
  const db = new Plain(logger, 'db');
  const api = new Plain(logger, 'api', ['db']);
  const worker = new Plain(logger, 'worker', ['db']);
  const broken = new Plain(logger, 'broken', ['worker']);
  const fail = (): never => {
    throw new Error('deliberate failure');
  };
  api.stop = fail;
  Object.assign(api, { onShutdownForce: fail });
  broken.start = fail;
  const workerStop = deferred();
  worker.stop = () => workerStop.promise;
  Object.assign(worker, { onShutdownForce: fail });
  Object.defineProperty(worker, 'shutdownGracefulTimeoutMS', { value: 20 });
  await manager.registerComponent(db);
  await manager.registerComponent(api);
  const { release } = claimReports();
  try {
    await manager.startComponent('db');
    await manager.startComponent('api');
    expect((await manager.stopComponent('api')).success).toBe(false);
    await manager.stopComponent('db', { allowStopWithRunningDependents: true });
    await manager.registerComponent(worker);
    await manager.registerComponent(broken);
    await manager.startAllComponents({ ignoreStalledComponents: true });
    expect(manager.getStalledComponentNames().sort()).toEqual([
      'api',
      'worker',
    ]);
    expect(manager.isComponentRunning('db')).toBe(true);
    workerStop.resolve();
    await waitFor(() => !manager.isComponentRunning('db'));
    expect(manager.getRunningComponentNames()).toEqual([]);
    expect(manager.getStalledComponentNames()).toEqual(['api']);
  } finally {
    workerStop.resolve();
    await manager.stopAllComponents({ keepStuckDependencies: false });
    release();
    await logger.close();
  }
});

test('stopping rollback leftovers kept for a stall runs once that stall is unregistered', async () => {
  const { logger, manager } = setup();
  const db = new Plain(logger, 'db');
  const worker = new Plain(logger, 'worker', ['db']);
  const broken = new Plain(logger, 'broken', ['worker']);
  const fail = (): never => {
    throw new Error('deliberate failure');
  };
  broken.start = fail;
  worker.stop = fail;
  Object.assign(worker, { onShutdownForce: fail });
  let dbStops = 0;
  db.stop = (): Promise<void> => {
    dbStops++;
    return Promise.resolve();
  };
  for (const component of [db, worker, broken]) {
    await manager.registerComponent(component);
  }
  const { release } = claimReports();
  try {
    expect((await manager.startAllComponents()).code).toBe(
      'required_component_failed',
    );
    expect(manager.getStalledComponentNames()).toEqual(['worker']);
    expect(manager.isComponentRunning('db')).toBe(true);
    expect(dbStops).toBe(0);
    expect(
      (await manager.unregisterComponent('worker', { stopIfRunning: false }))
        .success,
    ).toBe(true);
    await waitFor(() => !manager.isComponentRunning('db'));
    expect(dbStops).toBe(1);
  } finally {
    await manager.stopAllComponents({ keepStuckDependencies: false });
    release();
    await logger.close();
  }
});

test('stopping rollback leftovers does not take a stop from a shutdown a stop getter began', async () => {
  const { logger, manager } = setup();
  const db = new Plain(logger, 'db');
  // Stalled before the startup, so its rollback does not keep `db` up for it. The
  // shutdown the getter begins does.
  const blocker = new Plain(logger, 'blocker', ['db']);
  const fail = (): never => {
    throw new Error('deliberate failure');
  };
  blocker.stop = fail;
  Object.assign(blocker, { onShutdownForce: fail });
  const { component: worker, start: workerStart } = pendingWorker(
    logger,
    'worker',
    ['db'],
  );
  let isArmed = false;
  let didBeginShutdown = false;
  Object.defineProperty(db, 'shutdownGracefulTimeoutMS', {
    get: (): number => {
      if (isArmed && !didBeginShutdown) {
        didBeginShutdown = true;
        void manager.stopAllComponents();
      }
      return 1000;
    },
  });
  let dbStops = 0;
  db.stop = (): Promise<void> => {
    dbStops++;
    return Promise.resolve();
  };
  for (const component of [db, blocker, worker]) {
    await manager.registerComponent(component);
  }
  const { release } = claimReports();
  try {
    await manager.startComponent('db');
    await manager.startComponent('blocker');
    expect((await manager.stopComponent('blocker')).success).toBe(false);
    await manager.stopComponent('db', { allowStopWithRunningDependents: true });
    await failStartupBeside(logger, manager, ['worker']);
    dbStops = 0;
    expect(
      (
        await manager.startAllComponents({
          keepStuckDependencies: false,
          ignoreStalledComponents: true,
        })
      ).success,
    ).toBe(false);
    expect(manager.getStalledComponentNames()).toEqual(['blocker']);
    expect(manager.isComponentRunning('db')).toBe(true);
    isArmed = true;
    workerStart.reject(new Error('late start failed'));
    await waitFor(() => didBeginShutdown);
    expect(didBeginShutdown).toBe(true);
    await sleep(30);
    expect(dbStops).toBe(0);
  } finally {
    isArmed = false;
    workerStart.resolve();
    await manager.stopAllComponents({ keepStuckDependencies: false });
    release();
    await logger.close();
  }
});

interface FollowUpMark {
  method: string;
  isFollowUp: boolean;
}

test('a follow-up shutdown carries the method of the shutdown it follows and says it is a follow-up', async () => {
  const { logger, manager } = setup();
  fakeSignals(manager);
  const db = new Plain(logger, 'db');
  const app = new Plain(logger, 'app', ['db']);
  const appStop = deferred();
  app.stop = () => appStop.promise;
  Object.assign(app, {
    onShutdownForce: (): void => {
      throw new Error('force failed');
    },
  });
  Object.defineProperty(app, 'shutdownGracefulTimeoutMS', { value: 20 });
  await manager.registerComponent(db);
  await manager.registerComponent(app);
  await manager.startAllComponents();
  const initiated: FollowUpMark[] = [];
  const completed: FollowUpMark[] = [];
  manager.on('lifecycle-manager:shutdown-initiated', (payload: unknown) => {
    const { method, isFollowUp } = payload as FollowUpMark;
    initiated.push({ method, isFollowUp });
  });
  manager.on('lifecycle-manager:shutdown-completed', (payload: unknown) => {
    const { method, isFollowUp } = payload as FollowUpMark;
    completed.push({ method, isFollowUp });
  });
  const { release } = claimReports();
  try {
    sendSignal(manager, 'SIGTERM');
    await waitFor(() => completed.length === 1);
    expect(manager.isComponentRunning('db')).toBe(true);
    appStop.resolve();
    await waitFor(() => completed.length === 2);
    const expected = [
      { method: 'SIGTERM', isFollowUp: false },
      { method: 'SIGTERM', isFollowUp: true },
    ];
    expect(initiated).toEqual(expected);
    expect(completed).toEqual(expected);
  } finally {
    appStop.resolve();
    await manager.stopAllComponents();
    release();
    await logger.close();
  }
});

test('superseded follow-ups put off for one bulk startup leave at most one startup-end waiter', async () => {
  const { logger, manager } = setup();
  const db = new Plain(logger, 'db');
  const workers = Array.from({ length: 6 }, (_, index) => {
    const worker = timedOutWorker(logger, `w${index}`, []);
    Object.defineProperty(worker.component, 'optional', { value: true });
    return worker;
  });
  const app = new Plain(logger, 'app', ['db']);
  const counts: number[] = [];
  app.start = async function (this: Plain): Promise<void> {
    for (const worker of workers) {
      await this.lifecycle.stopAllComponents({ timeoutMS: 200 });
      worker.start.reject(new Error('late failure'));
      await sleep(20);
      counts.push(coreOf(manager).state.startupEndWaiters.size);
    }
    throw new Error('bad config');
  };
  for (const component of [db, ...workers.map((w) => w.component), app]) {
    await manager.registerComponent(component);
  }
  const { release } = claimReports();
  try {
    await manager.startAllComponents();
    expect(counts.length).toBe(workers.length);
    expect(Math.max(...counts)).toBeLessThanOrEqual(1);
  } finally {
    for (const worker of workers) {
      worker.start.resolve();
    }
    await manager.stopAllComponents();
    release();
    await logger.close();
  }
});

test('an operator stop that fails during a shutdown does not set off a retry as it ends', async () => {
  const { logger, manager } = setup();
  const db = new Plain(logger, 'db');
  const app = new Plain(logger, 'app', ['db']);
  const appStop = deferred();
  let forces = 0;
  app.stop = async (): Promise<void> => {
    await appStop.promise;
    throw new Error('stop failed');
  };
  Object.assign(app, {
    onShutdownForce: (): void => {
      forces++;
      throw new Error('force failed');
    },
  });
  for (const component of [db, app]) {
    await manager.registerComponent(component);
  }
  await manager.startAllComponents();
  let passes = 0;
  manager.on('lifecycle-manager:shutdown-initiated', () => {
    passes++;
  });
  const { release } = claimReports();
  try {
    const operatorStop = manager.stopComponent('app');
    setTimeout(() => appStop.resolve(), 5);
    expect((await manager.stopAllComponents()).code).toBe('partial_state');
    await operatorStop;
    const forcesAfterPass = forces;
    await sleep(60);
    expect(passes).toBe(1);
    expect(forces).toBe(forcesAfterPass);
    expect(manager.isComponentRunning('db')).toBe(true);
  } finally {
    appStop.resolve();
    await manager.stopAllComponents({ keepStuckDependencies: false });
    release();
    await logger.close();
  }
});

test('the old start of a component whose name another has taken does not set off the follow-up waiting on that one', async () => {
  const { logger, manager } = setup();
  const { component: old, start } = timedOutWorker(logger, 'app', []);
  const replacement = new Plain(logger, 'app');
  let forces = 0;
  replacement.stop = () => Promise.reject(new Error('stop failed'));
  Object.assign(replacement, {
    onShutdownForce: (): Promise<void> => {
      forces++;
      return Promise.reject(new Error('force failed'));
    },
  });
  const { release } = claimReports();
  try {
    await manager.registerComponent(old);
    await manager.startComponent('app');
    expect((await manager.unregisterComponent('app')).success).toBe(true);
    await manager.registerComponent(replacement);
    await manager.startComponent('app');
    await manager.stopAllComponents();
    expect(manager.getComponentStatus('app')?.state).toBe('stalled');
    expect(forces).toBe(1);

    start.resolve();
    await sleep(50);
    expect(forces).toBe(1);
  } finally {
    release();
    await logger.close();
  }
});

test.each([
  { shouldKeep: false, running: '' },
  { shouldKeep: true, running: 'db' },
])(
  'a stall retry that outlasts its shutdown and fails again leaves "$running" up with keepStuckDependencies $shouldKeep',
  async ({ shouldKeep, running }) => {
    const { logger, manager } = setup({ keepStuckDependencies: shouldKeep });
    const app = new Plain(logger, 'app', ['db']);
    const retry = deferred();
    retry.promise.catch(() => {});
    let forces = 0;
    app.stop = () => Promise.reject(new Error('stop failed'));
    Object.assign(app, {
      onShutdownForce: (): Promise<void> => {
        forces++;
        return forces === 1
          ? Promise.reject(new Error('force failed'))
          : retry.promise;
      },
    });
    // Its own limit is off, so it cannot end the retry before the shutdown does.
    Object.defineProperty(app, 'shutdownForceTimeoutMS', { value: 0 });
    const { release } = claimReports();
    try {
      await manager.registerComponent(new Plain(logger, 'db'));
      await manager.registerComponent(app);
      await manager.startAllComponents();
      await manager.stopComponent('app');
      expect(
        (await manager.stopAllComponents({ timeoutMS: testMS(70) })).code,
      ).toBe('shutdown_timeout');
      await sleep(20);
      // Up while the retry runs, whatever the setting.
      expect(manager.getRunningComponentNames()).toEqual(['db']);

      retry.reject(new Error('late force failure'));
      if (shouldKeep) {
        await sleep(50);
      } else {
        await waitUntilNothingRuns(manager);
      }
      expect(manager.getRunningComponentNames().join()).toBe(running);
      expect(manager.getComponentStatus('app')?.state).toBe('stalled');
      // The follow-up does not retry the stall, so it cannot follow itself for good.
      expect(forces).toBe(2);
      // A shutdown someone requests does.
      await manager.stopAllComponents({ timeoutMS: testMS(70) });
      expect(forces).toBe(3);
    } finally {
      release();
      await logger.close();
    }
  },
);

// `app` depends on `db` and has stalled. Its next `onShutdownForce()` settles with
// `retry`, which outlasts the shutdown that calls it.
async function setupSlowRetry(sink = new RejectOnTimeoutSink()): Promise<{
  logger: Logger;
  manager: LifecycleManager;
  retry: ReturnType<typeof deferred<void>>;
  forces: () => number;
}> {
  const logger = new Logger({ sinks: [sink], callProcessExit: false });
  const manager = new LifecycleManager({
    logger,
    keepStuckDependencies: false,
  });
  const app = new Plain(logger, 'app', ['db']);
  const retry = deferred();
  retry.promise.catch(() => {});
  let forces = 0;
  app.stop = () => Promise.reject(new Error('stop failed'));
  Object.assign(app, {
    onShutdownForce: (): Promise<void> => {
      forces++;
      return forces === 1
        ? Promise.reject(new Error('force failed'))
        : retry.promise;
    },
  });
  // Its own limit is off, so it cannot end the retry before the shutdown does.
  Object.defineProperty(app, 'shutdownForceTimeoutMS', { value: 0 });
  await manager.registerComponent(new Plain(logger, 'db'));
  await manager.registerComponent(app);
  await manager.startAllComponents();
  await manager.stopComponent('app');
  return { logger, manager, retry, forces: () => forces };
}

test('a stall retry that fails between the deadline and the end of the pass has what it held up stopped', async () => {
  const { release } = claimReports();
  const sink = new RejectOnTimeoutSink();
  const { logger, manager, retry, forces } = await setupSlowRetry(sink);
  sink.onTimeout = () => retry.reject(new Error('late force failure'));
  try {
    expect(
      (await manager.stopAllComponents({ timeoutMS: testMS(70) })).code,
    ).toBe('shutdown_timeout');
    await waitUntilNothingRuns(manager);
    expect(manager.getRunningComponentNames()).toEqual([]);
    expect(forces()).toBe(2);
  } finally {
    await cleanUp(logger, release, async () => {
      retry.resolve();
      await manager.stopAllComponents({ keepStuckDependencies: false });
    });
  }
});

test('a component that first stalls after another one’s slow retry failed still gets its own retry', async () => {
  const { release } = claimReports();
  const { logger, manager, retry, forces } = await setupSlowRetry();
  const worker = new Plain(logger, 'worker');
  const workerStop = deferred();
  workerStop.promise.catch(() => {});
  let workerForces = 0;
  worker.stop = () => workerStop.promise;
  // Its own limit is off, so it cannot end the stop before the shutdown does.
  Object.defineProperty(worker, 'shutdownGracefulTimeoutMS', { value: 0 });
  Object.assign(worker, {
    onShutdownForce: (): Promise<void> => {
      workerForces++;
      return workerForces === 1
        ? Promise.reject(new Error('force failed'))
        : Promise.resolve();
    },
  });
  let workerStopping: Promise<unknown> | undefined;
  try {
    await manager.registerComponent(worker);
    await manager.startComponent('worker');
    workerStopping = manager.stopComponent('worker');
    await manager.stopAllComponents({ timeoutMS: testMS(70) });
    retry.reject(new Error('late force failure'));
    await waitFor(() => !manager.isComponentRunning('db'));
    expect(manager.isComponentRunning('db')).toBe(false);

    workerStop.reject(new Error('stop failed'));
    await workerStopping;
    await waitFor(
      () => manager.getComponentStatus('worker')?.state === 'stopped',
    );
    expect(workerForces).toBe(2);
    expect(forces()).toBe(2);
  } finally {
    await cleanUp(logger, release, async () => {
      retry.resolve();
      workerStop.resolve();
      await workerStopping;
      await manager.stopAllComponents({ keepStuckDependencies: false });
    });
  }
});

// `app` depends on `db` and has stalled, with its first force attempt failed. Later ones
// are `force(attempt)`'s. The stop of `worker` stays pending until `workerStop` settles.
async function setupStallBesidePendingStop(options: {
  force: (attempt: number) => Promise<void>;
  workerDependencies?: string[];
  shouldKeep?: boolean;
  shutdownWarningTimeoutMS?: number;
}): Promise<{
  logger: Logger;
  manager: LifecycleManager;
  finishWorkerStop: () => Promise<void>;
  forces: () => number;
  appStatesAtDatabaseStop: (string | undefined)[];
}> {
  const { logger, manager } = setup({
    keepStuckDependencies: options.shouldKeep ?? false,
    shutdownWarningTimeoutMS: options.shutdownWarningTimeoutMS ?? -1,
  });
  const db = new Plain(logger, 'db');
  const app = new Plain(logger, 'app', ['db']);
  const worker = new Plain(logger, 'worker', options.workerDependencies);
  const workerStop = deferred();
  const appStatesAtDatabaseStop: (string | undefined)[] = [];
  let forces = 0;
  db.stop = () => {
    appStatesAtDatabaseStop.push(manager.getComponentStatus('app')?.state);
    return Promise.resolve();
  };
  app.stop = () => Promise.reject(new Error('stop failed'));
  worker.stop = () => workerStop.promise;
  // Its own limit is off, so it cannot end the stop before the shutdown does.
  Object.defineProperty(worker, 'shutdownGracefulTimeoutMS', { value: 0 });
  Object.assign(app, {
    onShutdownForce: (): Promise<void> => {
      forces++;
      return forces === 1
        ? Promise.reject(new Error('force failed'))
        : options.force(forces);
    },
  });
  // Its own limit is off, so it cannot end the retry before the shutdown does.
  Object.defineProperty(app, 'shutdownForceTimeoutMS', { value: 0 });
  for (const component of [db, app, worker]) {
    await manager.registerComponent(component);
  }
  await manager.startAllComponents();
  await manager.stopComponent('app');
  const workerStopping = manager.stopComponent('worker');
  return {
    logger,
    manager,
    finishWorkerStop: async () => {
      workerStop.resolve();
      await workerStopping;
    },
    forces: () => forces,
    appStatesAtDatabaseStop,
  };
}

function countCompletedFollowUps(manager: LifecycleManager): () => number {
  let count = 0;
  manager.on('lifecycle-manager:shutdown-completed', (data) => {
    count += (data as { isFollowUp: boolean }).isFollowUp ? 1 : 0;
  });
  return () => count;
}

test('a follow-up keeps up what a newer retry of a stall still uses after an earlier retry failed', async () => {
  const { release } = claimReports();
  const retries = [deferred(), deferred()];
  const { logger, manager, finishWorkerStop, forces, appStatesAtDatabaseStop } =
    await setupStallBesidePendingStop({
      force: (attempt) => retries[attempt - 2].promise,
      workerDependencies: ['db'],
    });
  const followUps = countCompletedFollowUps(manager);
  try {
    await manager.stopAllComponents({ timeoutMS: testMS(70) });
    retries[0].reject(new Error('late force failure'));
    await sleep(50);
    // Still up for the stop of `worker`, so there is nothing to follow up on yet.
    expect(followUps()).toBe(0);
    expect(manager.getRunningComponentNames()).toContain('db');
    await manager.stopAllComponents({ timeoutMS: testMS(70) });
    expect(forces()).toBe(3);

    await finishWorkerStop();
    await waitFor(() => followUps() === 1);
    expect(followUps()).toBe(1);
    expect(manager.getComponentStatus('app')?.state).toBe('force-stopping');
    expect(appStatesAtDatabaseStop).toEqual([]);

    retries[1].reject(new Error('late force failure'));
    await waitUntilNothingRuns(manager);
    expect(appStatesAtDatabaseStop).toEqual(['stalled']);
    expect(forces()).toBe(3);
  } finally {
    await cleanUp(logger, release, async () => {
      for (const retry of retries) {
        retry.resolve();
      }
      await finishWorkerStop();
      // Both retries are used: `force` has no other to give.
      await manager.stopAllComponents({
        keepStuckDependencies: false,
        retryStalled: false,
      });
    });
  }
});

test.each([
  { shouldKeep: true, isRetryStalled: true },
  { shouldKeep: true, isRetryStalled: false },
  { shouldKeep: false, isRetryStalled: true },
  { shouldKeep: false, isRetryStalled: false },
])(
  'what a stall retry still running uses is neither warned nor stopped, even in the order a dependency cycle falls back to (keepStuckDependencies: $shouldKeep, retryStalled: $isRetryStalled)',
  async ({ shouldKeep, isRetryStalled }) => {
    const { release } = claimReports();
    const { logger, manager } = setup({
      keepStuckDependencies: shouldKeep,
      shutdownWarningTimeoutMS: 50,
    });
    const app = new Plain(logger, 'app', ['db']);
    const database = new Plain(logger, 'db');
    const left = new Plain(logger, 'left');
    const right = new Plain(logger, 'right');
    const retry = deferred();
    retry.promise.catch(() => {});
    const calls: string[] = [];
    const record = (hook: string): void => {
      calls.push(`${hook} while ${manager.getComponentStatus('app')?.state}`);
    };
    let forces = 0;
    app.stop = () => Promise.reject(new Error('stop failed'));
    Object.assign(app, {
      onShutdownForce: (): Promise<void> => {
        forces++;
        return forces === 1
          ? Promise.reject(new Error('force failed'))
          : retry.promise;
      },
    });
    // Its own limit is off, so it cannot end the retry before the shutdown does.
    Object.defineProperty(app, 'shutdownForceTimeoutMS', { value: 0 });
    database.stop = () => {
      record('stopped');
      return Promise.resolve();
    };
    try {
      // `app` first, so that reverse registration order reaches `db` before it.
      for (const component of [app, database, left, right]) {
        await manager.registerComponent(component);
      }
      await manager.startComponent('db');
      await manager.startComponent('app');
      await manager.stopComponent('app');
      await manager.stopAllComponents({ timeoutMS: testMS(70) });
      expect(forces).toBe(2);
      expect(manager.getComponentStatus('app')?.state).toBe('force-stopping');

      Object.assign(database, {
        onShutdownWarning: (): void => record('warned'),
      });
      left.getDependencies = () => ['right'];
      right.getDependencies = () => ['left'];
      await manager.stopAllComponents({
        timeoutMS: testMS(70),
        retryStalled: isRetryStalled,
      });
      expect(calls).toEqual([]);
      expect(manager.isComponentRunning('db')).toBe(true);

      retry.reject(new Error('late force failure'));
      if (shouldKeep) {
        await sleep(50);
        expect(calls).toEqual([]);
      } else {
        await waitUntilNothingRuns(manager);
        expect(calls).toEqual([
          'warned while stalled',
          'stopped while stalled',
        ]);
      }
      expect(forces).toBe(2);
    } finally {
      await cleanUp(logger, release, async () => {
        retry.resolve();
        await manager.stopAllComponents({ keepStuckDependencies: false });
      });
    }
  },
);

test('what a stall retry uses is warned once and stopped after that retry finishes within a later shutdown', async () => {
  const { release } = claimReports();
  const { logger, manager, retry, forces } = await setupSlowRetry();
  const database = manager.getComponentInstance('db');
  const calls: string[] = [];
  Object.assign(database as object, {
    onShutdownWarning: (): void => {
      calls.push(`warned while ${manager.getComponentStatus('app')?.state}`);
    },
    stop: (): Promise<void> => {
      calls.push(`stopped while ${manager.getComponentStatus('app')?.state}`);
      return Promise.resolve();
    },
  });
  let stopping: Promise<ShutdownResult> | undefined;
  try {
    // No time for `db`: only the retry of `app` begins.
    await manager.stopAllComponents({ timeoutMS: testMS(70) });
    expect(manager.getComponentStatus('app')?.state).toBe('force-stopping');
    calls.length = 0;
    stopping = manager.stopAllComponents();
    await sleep(50);
    expect(calls).toEqual([]);
    retry.resolve();
    expect((await stopping).success).toBe(true);
    expect(calls).toEqual(['warned while stopped', 'stopped while stopped']);
    expect(forces()).toBe(2);
  } finally {
    await cleanUp(logger, release, async () => {
      retry.resolve();
      await stopping;
      await manager.stopAllComponents({ keepStuckDependencies: false });
    });
  }
});

test.each([{ isRetryStalled: true }, { isRetryStalled: false }])(
  'what a forced start of a stall uses is warned with everything else (retryStalled: $isRetryStalled)',
  async ({ isRetryStalled }) => {
    const { release } = claimReports();
    const { logger, manager } = await setupSlowRetry();
    const app = manager.getComponentInstance('app') as Plain;
    const start = deferred();
    let warnings = 0;
    Object.assign(manager.getComponentInstance('db') as object, {
      onShutdownWarning: (): void => {
        warnings++;
      },
    });
    app.start = () => start.promise;
    app.stop = () => Promise.resolve();
    let starting: Promise<unknown> | undefined;
    let stopping: Promise<unknown> | undefined;
    try {
      starting = manager.startComponent('app', { forceStalled: true });
      stopping = manager.stopAllComponents({
        retryStalled: isRetryStalled,
      });
      await waitFor(() => warnings > 0);
      expect(warnings).toBe(1);
      expect(manager.getComponentStatus('app')?.state).toBe('starting');
      start.resolve();
      await starting;
      await stopping;
      await waitUntilNothingRuns(manager);
      expect(manager.getRunningComponentNames()).toEqual([]);
      expect(warnings).toBe(1);
    } finally {
      await cleanUp(logger, release, async () => {
        start.resolve();
        await starting;
        await stopping;
        await manager.stopAllComponents({ keepStuckDependencies: false });
      });
    }
  },
);

test('a stall retry that fails while a follow-up runs is not retried by it', async () => {
  const { release } = claimReports();
  const retry = deferred();
  const { logger, manager, finishWorkerStop, forces } =
    await setupStallBesidePendingStop({ force: () => retry.promise });
  let hasFollowUpBegun = false;
  manager.on('lifecycle-manager:shutdown-initiated', (data) => {
    hasFollowUpBegun ||= (data as { isFollowUp: boolean }).isFollowUp;
  });
  const followUps = countCompletedFollowUps(manager);
  try {
    await manager.stopAllComponents({ timeoutMS: 1000 });
    await finishWorkerStop();
    await waitFor(() => hasFollowUpBegun);
    await sleep(20);
    expect(followUps()).toBe(0);
    retry.reject(new Error('late force failure'));
    await waitUntilNothingRuns(manager);
    await waitFor(() => followUps() === 1);
    expect(manager.getRunningComponentNames()).toEqual([]);
    expect(forces()).toBe(2);
  } finally {
    await cleanUp(logger, release, async () => {
      retry.resolve();
      await finishWorkerStop();
      // The follow-up may still be running: a shutdown requested meanwhile is refused.
      // Not done in time, the check that failed is still what the test reports.
      await waitUntilNothingRuns(manager).catch(() => {});
      await manager.stopAllComponents({ keepStuckDependencies: false });
    });
  }
});

test.each([{ shouldKeep: true }, { shouldKeep: false }])(
  'a follow-up other work wakes does not retry a stall whose retry failed within its shutdown (keepStuckDependencies: $shouldKeep)',
  async ({ shouldKeep }) => {
    const { release } = claimReports();
    const { logger, manager, finishWorkerStop, forces } =
      await setupStallBesidePendingStop({
        force: () => Promise.reject(new Error('force failed')),
        shouldKeep,
      });
    const followUps = countCompletedFollowUps(manager);
    try {
      await manager.stopAllComponents({ timeoutMS: testMS(70) });
      expect(forces()).toBe(2);
      const before = followUps();
      await finishWorkerStop();
      // Without `keepStuckDependencies`, only that stall is left: nothing to follow up on.
      await (shouldKeep ? waitFor(() => followUps() > before) : sleep(50));
      expect(followUps()).toBe(before + (shouldKeep ? 1 : 0));
      expect(forces()).toBe(2);
      expect(manager.isComponentRunning('db')).toBe(shouldKeep);

      await manager.stopAllComponents({ timeoutMS: testMS(70) });
      expect(forces()).toBe(3);
    } finally {
      await cleanUp(logger, release, async () => {
        await finishWorkerStop();
        await manager.stopAllComponents({ keepStuckDependencies: false });
      });
    }
  },
);

test('a stall retry that fails within its shutdown sets off no follow-up', async () => {
  const { release } = claimReports();
  const { logger, manager, finishWorkerStop, forces } =
    await setupStallBesidePendingStop({
      force: () => Promise.reject(new Error('force failed')),
    });
  const followUps = countCompletedFollowUps(manager);
  try {
    await finishWorkerStop();
    await manager.stopAllComponents();
    expect(manager.getRunningComponentNames()).toEqual([]);
    await sleep(50);
    expect(followUps()).toBe(0);
    expect(forces()).toBe(2);
  } finally {
    await cleanUp(logger, release, async () => {
      await finishWorkerStop();
      await manager.stopAllComponents({ keepStuckDependencies: false });
    });
  }
});

test.each([
  { shouldKeep: false, running: '', expectedFollowUps: 1 },
  { shouldKeep: true, running: 'db', expectedFollowUps: 0 },
])(
  'a stall retry that blocks past the deadline and fails has what it held up stopped only without keepStuckDependencies ($shouldKeep)',
  async ({ shouldKeep, running, expectedFollowUps }) => {
    const { release } = claimReports();
    const { logger, manager, finishWorkerStop, forces } =
      await setupStallBesidePendingStop({
        force: () => {
          // Blocks the event loop, so the deadline's timer cannot run.
          Bun.sleepSync(testMS(100));
          return Promise.reject(new Error('late force failure'));
        },
        shouldKeep,
      });
    const followUps = countCompletedFollowUps(manager);
    try {
      await finishWorkerStop();
      expect(
        (await manager.stopAllComponents({ timeoutMS: testMS(70) })).code,
      ).toBe('shutdown_timeout');
      await (shouldKeep ? sleep(50) : waitFor(() => followUps() === 1));
      expect(followUps()).toBe(expectedFollowUps);
      expect(manager.getRunningComponentNames().join()).toBe(running);
      expect(forces()).toBe(2);
    } finally {
      await cleanUp(logger, release, async () => {
        await finishWorkerStop();
        // No other retry: each one blocks.
        await manager.stopAllComponents({
          keepStuckDependencies: false,
          retryStalled: false,
        });
      });
    }
  },
);

test('a stall retry that uses up the budget and fails has unrelated components stopped and its dependencies kept up', async () => {
  const { release } = claimReports();
  const { logger, manager } = setup();
  const app = new Plain(logger, 'app', ['db']);
  let forces = 0;
  app.stop = () => Promise.reject(new Error('stop failed'));
  Object.assign(app, {
    onShutdownForce: (): void => {
      forces++;
      if (forces > 1) {
        // Blocks the event loop, so the deadline's timer cannot run.
        Bun.sleepSync(testMS(100));
      }
      throw new Error('force failed');
    },
  });
  for (const component of [
    new Plain(logger, 'other'),
    new Plain(logger, 'db'),
    app,
  ]) {
    await manager.registerComponent(component);
  }
  const followUps = countCompletedFollowUps(manager);
  try {
    await manager.startAllComponents();
    await manager.stopComponent('app');
    expect(
      (await manager.stopAllComponents({ timeoutMS: testMS(70) })).code,
    ).toBe('shutdown_timeout');
    await waitFor(() => followUps() === 1);
    await sleep(30);
    expect(manager.getRunningComponentNames()).toEqual(['db']);
    expect(followUps()).toBe(1);
    expect(forces).toBe(2);
  } finally {
    await manager.stopAllComponents({ keepStuckDependencies: false });
    release();
    await logger.close();
  }
});

test('a stall retry that outlasts its shutdown and fails leaves another stall its own retry', async () => {
  const { release } = claimReports();
  const { logger, manager } = setup();
  const second = new Plain(logger, 'second', ['db']);
  const first = new Plain(logger, 'first');
  const retry = deferred();
  retry.promise.catch(() => {});
  const forces = { first: 0, second: 0 };
  first.stop = () => Promise.reject(new Error('stop failed'));
  second.stop = () => Promise.reject(new Error('stop failed'));
  Object.assign(first, {
    onShutdownForce: (): Promise<void> =>
      ++forces.first === 1
        ? Promise.reject(new Error('force failed'))
        : retry.promise,
  });
  // Its own limit is off, so it cannot end the retry before the shutdown does.
  Object.defineProperty(first, 'shutdownForceTimeoutMS', { value: 0 });
  Object.assign(second, {
    onShutdownForce: (): Promise<void> =>
      ++forces.second === 1
        ? Promise.reject(new Error('force failed'))
        : Promise.resolve(),
  });
  for (const component of [new Plain(logger, 'db'), second, first]) {
    await manager.registerComponent(component);
  }
  try {
    await manager.startAllComponents();
    await manager.stopComponent('first');
    await manager.stopComponent('second');
    await manager.stopAllComponents({ timeoutMS: testMS(70) });
    expect(forces).toEqual({ first: 2, second: 1 });
    retry.reject(new Error('late force failure'));
    await waitUntilNothingRuns(manager);
    expect(manager.getRunningComponentNames()).toEqual([]);
    expect(manager.getComponentStatus('second')?.state).toBe('stopped');
    expect(forces).toEqual({ first: 2, second: 2 });
  } finally {
    retry.resolve();
    await manager.stopAllComponents({ keepStuckDependencies: false });
    release();
    await logger.close();
  }
});

test('a shutdown that a force handler getter begins at the last check of a follow-up runs in its place', async () => {
  const { release } = claimReports();
  const { logger, manager } = setup();
  const app = new Plain(logger, 'app');
  const { shutdownEscalation } = coreOf(manager);
  let isLastCheck = false;
  let requested: Promise<unknown> | undefined;
  app.stop = () => Promise.reject(new Error('stop failed'));
  Object.defineProperty(app, 'onShutdownForce', {
    get: () => {
      if (isLastCheck) {
        requested ??= manager.stopAllComponents();
      }
      return (): void => {
        // Blocks the event loop, so the deadline's timer cannot run.
        Bun.sleepSync(testMS(150));
        throw new Error('force failed');
      };
    },
  });
  await manager.registerComponent(app);
  await manager.startAllComponents();
  let active = 0;
  let mostActive = 0;
  manager.on('lifecycle-manager:shutdown-initiated', () => {
    mostActive = Math.max(mostActive, ++active);
  });
  manager.on('lifecycle-manager:shutdown-completed', () => {
    active--;
  });
  try {
    await manager.stopAllComponents({ timeoutMS: testMS(100) });
    // Runs between the follow-up's two checks.
    shutdownEscalation.normalizeRepeatedShutdownRequestStateArmedStatus =
      () => {
        isLastCheck = true;
        return false;
      };
    await waitFor(() => requested !== undefined);
    expect(requested).toBeDefined();
    await requested;
    await waitFor(() => active === 0);
    expect(mostActive).toBe(1);
  } finally {
    Reflect.deleteProperty(
      shutdownEscalation,
      'normalizeRepeatedShutdownRequestStateArmedStatus',
    );
    release();
    await logger.close();
  }
});

test('a component that stalls as it uses up the budget has unrelated components stopped', async () => {
  const { release } = claimReports();
  const { logger, manager } = setup({
    shutdownOptions: { retryStalled: false },
  });
  const app = new Plain(logger, 'app', ['db']);
  app.stop = () => Promise.reject(new Error('stop failed'));
  Object.assign(app, {
    onShutdownForce: (): void => {
      // Blocks the event loop, so the deadline's timer cannot run.
      Bun.sleepSync(testMS(100));
      throw new Error('force failed');
    },
  });
  for (const component of [
    new Plain(logger, 'other'),
    new Plain(logger, 'db'),
    app,
  ]) {
    await manager.registerComponent(component);
  }
  const followUps = countCompletedFollowUps(manager);
  try {
    await manager.startAllComponents();
    expect(
      (await manager.stopAllComponents({ timeoutMS: testMS(70) })).code,
    ).toBe('shutdown_timeout');
    await waitFor(() => followUps() === 1);
    await sleep(30);
    expect(manager.getRunningComponentNames()).toEqual(['db']);
    expect(followUps()).toBe(1);
  } finally {
    await manager.stopAllComponents({ keepStuckDependencies: false });
    release();
    await logger.close();
  }
});

test('a failed stall retry has what a pending start uses stopped under allowStopWithPendingStarts', async () => {
  const { release } = claimReports();
  const { logger, manager } = setup({
    shutdownOptions: {
      keepStuckDependencies: false,
      allowStopWithPendingStarts: true,
    },
  });
  const app = new Plain(logger, 'app');
  const { component: worker, start } = pendingWorker(logger, 'worker', ['db']);
  let forces = 0;
  app.stop = () => Promise.reject(new Error('stop failed'));
  Object.assign(app, {
    onShutdownForce: (): void => {
      forces++;
      if (forces > 1) {
        // Blocks the event loop, so the deadline's timer cannot run.
        Bun.sleepSync(testMS(100));
      }
      throw new Error('force failed');
    },
  });
  for (const component of [new Plain(logger, 'db'), app, worker]) {
    await manager.registerComponent(component);
  }
  try {
    await manager.startComponent('db');
    await manager.startComponent('app');
    await manager.stopComponent('app');
    void manager.startComponent('worker');
    await sleep(5);
    expect(
      (await manager.stopAllComponents({ timeoutMS: testMS(70) })).code,
    ).toBe('shutdown_timeout');
    expect(manager.isComponentRunning('db')).toBe(true);
    await waitUntilNothingRuns(manager);
    expect(manager.getRunningComponentNames()).toEqual([]);
  } finally {
    start.resolve();
    await manager.stopAllComponents();
    release();
    await logger.close();
  }
});

test('a follow-up that finds nothing left to stop at its last check is dropped', async () => {
  const { release } = claimReports();
  const { logger, manager } = setup();
  const db = new Plain(logger, 'db');
  const worker = new Plain(logger, 'worker', ['db']);
  const workerStop = deferred();
  worker.stop = () => workerStop.promise;
  await manager.registerComponent(db);
  await manager.registerComponent(worker);
  await manager.startAllComponents();
  const { shutdownPass, shutdownEscalation } = coreOf(manager);
  const runner = shutdownPass as unknown as { pendingFollowUp: unknown };
  let calls = 0;
  try {
    await manager.stopAllComponents({ timeoutMS: testMS(100) });
    expect(runner.pendingFollowUp).not.toBeNull();
    // Runs between the follow-up's two checks. It can log, and a log sink is caller
    // code, which can have `db` report that it stopped by itself.
    shutdownEscalation.normalizeRepeatedShutdownRequestStateArmedStatus =
      () => {
        calls++;
        (
          db as unknown as { reportUnexpectedStop: () => boolean }
        ).reportUnexpectedStop();
        return false;
      };
    workerStop.resolve();
    await waitFor(() => calls > 0);
    await sleep(10);
    expect(calls).toBe(1);
    expect(manager.getRunningComponentNames()).toEqual([]);
    expect(runner.pendingFollowUp).toBeNull();
  } finally {
    Reflect.deleteProperty(
      shutdownEscalation,
      'normalizeRepeatedShutdownRequestStateArmedStatus',
    );
    workerStop.resolve();
    await manager.stopAllComponents();
    release();
    await logger.close();
  }
});

test('a failed stall retry sets off no follow-up when all that is left up is still stopping', async () => {
  const { release } = claimReports();
  const { logger, manager, finishWorkerStop } =
    await setupStallBesidePendingStop({
      force: () => Promise.reject(new Error('force failed')),
    });
  let followUps = 0;
  manager.on('lifecycle-manager:shutdown-initiated', (data) => {
    followUps += (data as { isFollowUp: boolean }).isFollowUp ? 1 : 0;
  });
  try {
    expect(
      (await manager.stopAllComponents({ timeoutMS: testMS(70) })).code,
    ).toBe('shutdown_timeout');
    expect(manager.isComponentRunning('db')).toBe(false);
    await sleep(50);
    expect(followUps).toBe(0);
  } finally {
    await finishWorkerStop();
    release();
    await logger.close();
  }
});

test('a follow-up does not warn again what its shutdown warned, but a requested shutdown does', async () => {
  const { release } = claimReports();
  const { logger, manager, finishWorkerStop } =
    await setupStallBesidePendingStop({
      force: () => Promise.reject(new Error('force failed')),
      workerDependencies: ['db'],
      shutdownWarningTimeoutMS: testMS(100),
    });
  let warnings = 0;
  Object.assign(manager.getComponentInstance('db') as object, {
    onShutdownWarning: (): void => {
      warnings++;
    },
  });
  try {
    await manager.stopAllComponents({ timeoutMS: testMS(100) });
    expect(warnings).toBe(1);
    await manager.stopAllComponents({ timeoutMS: testMS(100) });
    expect(warnings).toBe(2);
    await finishWorkerStop();
    await waitUntilNothingRuns(manager);
    expect(manager.getRunningComponentNames()).toEqual([]);
    expect(warnings).toBe(2);
  } finally {
    await cleanUp(logger, release, async () => {
      await finishWorkerStop();
      await manager.stopAllComponents({ keepStuckDependencies: false });
    });
  }
});

test('a restart refused before its stop began does not cancel the follow-up', async () => {
  const { logger, manager } = setup();
  const x = new Plain(logger, 'x');
  const stuck = new Plain(logger, 'stuck', ['x']);
  const stuckStop = deferred();
  stuck.stop = () => stuckStop.promise;
  Object.assign(stuck, {
    onShutdownForce: (): void => {
      throw new Error('force failed');
    },
  });
  Object.defineProperty(stuck, 'shutdownGracefulTimeoutMS', { value: 20 });
  for (const component of [x, stuck]) {
    await manager.registerComponent(component);
  }
  await manager.startAllComponents();
  const { release } = claimReports();
  try {
    expect((await manager.stopAllComponents()).code).toBe('partial_state');
    expect(manager.isComponentRunning('x')).toBe(true);
    // Its stop is refused as it reads its timeout, before it takes the component.
    Object.defineProperty(x, 'shutdownGracefulTimeoutMS', {
      value: Number.NaN,
      configurable: true,
    });
    expect(
      (
        await manager.restartComponent('x', {
          stopOptions: { allowStopWithRunningDependents: true },
        })
      ).success,
    ).toBe(false);
    expect(manager.isComponentRunning('x')).toBe(true);
    Object.defineProperty(x, 'shutdownGracefulTimeoutMS', {
      value: 1000,
      configurable: true,
    });
    stuckStop.resolve();
    await waitUntilNothingRuns(manager);
    expect(manager.getRunningComponentNames()).toEqual([]);
  } finally {
    stuckStop.resolve();
    await manager.stopAllComponents();
    release();
    await logger.close();
  }
});

test('stopping rollback leftovers reads no getter of a component a dependent still holds', async () => {
  const { logger, manager } = setup();
  const db = new Plain(logger, 'db');
  const first = pendingWorker(logger, 'first', ['db']);
  const second = pendingWorker(logger, 'second', ['db']);
  let reads = 0;
  Object.defineProperty(db, 'shutdownGracefulTimeoutMS', {
    get: (): number => {
      reads++;
      return 1000;
    },
  });
  for (const component of [db, first.component, second.component]) {
    await manager.registerComponent(component);
  }
  await failStartupBeside(logger, manager, ['first', 'second']);
  const { release } = claimReports();
  try {
    expect((await manager.startAllComponents()).success).toBe(false);
    expect(manager.isComponentRunning('db')).toBe(true);
    reads = 0;
    // The manager looks again, and finds `db` still held for `second`.
    first.start.reject(new Error('late start failed'));
    await sleep(30);
    expect(manager.isComponentRunning('db')).toBe(true);
    expect(reads).toBe(0);
  } finally {
    first.start.resolve();
    second.start.resolve();
    await manager.stopAllComponents();
    release();
    await logger.close();
  }
});

for (const shouldWait of [false, true]) {
  test(`a shutdown that runs out of budget before it stops anything is followed at once beside a given-up start (waitForAbandonedStarts: ${shouldWait})`, async () => {
    const { logger, manager } = setup({
      shutdownWarningTimeoutMS: 60,
      shutdownOptions: { keepStuckDependencies: false },
    });
    const db = new Plain(logger, 'db');
    // Outlasts the budget in every pass that has only the caller's.
    db.onShutdownWarning = () => new Promise<void>(() => {});
    const { component: worker, start } = timedOutWorker(logger, 'worker', [
      'db',
    ]);
    await manager.registerComponent(db);
    await manager.registerComponent(worker);
    try {
      await manager.startComponent('db');
      await manager.startComponent('worker');
      expect(
        (
          await manager.stopAllComponents({
            timeoutMS: 10,
            waitForAbandonedStarts: shouldWait,
          })
        ).code,
      ).toBe('shutdown_timeout');
      await waitUntilNothingRuns(manager);
      expect(manager.getRunningComponentNames()).toEqual([]);
    } finally {
      start.resolve();
      await manager.stopAllComponents();
      await logger.close();
    }
  });
}

test('a follow-up does not wait for an abandoned start its shutdown would have waited for', async () => {
  const { logger, manager } = setup({
    shutdownOptions: { keepStuckDependencies: false },
  });
  const db = new Plain(logger, 'db');
  const { component: worker, start } = timedOutWorker(logger, 'worker', ['db']);
  // Gives up after the shutdown has timed out, so the follow-up is what meets it.
  Object.defineProperty(worker, 'startupTimeoutMS', { value: testMS(140) });
  await manager.registerComponent(db);
  await manager.registerComponent(worker);
  const codes: (string | undefined)[] = [];
  manager.on(
    'lifecycle-manager:shutdown-completed',
    (result: { code?: string }) => {
      codes.push(result.code);
    },
  );
  try {
    await manager.startComponent('db');
    void manager.startComponent('worker');
    await manager.stopAllComponents({
      timeoutMS: testMS(70),
      waitForAbandonedStarts: true,
    });
    await waitUntilNothingRuns(manager);
    await sleep(20);
    expect(manager.getRunningComponentNames()).toEqual([]);
    expect(codes).toEqual(['shutdown_timeout', 'cleanup_incomplete']);
  } finally {
    start.resolve();
    await manager.stopAllComponents();
    await logger.close();
  }
});

for (const didStop of [false, true]) {
  test(`a follow-up that ran out of a full budget is followed at once only if it stopped something (${didStop})`, async () => {
    const { logger, manager } = setup();
    const { component: worker, start } = timedOutWorker(logger, 'worker', []);
    await manager.registerComponent(new Plain(logger, 'db'));
    await manager.registerComponent(worker);
    try {
      await manager.startComponent('db');
      await manager.startComponent('worker');
      const { shutdownPass, state } = coreOf(manager);
      const runner = shutdownPass as unknown as {
        createPass: (
          options: object,
          isRequestToStayDown: boolean,
          isFollowUp: boolean,
        ) => { stopOrder: string[] };
        armFollowUpShutdown: (...args: unknown[]) => void;
      };
      const pass = runner.createPass(
        { timeoutMS: 30_000, keepStuckDependencies: true, retryStalled: true },
        true,
        true,
      );
      if (didStop) {
        pass.stopOrder.push('other');
      }
      // As the pass ends at its deadline.
      runner.armFollowUpShutdown(
        'manual',
        pass,
        state.settledWorkCount,
        0,
        true,
      );
      await sleep(30);
      expect(manager.isComponentRunning('db')).toBe(!didStop);
    } finally {
      start.resolve();
      await manager.stopAllComponents();
      await logger.close();
    }
  });
}
