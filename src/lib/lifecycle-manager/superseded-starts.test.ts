import { expect, test } from 'bun:test';
import { deferred, Plain, setup } from './test-helpers';

// A start a newer attempt replaced can still be running. Everything the manager decides
// about the registration - a late cleanup's stop, a dependency's stop, a detach - has to
// count it, not only the newest attempt.

test('a late cleanup does not stop the component while an earlier start of it is still running', async () => {
  const { logger, manager } = setup();
  const worker = new Plain(logger, 'worker');
  const first = deferred();
  const second = deferred();
  const starts = [first.promise, second.promise];
  let running = 0;
  const stopsWhileRunning: number[] = [];
  let stops = 0;
  worker.start = () => {
    const next = starts.shift();
    if (next === undefined) {
      return Promise.reject(new Error('retry failed'));
    }
    running++;
    return next.finally(() => {
      running--;
    });
  };
  worker.stop = () => {
    stops++;
    stopsWhileRunning.push(running);
    return Promise.resolve();
  };
  Object.defineProperty(worker, 'startupTimeoutMS', { value: 10 });
  await manager.registerComponent(worker);
  try {
    expect((await manager.startComponent('worker')).code).toBe(
      'component_startup_timeout',
    );
    expect((await manager.startComponent('worker')).code).toBe(
      'component_startup_timeout',
    );
    expect((await manager.startComponent('worker')).success).toBe(false);

    second.resolve();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(stopsWhileRunning).toEqual([]);

    first.resolve();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(stops).toBe(1);
    expect(stopsWhileRunning.every((count) => count === 0)).toBe(true);
    expect(manager.getRunningComponentNames()).toEqual([]);
  } finally {
    first.resolve();
    second.resolve();
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a dependency is not stopped while an earlier start of its dependent is still running', async () => {
  const { logger, manager } = setup();
  const database = new Plain(logger, 'database');
  const worker = new Plain(logger, 'worker', ['database']);
  const gate = deferred();
  let calls = 0;
  worker.start = () => {
    calls++;
    return calls === 1
      ? gate.promise
      : Promise.reject(new Error('retry failed'));
  };
  Object.defineProperty(worker, 'startupTimeoutMS', { value: 10 });
  await manager.registerComponent(database);
  await manager.registerComponent(worker);
  await manager.startComponent('database');
  try {
    expect((await manager.startComponent('worker')).code).toBe(
      'component_startup_timeout',
    );
    expect((await manager.startComponent('worker')).success).toBe(false);

    const result = await manager.stopComponent('database');
    expect(result.success).toBe(false);
    expect(result.code).toBe('has_running_dependents');
    expect(manager.getComponentStatus('database')?.state).toBe('running');
  } finally {
    gate.resolve();
    await new Promise((resolve) => setTimeout(resolve, 20));
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('signals stay attached while an earlier timed-out start may still need cleanup', async () => {
  const { logger, manager } = setup({
    attachSignalsBeforeStartup: true,
    detachSignalsOnStop: true,
  });
  const worker = new Plain(logger, 'worker');
  const gate = deferred();
  let calls = 0;
  worker.start = () => {
    calls++;
    return calls === 1
      ? gate.promise
      : Promise.reject(new Error('retry failed'));
  };
  Object.defineProperty(worker, 'startupTimeoutMS', { value: 10 });
  await manager.registerComponent(worker);
  try {
    expect((await manager.startComponent('worker')).code).toBe(
      'component_startup_timeout',
    );
    expect(manager.getSignalStatus().isAttached).toBe(true);
    expect((await manager.startComponent('worker')).success).toBe(false);
    expect(manager.getSignalStatus().isAttached).toBe(true);

    gate.resolve();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(manager.getRunningComponentNames()).toEqual([]);
    expect(manager.getSignalStatus().isAttached).toBe(false);
  } finally {
    gate.resolve();
    manager.detachSignals();
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a start a failed retry replaced before its deadline is still cleaned up if it comes up late', async () => {
  const { logger, manager } = setup();
  const worker = new Plain(logger, 'worker');
  const gate = deferred();
  let calls = 0;
  let stops = 0;
  worker.start = () => {
    calls++;
    if (calls === 1) {
      (
        worker as unknown as { reportUnexpectedStop: (error: Error) => boolean }
      ).reportUnexpectedStop(new Error('died'));
      return gate.promise;
    }
    return Promise.reject(new Error('retry failed'));
  };
  worker.stop = () => {
    stops++;
    return Promise.resolve();
  };
  Object.defineProperty(worker, 'startupTimeoutMS', { value: 20 });
  let retry: Promise<unknown> | undefined;
  manager.once('component:unexpected-stop', () => {
    retry = manager.startComponent('worker');
  });
  await manager.registerComponent(worker);
  try {
    await manager.startComponent('worker');
    expect(retry).toBeDefined();
    await retry;

    gate.resolve();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(stops).toBe(1);
    expect(manager.getRunningComponentNames()).toEqual([]);
    const result = await manager.stopAllComponents();
    expect(result.success).toBe(true);
  } finally {
    gate.resolve();
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a shutdown waiting for abandoned starts lets the late cleanup finish before stopping a dependency', async () => {
  const { logger, manager } = setup();
  const database = new Plain(logger, 'database');
  const worker = new Plain(logger, 'worker', ['database']);
  const gate = deferred();
  const events: string[] = [];
  let calls = 0;
  worker.start = () => {
    calls++;
    return calls === 1
      ? gate.promise
      : Promise.reject(new Error('retry failed'));
  };
  worker.stop = async () => {
    events.push('worker stop begins');
    await new Promise((resolve) => setTimeout(resolve, 30));
    events.push('worker stop ends');
  };
  database.stop = () => {
    events.push('database stop');
    return Promise.resolve();
  };
  Object.defineProperty(worker, 'startupTimeoutMS', { value: 10 });
  await manager.registerComponent(database);
  await manager.registerComponent(worker);
  await manager.startComponent('database');
  try {
    expect((await manager.startComponent('worker')).code).toBe(
      'component_startup_timeout',
    );
    expect((await manager.startComponent('worker')).success).toBe(false);

    const stopping = manager.stopAllComponents({
      waitForAbandonedStarts: true,
      timeoutMS: 2000,
    });
    setTimeout(() => gate.resolve(), 10);
    await stopping;
    expect(events).toEqual([
      'worker stop begins',
      'worker stop ends',
      'database stop',
    ]);
  } finally {
    gate.resolve();
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('rolling back a start for a failed signal attach does not stop a dependency a listener started a dependent on', async () => {
  const { logger, manager } = setup({ attachSignalsOnStart: true });
  const database = new Plain(logger, 'database');
  const worker = new Plain(logger, 'worker', ['database']);
  let databaseStops = 0;
  database.stop = () => {
    databaseStops++;
    return Promise.resolve();
  };
  // Fails once: the database's attach. The worker's, later, succeeds.
  let attaches = 0;
  manager.attachSignals = (): void => {
    attaches++;
    if (attaches === 1) {
      throw new Error('attach failed');
    }
  };
  await manager.registerComponent(database);
  await manager.registerComponent(worker);
  let workerStart: Promise<unknown> | undefined;
  manager.once('component:started', () => {
    workerStart = manager.startComponent('worker', {
      allowNonRunningDependencies: false,
    });
  });
  try {
    const result = await manager.startComponent('database');
    await workerStart;
    expect(result.code).toBe('signal_attach_failed');
    expect(manager.getComponentStatus('worker')?.state).toBe('running');
    expect(databaseStops).toBe(0);
    expect(manager.getComponentStatus('database')?.state).toBe('running');
  } finally {
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('when the newer of two timed-out starts comes up first, its cleanup waits for the older one', async () => {
  const { logger, manager } = setup();
  const worker = new Plain(logger, 'worker');
  const first = deferred();
  const second = deferred();
  const starts = [first.promise, second.promise];
  let running = 0;
  const runningAtStop: number[] = [];
  worker.start = () => {
    const next = starts.shift() ?? Promise.resolve();
    running++;
    return next.finally(() => {
      running--;
    });
  };
  worker.stop = () => {
    runningAtStop.push(running);
    return Promise.resolve();
  };
  Object.defineProperty(worker, 'startupTimeoutMS', { value: 10 });
  await manager.registerComponent(worker);
  try {
    expect((await manager.startComponent('worker')).code).toBe(
      'component_startup_timeout',
    );
    expect((await manager.startComponent('worker')).code).toBe(
      'component_startup_timeout',
    );
    second.resolve();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(runningAtStop).toEqual([]);

    first.resolve();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(runningAtStop).toEqual([0]);
    expect(manager.getRunningComponentNames()).toEqual([]);
  } finally {
    first.resolve();
    second.resolve();
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a start a failed retry replaced is cleaned up when it comes up before its deadline', async () => {
  const { logger, manager } = setup();
  const worker = new Plain(logger, 'worker');
  const gate = deferred();
  let calls = 0;
  let stops = 0;
  worker.start = () => {
    calls++;
    if (calls === 1) {
      (
        worker as unknown as { reportUnexpectedStop: (error: Error) => boolean }
      ).reportUnexpectedStop(new Error('died'));
      return gate.promise;
    }
    return Promise.reject(new Error('retry failed'));
  };
  worker.stop = () => {
    stops++;
    return Promise.resolve();
  };
  Object.defineProperty(worker, 'startupTimeoutMS', { value: 5000 });
  let retry: Promise<unknown> | undefined;
  manager.once('component:unexpected-stop', () => {
    retry = manager.startComponent('worker');
  });
  await manager.registerComponent(worker);
  try {
    const starting = manager.startComponent('worker');
    await new Promise((resolve) => setTimeout(resolve, 10));
    await retry;
    gate.resolve();
    await starting;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(stops).toBe(1);
    expect(manager.getRunningComponentNames()).toEqual([]);
  } finally {
    gate.resolve();
    await manager.stopAllComponents();
    await logger.close();
  }
});

function overlappingStarts(
  logger: ReturnType<typeof setup>['logger'],
  shouldRetrySucceed = true,
): {
  worker: Plain;
  first: ReturnType<typeof deferred<void>>;
  overlaps: string[];
} {
  const worker = new Plain(logger, 'worker');
  const first = deferred();
  let calls = 0;
  let running = 0;
  const overlaps: string[] = [];
  worker.start = () => {
    calls++;
    if (calls === 1) {
      running++;
      return first.promise.finally(() => {
        running--;
      });
    }
    return shouldRetrySucceed
      ? Promise.resolve()
      : Promise.reject(new Error('retry failed'));
  };
  worker.stop = () => {
    if (running > 0) {
      overlaps.push('stop');
    }
    return Promise.resolve();
  };
  Object.assign(worker, {
    onReload: () => {
      if (running > 0) {
        overlaps.push('reload');
      }
    },
  });
  Object.defineProperty(worker, 'startupTimeoutMS', { value: 10 });
  return { worker, first, overlaps };
}

test('an individual stop is refused while an earlier start of the component is still running', async () => {
  const { logger, manager } = setup();
  const { worker, first, overlaps } = overlappingStarts(logger);
  await manager.registerComponent(worker);
  try {
    expect((await manager.startComponent('worker')).code).toBe(
      'component_startup_timeout',
    );
    expect((await manager.startComponent('worker')).success).toBe(true);
    const result = await manager.stopComponent('worker');
    expect(result.success).toBe(false);
    expect(result.code).toBe('component_already_starting');
    expect(overlaps).toEqual([]);
  } finally {
    first.resolve();
    await new Promise((resolve) => setTimeout(resolve, 10));
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('component hooks are not entered while an earlier start of the component is still running', async () => {
  const { logger, manager } = setup();
  const { worker, first, overlaps } = overlappingStarts(logger);
  await manager.registerComponent(worker);
  try {
    await manager.startComponent('worker');
    expect((await manager.startComponent('worker')).success).toBe(true);
    await manager.triggerReload();
    expect(overlaps).toEqual([]);
  } finally {
    first.resolve();
    await new Promise((resolve) => setTimeout(resolve, 10));
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a retry that comes up after a timed-out shutdown is stopped only once the earlier start settles', async () => {
  const { logger, manager } = setup();
  const worker = new Plain(logger, 'worker');
  const first = deferred();
  const second = deferred();
  let calls = 0;
  let running = 0;
  const runningAtStop: number[] = [];
  worker.start = () => {
    calls++;
    running++;
    return (calls === 1 ? first.promise : second.promise).finally(() => {
      running--;
    });
  };
  worker.stop = () => {
    runningAtStop.push(running);
    return Promise.resolve();
  };
  Object.defineProperty(worker, 'startupTimeoutMS', { value: 10 });
  await manager.registerComponent(worker);
  try {
    expect((await manager.startComponent('worker')).code).toBe(
      'component_startup_timeout',
    );
    Object.defineProperty(worker, 'startupTimeoutMS', { value: 5000 });
    const retry = manager.startComponent('worker');
    const shutdown = await manager.stopAllComponents({ timeoutMS: 20 });
    expect(shutdown.success).toBe(false);

    second.resolve();
    await retry;
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(runningAtStop).toEqual([]);

    first.resolve();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(runningAtStop).toEqual([0]);
    expect(manager.getRunningComponentNames()).toEqual([]);
  } finally {
    first.resolve();
    second.resolve();
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a shutdown does not stop a dependency while a replaced start that came up mid-pass is being cleaned up', async () => {
  const { logger, manager } = setup();
  const database = new Plain(logger, 'database');
  const worker = new Plain(logger, 'worker', ['database']);
  const other = new Plain(logger, 'other');
  const gate = deferred();
  const events: string[] = [];
  let calls = 0;
  worker.start = () => {
    calls++;
    return calls === 1
      ? gate.promise
      : Promise.reject(new Error('retry failed'));
  };
  worker.stop = async () => {
    events.push('worker stop begins');
    await new Promise((resolve) => setTimeout(resolve, 30));
    events.push('worker stop ends');
  };
  other.stop = async () => {
    // The replaced start comes up while an unrelated stop runs.
    gate.resolve();
    await new Promise((resolve) => setTimeout(resolve, 10));
  };
  database.stop = () => {
    events.push('database stop');
    return Promise.resolve();
  };
  Object.defineProperty(worker, 'startupTimeoutMS', { value: 10 });
  // Stopped in reverse registration order: `other` first, then `database`.
  await manager.registerComponent(database);
  await manager.registerComponent(worker);
  await manager.registerComponent(other);
  await manager.startComponent('database');
  await manager.startComponent('other');
  try {
    await manager.startComponent('worker');
    expect((await manager.startComponent('worker')).success).toBe(false);
    await manager.stopAllComponents({ timeoutMS: 2000 });
    expect(events).toEqual([
      'worker stop begins',
      'worker stop ends',
      'database stop',
    ]);
  } finally {
    gate.resolve();
    await manager.stopAllComponents();
    await logger.close();
  }
});
