import { expect, test } from 'bun:test';
import type { LifecycleManagerOptions, ShutdownResult } from './types';
import { raceSentinel } from '../internal/race-sentinel-test-utils';
import { testMS } from '../internal/time-test-utils';
import { sleep } from '../sleep';
import { deferred, Plain, setup } from './test-helpers';

// `x` depends on `db`; `x`'s stop fails and it has no force handler, so it stalls.
function stallingPlain(
  ...args: ConstructorParameters<typeof Plain>
): Plain & { failStop: (error: Error) => void } {
  const component = new Plain(...args);
  const stop = deferred();
  component.stop = () => stop.promise;
  Object.defineProperty(component, 'onShutdownForce', {
    value: undefined,
    writable: true,
  });
  return Object.assign(component, { failStop: stop.reject });
}

async function setupStalledDependent(
  options: Partial<LifecycleManagerOptions> = {},
): Promise<
  ReturnType<typeof setup> & {
    warnings: string[];
    cleanup: () => Promise<void>;
  }
> {
  const context = setup(options);
  const { logger, manager } = context;
  const warnings: string[] = [];
  const db = new Plain(logger, 'db');
  const unrelated = new Plain(logger, 'unrelated');
  const x = stallingPlain(logger, 'x', ['db']);
  for (const component of [db, unrelated, x]) {
    component.onShutdownWarning = () => {
      warnings.push(component.getName());
    };
  }
  await manager.registerComponent(db);
  await manager.registerComponent(unrelated);
  await manager.registerComponent(x);
  await manager.startAllComponents();
  const stopping = manager.stopComponent('x');
  x.failStop(new Error('stop failed'));
  await stopping;
  expect(manager.getComponentStatus('x')?.state).toBe('stalled');
  return {
    ...context,
    warnings,
    cleanup: async () => {
      await manager.unregisterComponent('x', { forceStop: true });
      await manager.stopAllComponents();
      await logger.close();
    },
  };
}

test('dependencies a held stall keeps up are not sent the shutdown warning', async () => {
  const { manager, warnings, cleanup } = await setupStalledDependent({
    shutdownWarningTimeoutMS: testMS(100),
  });
  try {
    const result = await manager.stopAllComponents({ retryStalled: false });
    expect(result.reason).toBe('Stalled: x; Not attempted: db');
    expect(manager.isComponentRunning('db')).toBe(true);
    expect(warnings).toEqual(['unrelated']);
  } finally {
    await cleanup();
  }
});

