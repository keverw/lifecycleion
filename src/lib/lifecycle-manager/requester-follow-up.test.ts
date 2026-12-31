import { expect, test } from 'bun:test';
import { testMS } from '../internal/time-test-utils';
import { sleep } from '../sleep';
import { Logger } from '../logger';
import { ArraySink } from '../logger/sinks/array';
import { LifecycleManager } from './lifecycle-manager';
import { claimReports, deferred, Plain, setup } from './test-helpers';

// Polls until nothing is running, so a loaded runner gets time for the follow-up
// shutdown to finish rather than a fixed wait.
async function waitUntilNothingRuns(manager: LifecycleManager): Promise<void> {
  for (
    let waited = 0;
    manager.getRunningComponentNames().length > 0 && waited < 2000;
    waited += 10
  ) {
    await sleep(10);
  }
}

// A component that asks for a shutdown from its own `start()` or `stop()` keeps its
// dependencies up while that pass runs. Once it has settled, a follow-up pass stops them.

test('dependencies a requesting start kept up are stopped once it settles', async () => {
  const { logger, manager } = setup();
  const db = new Plain(logger, 'db');
  const app = new Plain(logger, 'app', ['db']);
  let innerResult: { code?: string } | undefined;
  app.start = async function (this: Plain): Promise<void> {
    innerResult = await this.lifecycle.stopAllComponents();
    throw new Error('bad config');
  };
  await manager.registerComponent(db);
  await manager.registerComponent(app);
  const { release } = claimReports();
  try {
    const result = await manager.startAllComponents();
    expect(result.success).toBe(false);
    // The requested pass left `db` up for `app`.
    expect(innerResult?.code).toBe('cleanup_incomplete');
    await sleep(20);
    expect(manager.getComponentStatus('db')?.state).toBe('stopped');
    expect(manager.getRunningComponentNames()).toEqual([]);
  } finally {
    release();
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('dependencies a requesting stop kept up are stopped once it settles', async () => {
  const { logger, manager } = setup();
  const db = new Plain(logger, 'db');
  const app = new Plain(logger, 'app', ['db']);
  let request: Promise<unknown> | undefined;
  app.stop = async function (this: Plain): Promise<void> {
    request = this.lifecycle.stopAllComponents();
    await request;
  };
  await manager.registerComponent(db);
  await manager.registerComponent(app);
  await manager.startAllComponents();
  try {
    await manager.stopComponent('app');
    await request;
    await sleep(20);
    expect(manager.getComponentStatus('app')?.state).toBe('stopped');
    expect(manager.getComponentStatus('db')?.state).toBe('stopped');
  } finally {
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('no follow-up stops a component started after the requested pass ended', async () => {
  const { logger, manager } = setup();
  const db = new Plain(logger, 'db');
  const app = new Plain(logger, 'app', ['db']);
  const other = new Plain(logger, 'other');
  const passEnded = deferred();
  const appDone = deferred();
  app.start = async function (this: Plain): Promise<void> {
    await this.lifecycle.stopAllComponents();
    passEnded.resolve();
    // Something else is started before this start settles.
    await appDone.promise;
    throw new Error('bad config');
  };
  for (const component of [db, app, other]) {
    await manager.registerComponent(component);
  }
  await manager.startComponent('db');
  const { release } = claimReports();
  try {
    const appStarting = manager.startComponent('app');
    await passEnded.promise;
    await manager.startComponent('other');
    appDone.resolve();
    await appStarting;
    await sleep(20);
    expect(manager.getComponentStatus('other')?.state).toBe('running');
    expect(manager.getComponentStatus('db')?.state).toBe('running');
  } finally {
    release();
    appDone.resolve();
    await manager.stopAllComponents();
    await logger.close();
  }
});

for (const how of ['startAllComponents', 'startComponent'] as const) {
  test(`dependencies a requesting start kept up are stopped once it returns normally (${how})`, async () => {
    const { logger, manager } = setup();
    const db = new Plain(logger, 'db');
    const app = new Plain(logger, 'app', ['db']);
    app.start = async function (this: Plain): Promise<void> {
      await this.lifecycle.stopAllComponents();
    };
    await manager.registerComponent(db);
    await manager.registerComponent(app);
    const { release } = claimReports();
    try {
      if (how === 'startAllComponents') {
        await manager.startAllComponents();
      } else {
        await manager.startComponent('db');
        await manager.startComponent('app');
      }
      await sleep(20);
      expect(manager.getComponentStatus('db')?.state).toBe('stopped');
      expect(manager.getRunningComponentNames()).toEqual([]);
    } finally {
      release();
      await manager.stopAllComponents();
      await logger.close();
    }
  });
}

test('no follow-up interrupts a start begun after the requested pass ended and still pending', async () => {
  const { logger, manager } = setup();
  const db = new Plain(logger, 'db');
  const app = new Plain(logger, 'app', ['db']);
  const other = new Plain(logger, 'other');
  const appDone = deferred();
  app.start = async function (this: Plain): Promise<void> {
    await this.lifecycle.stopAllComponents();
    await appDone.promise;
    throw new Error('bad config');
  };
  const otherStart = deferred();
  other.start = () => otherStart.promise;
  for (const component of [db, app, other]) {
    await manager.registerComponent(component);
  }
  await manager.startComponent('db');
  const { release } = claimReports();
  try {
    const appStarting = manager.startComponent('app');
    await sleep(testMS(20));
    const otherStarting = manager.startComponent('other');
    await sleep(testMS(5));
    appDone.resolve();
    await appStarting;
    await sleep(testMS(20));
    otherStart.resolve();
    const otherResult = await otherStarting;
    expect(otherResult.success).toBe(true);
    expect(manager.getComponentStatus('other')?.state).toBe('running');
  } finally {
    release();
    appDone.resolve();
    otherStart.resolve();
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('no follow-up stops a component started after the pass a requesting stop asked for', async () => {
  const { logger, manager } = setup();
  const db = new Plain(logger, 'db');
  const app = new Plain(logger, 'app', ['db']);
  const other = new Plain(logger, 'other');
  const appStop = deferred();
  app.stop = async function (this: Plain): Promise<void> {
    await this.lifecycle.stopAllComponents();
    await appStop.promise;
  };
  for (const component of [db, app, other]) {
    await manager.registerComponent(component);
  }
  await manager.startComponent('db');
  await manager.startComponent('app');
  try {
    const appStopping = manager.stopComponent('app');
    await sleep(20);
    await manager.startComponent('other');
    appStop.resolve();
    await appStopping;
    await sleep(20);
    expect(manager.getComponentStatus('other')?.state).toBe('running');
  } finally {
    appStop.resolve();
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('the follow-up stops what a requesting start used once the manager gives up on it without keepStuckDependencies', async () => {
  const { logger, manager } = setup({
    shutdownOptions: { keepStuckDependencies: false },
  });
  const db = new Plain(logger, 'db');
  const app = new Plain(logger, 'app', ['db']);
  Object.defineProperty(app, 'startupTimeoutMS', { value: 30 });
  // Its late start is its own to clean up: the manager's settlement ends at the timeout,
  // with `start()` still running.
  Object.defineProperty(app, 'ownsLateStartCleanup', { value: true });
  const rawDone = deferred();
  let dbStateWhileRunning: string | undefined;
  app.start = async function (this: Plain): Promise<void> {
    await this.lifecycle.stopAllComponents();
    // Times out here, with `start()` still running.
    await rawDone.promise;
    dbStateWhileRunning = manager.getComponentStatus('db')?.state;
    throw new Error('bad config');
  };
  await manager.registerComponent(db);
  await manager.registerComponent(app);
  await manager.startComponent('db');
  const { release } = claimReports();
  try {
    await manager.startComponent('app');
    await sleep(60);
    rawDone.resolve();
    await sleep(40);
    expect(dbStateWhileRunning).toBe('stopped');
    expect(manager.getComponentStatus('db')?.state).toBe('stopped');
  } finally {
    release();
    rawDone.resolve();
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a log sink that asks for a shutdown on the follow-up line finds it already running', async () => {
  // Filled in once the logger it takes exists; the sink reads it.
  const created: { manager?: LifecycleManager } = {};
  const sinkRequests: Promise<{ code?: string }>[] = [];
  const sink = new ArraySink();
  const write = sink.write.bind(sink);
  sink.write = (entry) => {
    if (entry.message.includes('shutdown kept up for work still running')) {
      const request = created.manager?.stopAllComponents();
      if (request) {
        sinkRequests.push(request);
      }
    }
    return write(entry);
  };
  const logger = new Logger({ sinks: [sink], callProcessExit: false });
  const manager = new LifecycleManager({
    logger,
    shutdownWarningTimeoutMS: -1,
  });
  created.manager = manager;
  const db = new Plain(logger, 'db');
  const app = new Plain(logger, 'app', ['db']);
  app.start = async function (this: Plain): Promise<void> {
    await this.lifecycle.stopAllComponents();
    throw new Error('bad config');
  };
  await manager.registerComponent(db);
  await manager.registerComponent(app);
  const { release } = claimReports();
  try {
    await manager.startAllComponents();
    await sleep(20);
    expect(sinkRequests.length).toBe(1);
    expect((await sinkRequests[0]).code).toBe('already_in_progress');
    expect(manager.getComponentStatus('db')?.state).toBe('stopped');
  } finally {
    release();
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a follow-up retries a requester left stalled with nothing else running', async () => {
  const { logger, manager } = setup();
  const app = new Plain(logger, 'app');
  app.stop = async function (this: Plain): Promise<void> {
    await this.lifecycle.stopAllComponents();
    throw new Error('stop failed');
  };
  app.onShutdownForce = (): void => {
    app.forceCalls++;
    if (app.forceCalls === 1) {
      throw new Error('force failed');
    }
  };
  await manager.registerComponent(app);
  await manager.startComponent('app');
  const { release } = claimReports();
  try {
    await manager.stopComponent('app');
    await sleep(40);
    expect(app.forceCalls).toBe(2);
    expect(manager.getComponentStatus('app')?.state).toBe('stopped');
  } finally {
    release();
    await manager.stopAllComponents();
    await logger.close();
  }
});

for (const refused of [
  'a missing component',
  'the requester already starting',
] as const) {
  test(`a start refused after the requested pass ended does not cancel the follow-up (${refused})`, async () => {
    const { logger, manager } = setup();
    const db = new Plain(logger, 'db');
    const app = new Plain(logger, 'app', ['db']);
    const appDone = deferred();
    app.start = async function (this: Plain): Promise<void> {
      await this.lifecycle.stopAllComponents();
      await appDone.promise;
      throw new Error('bad config');
    };
    await manager.registerComponent(db);
    await manager.registerComponent(app);
    await manager.startComponent('db');
    const { release } = claimReports();
    try {
      const appStarting = manager.startComponent('app');
      await sleep(20);
      const name = refused === 'a missing component' ? 'missing' : 'app';
      const refusal = await manager.startComponent(name);
      expect(refusal.success).toBe(false);
      appDone.resolve();
      await appStarting;
      await sleep(20);
      expect(manager.getComponentStatus('db')?.state).toBe('stopped');
    } finally {
      release();
      appDone.resolve();
      await manager.stopAllComponents();
      await logger.close();
    }
  });
}

// `app`'s stop asks for a shutdown without awaiting it and settles a few microtasks
// later: swept, so it settles before and after the pass's last look at what it kept up.
for (let depth = 0; depth <= 60; depth += 3) {
  test(`dependencies a requesting stop kept up are stopped when it settles as the pass ends (${depth} microtasks)`, async () => {
    const { logger, manager } = setup();
    const db = new Plain(logger, 'db');
    const app = new Plain(logger, 'app', ['db']);
    app.stop = function (this: Plain): Promise<void> {
      void this.lifecycle.stopAllComponents();
      return new Promise((resolve) => {
        let left = depth;
        const step = (): void => {
          if (left-- <= 0) {
            resolve();
          } else {
            queueMicrotask(step);
          }
        };
        step();
      });
    };
    await manager.registerComponent(db);
    await manager.registerComponent(app);
    await manager.startAllComponents();
    try {
      await manager.stopComponent('app');
      await sleep(30);
      expect(manager.getComponentStatus('app')?.state).toBe('stopped');
      expect(manager.getComponentStatus('db')?.state).toBe('stopped');
    } finally {
      await manager.stopAllComponents();
      await logger.close();
    }
  });
}

test('no follow-up runs once the requested pass itself stopped what a requesting stop kept up', async () => {
  const { logger, manager } = setup();
  // A stall from before: its first forced stop fails, a second would succeed.
  const broken = new Plain(logger, 'broken');
  broken.stop = (): Promise<void> => Promise.reject(new Error('stop failed'));
  broken.onShutdownForce = (): void => {
    broken.forceCalls++;
    if (broken.forceCalls === 1) {
      throw new Error('force failed');
    }
  };
  const db = new Plain(logger, 'db');
  const app = new Plain(logger, 'app', ['db']);
  const appGate = deferred();
  app.stop = function (this: Plain): Promise<void> {
    void this.lifecycle.stopAllComponents({
      retryStalled: false,
      timeoutMS: 400,
    });
    return appGate.promise;
  };
  // Unrelated, and still starting as the pass waits.
  const other = new Plain(logger, 'other');
  const otherStart = deferred();
  otherStart.promise.catch(() => {});
  other.start = () => otherStart.promise;
  for (const component of [broken, db, app, other]) {
    await manager.registerComponent(component);
  }
  await manager.startComponent('broken');
  await manager.startComponent('db');
  await manager.startComponent('app');
  const { release } = claimReports();
  let passes = 0;
  manager.on('lifecycle-manager:shutdown-initiated', () => {
    passes++;
  });
  try {
    await manager.stopComponent('broken');
    expect(manager.getComponentStatus('broken')?.state).toBe('stalled');
    expect(broken.forceCalls).toBe(1);
    const otherStarting = manager.startComponent('other');
    const appStopping = manager.stopComponent('app');
    await sleep(20);
    // Released while the pass waits on `other`, which it then stops `db` for.
    appGate.resolve();
    await sleep(30);
    const dbState = manager.getComponentStatus('db')?.state;
    otherStart.reject(new Error('start failed'));
    await otherStarting;
    await appStopping;
    await sleep(40);
    expect(dbState).toBe('stopped');
    expect(passes).toBe(1);
    // Left as the caller asked.
    expect(broken.forceCalls).toBe(1);
    expect(manager.getComponentStatus('broken')?.state).toBe('stalled');
  } finally {
    release();
    appGate.resolve();
    otherStart.resolve();
    await manager.stopAllComponents();
    await logger.close();
  }
});

for (const via of ['startAllComponents', 'restartAllComponents'] as const) {
  for (const from of ['handle', 'manager'] as const) {
    for (const isAwaited of [true, false]) {
      test(`a shutdown a stop requests during a startup rollback leaves nothing running (${via}, ${from}, ${isAwaited ? 'awaited' : 'not awaited'})`, async () => {
        const { logger, manager } = setup();
        const db = new Plain(logger, 'db');
        const app = new Plain(logger, 'app', ['db']);
        const broken = new Plain(logger, 'broken', ['app']);
        let shouldFail = via === 'startAllComponents';
        broken.start = (): Promise<void> => {
          if (shouldFail) {
            isRollingBack = true;
            return Promise.reject(new Error('bad config'));
          }
          return Promise.resolve();
        };
        let request: Promise<unknown> | undefined;
        let isRollingBack = false;
        app.stop = async function (this: Plain): Promise<void> {
          if (!isRollingBack) {
            return;
          }
          request =
            from === 'handle'
              ? this.lifecycle.stopAllComponents()
              : manager.stopAllComponents();
          if (isAwaited) {
            await request;
          }
        };
        for (const component of [db, app, broken]) {
          await manager.registerComponent(component);
        }
        const { release } = claimReports();
        try {
          if (via === 'restartAllComponents') {
            await manager.startAllComponents();
            shouldFail = true;
          }
          const result =
            via === 'startAllComponents'
              ? await manager.startAllComponents()
              : await manager.restartAllComponents();
          expect(result.success).toBe(false);
          expect(request).toBeDefined();
          await request;
          await waitUntilNothingRuns(manager);
          expect(manager.getRunningComponentNames()).toEqual([]);
        } finally {
          release();
          isRollingBack = false;
          await manager.stopAllComponents();
          await logger.close();
        }
      });
    }
  }
}

for (const outcome of ['resolves', 'rejects'] as const) {
  test(`dependencies a shutdown kept up for a start that outlasted it are stopped once that start ${outcome}`, async () => {
    const { logger, manager } = setup();
    const db = new Plain(logger, 'db');
    const worker = new Plain(logger, 'worker', ['db']);
    const workerStart = deferred();
    workerStart.promise.catch(() => {});
    worker.start = () => workerStart.promise;
    await manager.registerComponent(db);
    await manager.registerComponent(worker);
    await manager.startComponent('db');
    const { release } = claimReports();
    try {
      const workerStarting = manager.startComponent('worker');
      await sleep(30);
      const result = await manager.stopAllComponents({ timeoutMS: 200 });
      expect(result.code).toBe('shutdown_timeout');
      expect(manager.getComponentStatus('db')?.state).toBe('running');
      if (outcome === 'resolves') {
        workerStart.resolve();
      } else {
        workerStart.reject(new Error('late start failed'));
      }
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
}

test('no follow-up stops a component started after a shutdown kept dependencies up for a start that outlasted it', async () => {
  const { logger, manager } = setup();
  const db = new Plain(logger, 'db');
  const worker = new Plain(logger, 'worker', ['db']);
  const other = new Plain(logger, 'other');
  const workerStart = deferred();
  workerStart.promise.catch(() => {});
  worker.start = () => workerStart.promise;
  for (const component of [db, worker, other]) {
    await manager.registerComponent(component);
  }
  await manager.startComponent('db');
  const { release } = claimReports();
  try {
    const workerStarting = manager.startComponent('worker');
    await sleep(30);
    await manager.stopAllComponents({ timeoutMS: 20 });
    await manager.startComponent('other');
    workerStart.reject(new Error('late start failed'));
    await workerStarting;
    await sleep(30);
    expect(manager.getComponentStatus('other')?.state).toBe('running');
    expect(manager.getComponentStatus('db')?.state).toBe('running');
  } finally {
    release();
    workerStart.resolve();
    await manager.stopAllComponents();
    await logger.close();
  }
});