test('a stall recorded by an in-flight stop before the pass reaches it keeps only its dependencies up', async () => {
  const { logger, manager } = setup();
  const later = new Plain(logger, 'later');
  const db = new Plain(logger, 'db');
  const x = stallingPlain(logger, 'x', ['db']);
  const first = new Plain(logger, 'first');
  await manager.registerComponent(later);
  await manager.registerComponent(db);
  await manager.registerComponent(x);
  await manager.registerComponent(first);
  await manager.startAllComponents();
  // In flight as the pass begins, and stalled by the time its loop reaches `x`.
  const individual = manager.stopComponent('x');
  first.stop = async () => {
    x.failStop(new Error('stop failed'));
    await individual;
  };
  try {
    const result = await manager.stopAllComponents({ retryStalled: false });
    expect(result.success).toBe(false);
    expect(result.stalledComponents.map((stall) => stall.name)).toEqual(['x']);
    expect(result.reason).toBe('Stalled: x; Not attempted: db');
    expect(manager.isComponentRunning('db')).toBe(true);
    expect(manager.isComponentRunning('later')).toBe(false);
    expect(manager.getComponentStatus('first')?.state).toBe('stopped');
  } finally {
    await individual;
    await manager.unregisterComponent('x', { forceStop: true });
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('an individual stop or restart refuses while a dependent is stalled', async () => {
  const { manager, cleanup } = await setupStalledDependent();
  try {
    const stopped = await manager.stopComponent('db');
    expect(stopped.success).toBe(false);
    expect(stopped.code).toBe('has_running_dependents');
    expect(stopped.reason).toContain('stalled dependents: x');
    expect(manager.isComponentRunning('db')).toBe(true);

    const restarted = await manager.restartComponent('db');
    expect(restarted.success).toBe(false);
    expect(restarted.code).toBe('has_running_dependents');
    expect(manager.isComponentRunning('db')).toBe(true);

    const unregistered = await manager.unregisterComponent('db');
    expect(unregistered.success).toBe(false);
    expect(unregistered.code).toBe('component_running');
    expect(manager.isComponentRunning('db')).toBe(true);

    const forced = await manager.stopComponent('db', {
      allowStopWithRunningDependents: true,
    });
    expect(forced.success).toBe(true);
  } finally {
    await cleanup();
  }
});

test('an isComponentRunning() override does not hide a running dependent from a stop', async () => {
  const { logger, manager } = setup();
  await manager.registerComponent(new Plain(logger, 'db'));
  await manager.registerComponent(new Plain(logger, 'api', ['db']));
  await manager.startAllComponents();
  Object.defineProperty(manager, 'isComponentRunning', {
    configurable: true,
    value: (): boolean => false,
  });
  try {
    const result = await manager.stopComponent('db');
    expect(result.code).toBe('has_running_dependents');
    expect(result.reason).toContain('running dependents: api');
  } finally {
    Reflect.deleteProperty(manager, 'isComponentRunning');
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a stall a retry attempted nothing for, cleared after its dependency was skipped, releases that dependency', async () => {
  const { logger, manager } = setup();
  const later = new Plain(logger, 'later');
  const db = new Plain(logger, 'db');
  const x = new Plain(logger, 'x', ['db']);
  const xStop = deferred();
  x.stop = () => xStop.promise;
  Object.defineProperty(x, 'onShutdownForce', {
    value: undefined,
    writable: true,
  });
  Object.assign(x, { shutdownGracefulTimeoutMS: 5 });
  await manager.registerComponent(later);
  await manager.registerComponent(db);
  await manager.registerComponent(x);
  await manager.startAllComponents();
  // Timed out with its `stop()` still pending: stalled, until that stop finishes late.
  await manager.stopComponent('x');
  expect(manager.getComponentStatus('x')?.state).toBe('stalled');

  const order: string[] = [];
  db.stop = () => {
    order.push('db');
    return Promise.resolve();
  };
  // Checked below: a check that failed inside `stop()` would only fail that stop.
  let stateInLaterStop: string | undefined;
  // Reached after `db` was skipped for the held stall: the stall clears here, so only
  // the pass's second look at `db` can stop it.
  later.stop = async () => {
    order.push('later');
    xStop.resolve();
    await sleep(0);
    stateInLaterStop = manager.getComponentStatus('x')?.state;
  };

  try {
    // `retryStalled` retries `x`, which has no force handler: nothing attempted, so the
    // stall holds its dependencies up, under `keepStuckDependencies`.
    const result = await manager.stopAllComponents();
    expect(stateInLaterStop).toBe('stopped');
    expect(order).toEqual(['later', 'db']);
    expect(result.success).toBe(true);
    expect(manager.getComponentStatus('db')?.state).toBe('stopped');
  } finally {
    xStop.resolve();
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('retryStalled retries a concurrent stop that stalls during the pass before stopping its dependencies', async () => {
  const { logger, manager } = setup();
  const db = new Plain(logger, 'db');
  const worker = new Plain(logger, 'worker', ['db']);
  const stop = deferred();
  const order: string[] = [];
  let forceAttempts = 0;
  worker.stop = () => stop.promise;
  worker.onShutdownForce = () => {
    forceAttempts++;
    if (forceAttempts === 1) {
      throw new Error('force failed');
    }
    order.push('worker');
  };
  db.stop = () => {
    order.push('db');
    return Promise.resolve();
  };
  await manager.registerComponent(db);
  await manager.registerComponent(worker);
  await manager.startAllComponents();
  try {
    const concurrent = manager.stopComponent('worker');
    const shutdown = manager.stopAllComponents({
      timeoutMS: 2000,
      retryStalled: true,
      keepStuckDependencies: false,
    });
    await sleep(10);
    stop.reject(new Error('stop failed'));
    expect((await concurrent).success).toBe(false);
    const result = await shutdown;
    expect(result.success).toBe(true);
    expect(forceAttempts).toBe(2);
    expect(order).toEqual(['worker', 'db']);
    expect([...result.stoppedComponents].sort()).toEqual(['db', 'worker']);
  } finally {
    stop.resolve();
    await manager.stopAllComponents();
    await logger.close();
  }
});

// When the carried-over automatic stop stalls, relative to the second pass: before the
// loop reaches the worker, after the loop has passed it, or once the pass began before
// that stop had even entered.
for (const timing of ['before-visit', 'after-visit', 'before-entry'] as const) {
  test(`retryStalled retries an automatic stop carried over from an expired pass (${timing})`, async () => {
    const { logger, manager } = setup();
    const db = new Plain(logger, 'db');
    const worker = new Plain(logger, 'worker', ['db']);
    // Unrelated, started once the first pass is over, and stopped before the worker.
    const other = new Plain(logger, 'other');
    const start = deferred();
    const stop = deferred();
    const stopEntered = deferred();
    let forceAttempts = 0;
    const order: string[] = [];
    db.stop = () => {
      order.push('db');
      return Promise.resolve();
    };
    worker.start = () => start.promise;
    worker.stop = () => {
      stopEntered.resolve();
      return stop.promise;
    };
    worker.onShutdownForce = () => {
      forceAttempts++;
      if (forceAttempts === 1) {
        throw new Error('force failed');
      }
      order.push('worker');
    };
    Object.defineProperty(worker, 'startupTimeoutMS', { value: 0 });
    const stalled = new Promise<void>((resolve) => {
      manager.on('component:stalled', () => resolve());
    });
    if (timing === 'after-visit') {
      // The worker's automatic stop stalls two turns after `other` has stopped: the
      // loop has passed the worker, still stopping, and is waiting at its join - even
      // if it yielded a turn between candidates before reaching the worker.
      manager.on('component:stopped', ({ name }: { name: string }) => {
        if (name === 'other') {
          setTimeout(() => {
            setTimeout(() => stop.reject(new Error('stop failed')), 0);
          }, 0);
        }
      });
    } else {
      // The worker's automatic stop stalls while the pass is stopping `other`.
      other.stop = async () => {
        await stopEntered.promise;
        stop.reject(new Error('stop failed'));
        await stalled;
      };
    }
    await manager.registerComponent(db);
    await manager.registerComponent(worker);
    await manager.registerComponent(other);
    await manager.startComponent('db');
    const starting = manager.startComponent('worker');
    const secondOptions = {
      timeoutMS: 2000,
      retryStalled: true,
      keepStuckDependencies: false,
    };
    try {
      let second: Promise<ShutdownResult>;
      const first = manager.stopAllComponents({ timeoutMS: 50 });
      if (timing === 'before-entry') {
        // The first pass expires with the start still pending. The second begins as
        // the start comes up, before the stop the manager owes it has entered.
        expect((await first).code).toBe('shutdown_timeout');
        await manager.startComponent('other');
        const begun = deferred<{ result: Promise<ShutdownResult> }>();
        manager.on('component:started', ({ name }: { name: string }) => {
          if (name === 'worker') {
            begun.resolve({ result: manager.stopAllComponents(secondOptions) });
          }
        });
        start.resolve();
        second = (await begun.promise).result;
      } else {
        // The start fulfills under the first pass, which expires while the stop the
        // manager runs on it is still in its graceful phase.
        start.resolve();
        await stopEntered.promise;
        expect((await first).code).toBe('shutdown_timeout');
        expect(manager.getComponentStatus('worker')?.state).toBe('stopping');
        await manager.startComponent('other');
        second = manager.stopAllComponents(secondOptions);
      }
      const result = await second;
      expect(result.success).toBe(true);
      expect(forceAttempts).toBe(2);
      expect(order).toEqual(['worker', 'db']);
      expect([...result.stoppedComponents].sort()).toEqual([
        'db',
        'other',
        'worker',
      ]);
    } finally {
      start.resolve();
      stop.resolve();
      await starting;
      await manager.stopAllComponents();
      await logger.close();
    }
  });
}

test('retryStalled retries the automatic stop of a start still pending as the pass began', async () => {
  const { logger, manager } = setup();
  const db = new Plain(logger, 'db');
  const worker = new Plain(logger, 'worker', ['db']);
  const start = deferred();
  let forceAttempts = 0;
  const order: string[] = [];
  db.stop = () => {
    order.push('db');
    return Promise.resolve();
  };
  worker.start = () => start.promise;
  worker.stop = () => Promise.reject(new Error('stop failed'));
  worker.onShutdownForce = () => {
    forceAttempts++;
    if (forceAttempts === 1) {
      throw new Error('force failed');
    }
    order.push('worker');
  };
  Object.defineProperty(worker, 'startupTimeoutMS', { value: 0 });
  await manager.registerComponent(db);
  await manager.registerComponent(worker);
  await manager.startComponent('db');
  const starting = manager.startComponent('worker');
  try {
    const shutdown = manager.stopAllComponents({
      timeoutMS: 2000,
      retryStalled: true,
      keepStuckDependencies: false,
    });
    start.resolve();
    const result = await shutdown;
    expect(result.success).toBe(true);
    expect(forceAttempts).toBe(2);
    expect(order).toEqual(['worker', 'db']);
  } finally {
    start.resolve();
    await starting;
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('retryStalled retries a stall replaced during the pass by a late forced start', async () => {
  const { logger, manager } = setup();
  const db = new Plain(logger, 'db');
  const worker = new Plain(logger, 'worker', ['db']);
  // Unrelated, and stopped by another caller: the pass waits for that stop after its loop.
  const other = new Plain(logger, 'other');
  const otherStop = deferred();
  other.stop = () => otherStop.promise;
  const start = deferred();
  let forceAttempts = 0;
  const order: string[] = [];
  const dbStopped = deferred();
  db.stop = () => {
    order.push('db');
    dbStopped.resolve();
    return Promise.resolve();
  };
  worker.stop = () => Promise.reject(new Error('stop failed'));
  worker.onShutdownForce = () => {
    forceAttempts++;
    if (forceAttempts < 3) {
      throw new Error('force failed');
    }
    order.push('worker');
  };
  await manager.registerComponent(db);
  await manager.registerComponent(worker);
  await manager.registerComponent(other);
  await manager.startAllComponents();
  // The first stall, already recorded as the pass begins.
  expect((await manager.stopComponent('worker')).success).toBe(false);
  worker.start = () => start.promise;
  Object.defineProperty(worker, 'startupTimeoutMS', { value: 10 });
  expect(
    (await manager.startComponent('worker', { forceStalled: true })).code,
  ).toBe('component_startup_timeout');
  const concurrent = manager.stopComponent('other');
  let shutdown: Promise<ShutdownResult> | undefined;
  try {
    shutdown = manager.stopAllComponents({
      timeoutMS: testMS(2000),
      retryStalled: true,
      keepStuckDependencies: false,
    });
    // Once `db` stops, the loop has skipped the worker, its forced start still pending, and
    // waits for `other`. The start now comes up, and its automatic stop stalls anew.
    expect(
      await Promise.race([
        dbStopped.promise.then(() => 'stopped'),
        raceSentinel(testMS(100), 'not stopped'),
      ]),
    ).toBe('stopped');
    await sleep(0);
    const restalled = new Promise<void>((resolve) => {
      manager.on('component:stalled', () => resolve());
    });
    start.resolve();
    await restalled;
    otherStop.resolve();
    const result = await shutdown;
    expect(result.success).toBe(true);
    expect(forceAttempts).toBe(3);
    // The manager gave up on that forced start, so `db` did not wait for the retry.
    expect(order).toEqual(['db', 'worker']);
  } finally {
    start.resolve();
    otherStop.resolve();
    await concurrent;
    await shutdown;
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a start whose automatic stop fails its retry too releases its dependencies without keepStuckDependencies', async () => {
  const { logger, manager } = setup();
  const db = new Plain(logger, 'db');
  const worker = new Plain(logger, 'worker', ['db']);
  const start = deferred();
  let forceAttempts = 0;
  worker.start = () => start.promise;
  worker.stop = () => Promise.reject(new Error('stop failed'));
  worker.onShutdownForce = () => {
    forceAttempts++;
    throw new Error('force failed');
  };
  Object.defineProperty(worker, 'startupTimeoutMS', { value: 0 });
  await manager.registerComponent(db);
  await manager.registerComponent(worker);
  await manager.startComponent('db');
  const starting = manager.startComponent('worker');
  try {
    const shutdown = manager.stopAllComponents({
      timeoutMS: 2000,
      retryStalled: true,
      keepStuckDependencies: false,
    });
    start.resolve();
    const result = await shutdown;
    expect(forceAttempts).toBe(2);
    expect(result.stalledComponents?.map((stall) => stall.name)).toEqual([
      'worker',
    ]);
    expect(result.stoppedComponents).toEqual(['db']);
  } finally {
    start.resolve();
    await starting;
    worker.onShutdownForce = () => {};
    await manager.stopAllComponents({ retryStalled: true });
    await logger.close();
  }
});

test('without retryStalled or keepStuckDependencies, a start whose automatic stop stalls does not hold its dependencies', async () => {
  const { logger, manager } = setup();
  const db = new Plain(logger, 'db');
  const worker = new Plain(logger, 'worker', ['db']);
  const start = deferred();
  let forceAttempts = 0;
  worker.start = () => start.promise;
  worker.stop = () => Promise.reject(new Error('stop failed'));
  worker.onShutdownForce = () => {
    forceAttempts++;
    throw new Error('force failed');
  };
  Object.defineProperty(worker, 'startupTimeoutMS', { value: 0 });
  await manager.registerComponent(db);
  await manager.registerComponent(worker);
  await manager.startComponent('db');
  const starting = manager.startComponent('worker');
  try {
    const shutdown = manager.stopAllComponents({
      timeoutMS: 2000,
      retryStalled: false,
      keepStuckDependencies: false,
    });
    start.resolve();
    const result = await shutdown;
    expect(forceAttempts).toBe(1);
    expect(result.stalledComponents?.map((stall) => stall.name)).toEqual([
      'worker',
    ]);
    expect(result.stoppedComponents).toEqual(['db']);
  } finally {
    start.resolve();
    await starting;
    worker.onShutdownForce = () => {};
    await manager.stopAllComponents({ retryStalled: true });
    await logger.close();
  }
});

test('retryStalled retries a stall skipped for its pending forced start once that start fails', async () => {
  const { logger, manager } = setup();
  const db = new Plain(logger, 'db');
  const worker = new Plain(logger, 'worker', ['db']);
  // Unrelated, and stopped by another caller: the pass waits for that stop after its loop.
  const other = new Plain(logger, 'other');
  const otherStop = deferred();
  other.stop = () => otherStop.promise;
  const start = deferred();
  let forceAttempts = 0;
  const order: string[] = [];
  const dbStopped = deferred();
  db.stop = () => {
    order.push('db');
    dbStopped.resolve();
    return Promise.resolve();
  };
  worker.stop = () => Promise.reject(new Error('stop failed'));
  worker.onShutdownForce = () => {
    forceAttempts++;
    if (forceAttempts === 1) {
      throw new Error('force failed');
    }
    order.push('worker');
  };
  await manager.registerComponent(db);
  await manager.registerComponent(worker);
  await manager.registerComponent(other);
  await manager.startAllComponents();
  // The stall, already recorded as the pass begins.
  expect((await manager.stopComponent('worker')).success).toBe(false);
  worker.start = () => start.promise;
  Object.defineProperty(worker, 'startupTimeoutMS', { value: 10 });
  expect(
    (await manager.startComponent('worker', { forceStalled: true })).code,
  ).toBe('component_startup_timeout');
  const concurrent = manager.stopComponent('other');
  let shutdown: Promise<ShutdownResult> | undefined;
  try {
    shutdown = manager.stopAllComponents({
      timeoutMS: testMS(2000),
      retryStalled: true,
      keepStuckDependencies: false,
    });
    // Once `db` stops, the loop has skipped the worker, its forced start still pending, and
    // waits for `other`. The start now fails, leaving the stall as it was.
    expect(
      await Promise.race([
        dbStopped.promise.then(() => 'stopped'),
        raceSentinel(testMS(100), 'not stopped'),
      ]),
    ).toBe('stopped');
    await sleep(0);
    start.reject(new Error('start failed'));
    await sleep(0);
    otherStop.resolve();
    const result = await shutdown;
    expect(result.success).toBe(true);
    expect(forceAttempts).toBe(2);
    // The manager gave up on that forced start, so `db` did not wait for the retry.
    expect(order).toEqual(['db', 'worker']);
  } finally {
    start.resolve();
    otherStop.resolve();
    await concurrent;
    await shutdown;
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a dependency a stall keeps up, which another caller is already stopping, is waited for', async () => {
  const { logger, manager } = setup();
  const db = new Plain(logger, 'db');
  const x = stallingPlain(logger, 'x', ['db']);
  await manager.registerComponent(db);
  await manager.registerComponent(x);
  await manager.startAllComponents();
  const stopping = manager.stopComponent('x');
  db.stop = async () => {
    await sleep(100);
  };
  // Forced by the caller, so it goes ahead with `x` still up.
  const unregistering = manager.unregisterComponent('db', { forceStop: true });
  await sleep(0);
  x.failStop(new Error('stop failed'));
  await stopping;
  expect(manager.getComponentStatus('x')?.state).toBe('stalled');
  try {
    const result = await manager.stopAllComponents({
      retryStalled: false,
      timeoutMS: 2_000,
    });
    // Not "Shutdown is still in progress for: db": the pass waited for that stop.
    expect(result.reason).toBe('Stalled: x');
    expect(manager.getComponentStatus('db')?.state).toBe('stopped');
    // Its stop ran, but the unregister half meets the pass still in progress.
    expect((await unregistering).wasStopped).toBe(true);
  } finally {
    await manager.unregisterComponent('x', { forceStop: true });
    await logger.close();
  }
});
