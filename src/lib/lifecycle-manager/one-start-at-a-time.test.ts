import { expect, test } from 'bun:test';
import { deferred, Plain, setup, Stalls } from './test-helpers';

// One `start()` at a time per instance: while an earlier call is still running - one the
// manager gave up on at its deadline, or one that reported an unexpected stop from
// inside `start()` - starting the component again is refused, and nothing is stopped
// beside it. Once that call settles, the component can be started again.

function hangingStart(logger: ReturnType<typeof setup>['logger']): {
  worker: Plain;
  first: ReturnType<typeof deferred<void>>;
  stops: () => number;
} {
  const worker = new Plain(logger, 'worker');
  const first = deferred();
  let calls = 0;
  let stopCount = 0;
  worker.start = () => {
    calls++;
    return calls === 1 ? first.promise : Promise.resolve();
  };
  worker.stop = () => {
    stopCount++;
    return Promise.resolve();
  };
  Object.defineProperty(worker, 'startupTimeoutMS', { value: 10 });
  return { worker, first, stops: () => stopCount };
}

test('a start is refused while an earlier timed-out start() is still running, and allowed once it rejects', async () => {
  const { logger, manager } = setup();
  const { worker, first, stops } = hangingStart(logger);
  await manager.registerComponent(worker);
  try {
    expect((await manager.startComponent('worker')).code).toBe(
      'component_startup_timeout',
    );
    const retry = await manager.startComponent('worker');
    expect(retry.success).toBe(false);
    expect(retry.code).toBe('component_already_starting');

    first.reject(new Error('gave up'));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect((await manager.startComponent('worker')).success).toBe(true);
    expect(stops()).toBe(0);
  } finally {
    first.resolve();
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('an earlier start that comes up late is stopped once, then the component can start again', async () => {
  const { logger, manager } = setup();
  const { worker, first, stops } = hangingStart(logger);
  await manager.registerComponent(worker);
  try {
    await manager.startComponent('worker');
    expect((await manager.startComponent('worker')).code).toBe(
      'component_already_starting',
    );
    first.resolve();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(stops()).toBe(1);
    expect(manager.getRunningComponentNames()).toEqual([]);
    expect((await manager.startComponent('worker')).success).toBe(true);
  } finally {
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a restart from an unexpected-stop listener is refused while the reporting start() still runs', async () => {
  const { logger, manager } = setup();
  const worker = new Plain(logger, 'worker');
  const gate = deferred();
  let calls = 0;
  worker.start = () => {
    calls++;
    (
      worker as unknown as { reportUnexpectedStop: (error: Error) => boolean }
    ).reportUnexpectedStop(new Error('died'));
    return gate.promise;
  };
  let restart: Promise<{ code?: string }> | undefined;
  manager.once('component:unexpected-stop', () => {
    restart = manager.startComponent('worker');
  });
  await manager.registerComponent(worker);
  try {
    const starting = manager.startComponent('worker');
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect((await restart)?.code).toBe('component_already_starting');
    gate.resolve();
    await starting;
    expect(calls).toBe(1);
  } finally {
    gate.resolve();
    await manager.stopAllComponents();
    await logger.close();
  }
});

test("a shutdown requested by a late cleanup's own stop() does not wait on that cleanup", async () => {
  const { logger, manager } = setup();
  const database = new Plain(logger, 'database');
  const worker = new Plain(logger, 'worker', ['database']);
  const gate = deferred();
  let shutdown: Promise<{ code?: string; timedOut?: boolean }> | undefined;
  worker.start = () => gate.promise;
  worker.stop = async () => {
    shutdown = (
      worker as unknown as {
        lifecycle: {
          stopAllComponents: (options: {
            timeoutMS: number;
          }) => Promise<{ code?: string; timedOut?: boolean }>;
        };
      }
    ).lifecycle.stopAllComponents({ timeoutMS: 1000 });
    await shutdown;
  };
  Object.defineProperty(worker, 'startupTimeoutMS', { value: 10 });
  await manager.registerComponent(database);
  await manager.registerComponent(worker);
  await manager.startComponent('database');
  try {
    expect((await manager.startComponent('worker')).code).toBe(
      'component_startup_timeout',
    );
    gate.resolve();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(shutdown).toBeDefined();
    const result = await shutdown;
    expect(result?.timedOut).not.toBe(true);
  } finally {
    gate.resolve();
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a retry right after a timed-out start() settles cannot slip in before its cleanup', async () => {
  const { logger, manager } = setup();
  const { worker, first, stops } = hangingStart(logger);
  let opened = 0;
  worker.start = () => {
    opened++;
    return opened === 1 ? first.promise : Promise.resolve();
  };
  await manager.registerComponent(worker);
  try {
    await manager.startComponent('worker');
    first.resolve();
    await first.promise;
    const retry = await manager.startComponent('worker');
    expect(retry.success).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(opened).toBe(1);
    expect(stops()).toBe(1);
  } finally {
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('restartComponent() answers component_already_starting while an earlier start() still runs', async () => {
  const { logger, manager } = setup();
  const { worker, first } = hangingStart(logger);
  await manager.registerComponent(worker);
  try {
    await manager.startComponent('worker');
    expect((await manager.restartComponent('worker')).code).toBe(
      'component_already_starting',
    );
  } finally {
    first.resolve();
    await new Promise((resolve) => setTimeout(resolve, 10));
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a shutdown keeps a dependency up for a late start that came up mid-pass and could not be stopped', async () => {
  const { logger, manager } = setup();
  const database = new Plain(logger, 'database');
  const worker = new Plain(logger, 'worker', ['database']);
  const other = new Plain(logger, 'other');
  const gate = deferred();
  let databaseStops = 0;
  worker.start = () => gate.promise;
  Object.defineProperty(worker, 'startupTimeoutMS', { value: 10 });
  other.stop = async () => {
    // The timed-out start comes up during an unrelated stop, and its cleanup cannot
    // stop it: its graceful budget is invalid.
    Object.defineProperty(worker, 'shutdownGracefulTimeoutMS', {
      value: Number.NaN,
    });
    gate.resolve();
    await new Promise((resolve) => setTimeout(resolve, 10));
  };
  database.stop = () => {
    databaseStops++;
    return Promise.resolve();
  };
  // Stopped in reverse registration order: `other` first, then `database`.
  await manager.registerComponent(database);
  await manager.registerComponent(worker);
  await manager.registerComponent(other);
  await manager.startComponent('database');
  await manager.startComponent('other');
  try {
    expect((await manager.startComponent('worker')).code).toBe(
      'component_startup_timeout',
    );
    const result = await manager.stopAllComponents({ timeoutMS: 2000 });
    expect(manager.isComponentRunning('worker')).toBe(true);
    expect(databaseStops).toBe(0);
    expect(result.success).toBe(false);
    expect(result.code).toBe('invalid_options');
    expect(result.error).toBeInstanceOf(Error);
  } finally {
    Object.defineProperty(worker, 'shutdownGracefulTimeoutMS', { value: 100 });
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a late start whose cleanup stalls mid-pass is reported as a stall, not as cleanup still in progress', async () => {
  const { logger, manager } = setup();
  const database = new Plain(logger, 'database');
  const worker = new Plain(logger, 'worker', ['database']);
  const other = new Plain(logger, 'other');
  const gate = deferred();
  let databaseStops = 0;
  worker.start = () => gate.promise;
  worker.stop = () => Promise.reject(new Error('stop failed'));
  worker.onShutdownForce = () => {
    throw new Error('force failed');
  };
  Object.defineProperty(worker, 'startupTimeoutMS', { value: 10 });
  other.stop = async () => {
    gate.resolve();
    await new Promise((resolve) => setTimeout(resolve, 20));
  };
  database.stop = () => {
    databaseStops++;
    return Promise.resolve();
  };
  await manager.registerComponent(database);
  await manager.registerComponent(worker);
  await manager.registerComponent(other);
  await manager.startComponent('database');
  await manager.startComponent('other');
  try {
    await manager.startComponent('worker');
    const result = await manager.stopAllComponents({ timeoutMS: 2000 });
    expect(manager.getComponentStatus('worker')?.state).toBe('stalled');
    expect(databaseStops).toBe(0);
    expect(result.code).toBe('partial_state');
    expect(result.stalledComponents.map((stall) => stall.name)).toContain(
      'worker',
    );
    expect(result.reason).toContain('Not attempted: database');
  } finally {
    await logger.close();
  }
});

test('a start() rejected after its deadline frees the instance as soon as the rejection is seen', async () => {
  const { logger, manager } = setup();
  const { worker, first } = hangingStart(logger);
  await manager.registerComponent(worker);
  try {
    expect((await manager.startComponent('worker')).code).toBe(
      'component_startup_timeout',
    );
    // Retried from the first reaction to the rejection that runs after the manager's.
    const retry = first.promise.then(
      () => undefined,
      () => manager.startComponent('worker'),
    );
    first.reject(new Error('gave up'));
    expect((await retry)?.success).toBe(true);
  } finally {
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('an instance cannot be registered again while its start() from an earlier registration still runs', async () => {
  const { logger, manager } = setup();
  const { worker, first } = hangingStart(logger);
  await manager.registerComponent(worker);
  try {
    expect((await manager.startComponent('worker')).code).toBe(
      'component_startup_timeout',
    );
    expect((await manager.unregisterComponent('worker')).success).toBe(true);
    const refused = await manager.registerComponent(worker);
    expect(refused.success).toBe(false);
    expect(refused.registered).toBe(false);
    expect(refused.code).toBe('component_already_starting');
    expect(manager.hasComponent('worker')).toBe(false);

    first.reject(new Error('gave up'));
    await first.promise.catch(() => {});
    expect((await manager.registerComponent(worker)).success).toBe(true);
    expect((await manager.startComponent('worker')).success).toBe(true);
  } finally {
    first.resolve();
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('an instance cannot be registered with another manager while its start() still runs in the first', async () => {
  const first = setup();
  const second = setup({ logger: first.logger });
  const { worker, first: gate } = hangingStart(first.logger);
  await first.manager.registerComponent(worker);
  try {
    expect((await first.manager.startComponent('worker')).code).toBe(
      'component_startup_timeout',
    );
    expect((await first.manager.unregisterComponent('worker')).success).toBe(
      true,
    );
    const refused = await second.manager.registerComponent(worker, {
      autoStart: true,
    });
    expect(refused.code).toBe('component_already_starting');
    expect(second.manager.hasComponent('worker')).toBe(false);

    gate.reject(new Error('gave up'));
    await gate.promise.catch(() => {});
    expect((await second.manager.registerComponent(worker)).success).toBe(true);
    expect((await second.manager.startComponent('worker')).success).toBe(true);
  } finally {
    gate.resolve();
    await second.manager.stopAllComponents();
    await first.logger.close();
  }
});

test('an unregistered instance whose late start() fulfills can be registered again as soon as that is seen', async () => {
  const { logger, manager } = setup();
  const { worker, first, stops } = hangingStart(logger);
  await manager.registerComponent(worker);
  try {
    expect((await manager.startComponent('worker')).code).toBe(
      'component_startup_timeout',
    );
    expect((await manager.unregisterComponent('worker')).success).toBe(true);
    // Registered from the first reaction to the fulfillment that runs after the manager's.
    const registered = first.promise.then(() =>
      manager.registerComponent(worker),
    );
    first.resolve();
    expect((await registered).success).toBe(true);
    // The old registration's recovery leaves the new registration alone.
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(stops()).toBe(0);
    expect(manager.getComponentStatus('worker')?.state).toBe('registered');
  } finally {
    first.resolve();
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a shutdown goes back to a dependency it skipped for a late start once that start is cleaned up', async () => {
  // When the late start comes up, relative to the pass, decides whether the pass skips
  // `database` for it. Swept across that window: whenever the pass's own wait saw the
  // start's cleanup stop the worker, `database` is stopped too.
  let checkedCleanupDuringPass = 0;
  for (let ticks = 0; ticks <= 20; ticks++) {
    const { logger, manager } = setup();
    const database = new Plain(logger, 'database');
    const worker = new Plain(logger, 'worker', ['database']);
    const head = new Plain(logger, 'head');
    const gate = deferred();
    let databaseStops = 0;
    let workerStops = 0;
    let didPassEnd = false;
    let wasWorkerStoppedDuringPass = false;
    worker.start = () => gate.promise;
    worker.stop = async () => {
      workerStops++;
      await new Promise((resolve) => setTimeout(resolve, 30));
      wasWorkerStoppedDuringPass = !didPassEnd;
    };
    Object.defineProperty(worker, 'startupTimeoutMS', { value: 10 });
    database.stop = () => {
      databaseStops++;
      return Promise.resolve();
    };
    // Stopped just before `database`: the timed-out start comes up `ticks` microtasks
    // after its stop returns.
    head.stop = () => {
      void (async () => {
        for (let index = 0; index < ticks; index++) {
          await Promise.resolve();
        }
        gate.resolve();
      })();
      return Promise.resolve();
    };
    // Stopped in reverse registration order: `head`, then `database`.
    await manager.registerComponent(database);
    await manager.registerComponent(worker);
    await manager.registerComponent(head);
    await manager.startComponent('database');
    await manager.startComponent('head');
    try {
      expect((await manager.startComponent('worker')).code).toBe(
        'component_startup_timeout',
      );
      const result = await manager.stopAllComponents({ timeoutMS: 2000 });
      didPassEnd = true;
      if (wasWorkerStoppedDuringPass) {
        checkedCleanupDuringPass++;
        expect({ ticks, databaseStops, code: result.code }).toEqual({
          ticks,
          databaseStops: 1,
          code: undefined,
        });
        expect(manager.getRunningComponentNames()).toEqual([]);
      }
    } finally {
      gate.resolve();
      await new Promise((resolve) => setTimeout(resolve, 40));
      await manager.stopAllComponents();
      await logger.close();
    }
    expect(workerStops).toBe(1);
  }
  expect(checkedCleanupDuringPass).toBeGreaterThan(0);
});

test("restartAllComponents()'s preflight reads the running starts once, however many components are registered", async () => {
  // `count` healthy components beside `count` timed-out starts still running: the
  // preflight refuses before stopping anything, after one read of those starts.
  const countScans = async (count: number): Promise<number> => {
    const { logger, manager } = setup();
    const gate = deferred();
    for (let index = 0; index < count; index++) {
      const healthy = new Plain(logger, `healthy-${index}`);
      await manager.registerComponent(healthy);
      await manager.startComponent(healthy.getName());
      const worker = new Plain(logger, `worker-${index}`);
      worker.start = () => gate.promise;
      Object.defineProperty(worker, 'startupTimeoutMS', { value: 10 });
      await manager.registerComponent(worker);
      expect((await manager.startComponent(worker.getName())).code).toBe(
        'component_startup_timeout',
      );
    }
    const { runningStarts } = (
      manager as unknown as { core: { state: { runningStarts: Set<unknown> } } }
    ).core.state;
    let scans = 0;
    const iterate = Set.prototype[Symbol.iterator];
    Object.defineProperty(runningStarts, Symbol.iterator, {
      configurable: true,
      value(this: Set<unknown>) {
        scans++;
        return iterate.call(this);
      },
    });
    try {
      expect((await manager.restartAllComponents()).success).toBe(false);
      return scans;
    } finally {
      gate.resolve();
      await new Promise((resolve) => setTimeout(resolve, 20));
      await manager.stopAllComponents();
      await logger.close();
    }
  };
  expect(await countScans(10)).toBe(await countScans(2));
});

// The late start in the shutdown tests below comes up `ticks` microtasks after `head`'s
// stop returns, swept so some run lands in each window of the pass.
function releaseAfter(gate: { resolve: () => void }, ticks: number): void {
  void (async () => {
    for (let index = 0; index < ticks; index++) {
      await Promise.resolve();
    }
    gate.resolve();
  })();
}

test('a component skipped for a late start keeps its own dependencies up until it is stopped', async () => {
  for (let ticks = 0; ticks <= 60; ticks++) {
    const { logger, manager } = setup();
    const database = new Plain(logger, 'database');
    const head = new Plain(logger, 'head');
    const cache = new Plain(logger, 'cache', ['database']);
    const worker = new Plain(logger, 'worker', ['cache']);
    const gate = deferred();
    let wasCacheRunningAtDatabaseStop = false;
    worker.start = () => gate.promise;
    Object.defineProperty(worker, 'startupTimeoutMS', { value: 10 });
    // Unrelated, so stopped first: the late start comes up `ticks` microtasks after,
    // some runs landing after the pass skipped `cache` and before it reaches
    // `database`, which then waits for that start's cleanup.
    head.stop = () => {
      releaseAfter(gate, ticks);
      return Promise.resolve();
    };
    database.stop = () => {
      wasCacheRunningAtDatabaseStop ||= manager.isComponentRunning('cache');
      return Promise.resolve();
    };
    // Stopped `head` first, then the late start's dependencies: `cache`, `database`.
    await manager.registerComponent(database);
    await manager.registerComponent(head);
    await manager.registerComponent(cache);
    await manager.registerComponent(worker);
    await manager.startComponent('database');
    await manager.startComponent('head');
    await manager.startComponent('cache');
    try {
      await manager.startComponent('worker');
      await manager.stopAllComponents({ timeoutMS: 2000 });
      expect({ ticks, wasCacheRunningAtDatabaseStop }).toEqual({
        ticks,
        wasCacheRunningAtDatabaseStop: false,
      });
    } finally {
      gate.resolve();
      await new Promise((resolve) => setTimeout(resolve, 30));
      await manager.stopAllComponents();
      await logger.close();
    }
  }
});

test('a shutdown joins a late cleanup that begins while it goes back to a skipped dependency', async () => {
  let checked = 0;
  for (let ticks = 0; ticks <= 20; ticks++) {
    const { logger, manager } = setup();
    const database = new Plain(logger, 'database');
    const other = new Plain(logger, 'other');
    const worker = new Plain(logger, 'worker', ['database']);
    const late = new Plain(logger, 'late');
    const head = new Plain(logger, 'head');
    const gate = deferred();
    const lateGate = deferred();
    let didPassEnd = false;
    let didLateCleanupOutlivePass = false;
    worker.start = () => gate.promise;
    late.start = () => lateGate.promise;
    for (const component of [worker, late]) {
      Object.defineProperty(component, 'startupTimeoutMS', { value: 10 });
    }
    worker.stop = () => new Promise((resolve) => setTimeout(resolve, 30));
    late.stop = async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
      didLateCleanupOutlivePass ||= didPassEnd;
    };
    // Stopping `database` lets the second timed-out start come up.
    database.stop = () => {
      lateGate.resolve();
      return Promise.resolve();
    };
    head.stop = () => {
      releaseAfter(gate, ticks);
      return Promise.resolve();
    };
    // Stopped in reverse registration order: `head`, `database`, `other`.
    await manager.registerComponent(other);
    await manager.registerComponent(database);
    await manager.registerComponent(worker);
    await manager.registerComponent(late);
    await manager.registerComponent(head);
    for (const name of ['other', 'database', 'head', 'worker', 'late']) {
      await manager.startComponent(name);
    }
    try {
      const result = await manager.stopAllComponents({ timeoutMS: 2000 });
      didPassEnd = true;
      if (result.success) {
        checked++;
      }
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect({ ticks, didLateCleanupOutlivePass }).toEqual({
        ticks,
        didLateCleanupOutlivePass: false,
      });
    } finally {
      gate.resolve();
      lateGate.resolve();
      await new Promise((resolve) => setTimeout(resolve, 40));
      await manager.stopAllComponents();
      await logger.close();
    }
  }
  expect(checked).toBeGreaterThan(0);
});

test('a shutdown retrying stalls goes back to a stalled dependency it skipped for a late start', async () => {
  let checked = 0;
  for (let ticks = 0; ticks <= 20; ticks++) {
    const { logger, manager } = setup();
    const database = new Plain(logger, 'database');
    const worker = new Plain(logger, 'worker', ['database']);
    const head = new Plain(logger, 'head');
    const gate = deferred();
    let isDatabaseBroken = true;
    let forceCalls = 0;
    let didPassEnd = false;
    let didCleanupEndDuringPass = false;
    worker.start = () => gate.promise;
    worker.stop = async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
      didCleanupEndDuringPass = !didPassEnd;
    };
    Object.defineProperty(worker, 'startupTimeoutMS', { value: 10 });
    database.stop = () =>
      isDatabaseBroken
        ? Promise.reject(new Error('stop failed'))
        : Promise.resolve();
    database.onShutdownForce = () => {
      forceCalls++;
      if (isDatabaseBroken) {
        throw new Error('force failed');
      }
    };
    head.stop = () => {
      releaseAfter(gate, ticks);
      return Promise.resolve();
    };
    await manager.registerComponent(database);
    await manager.registerComponent(worker);
    await manager.registerComponent(head);
    await manager.startComponent('database');
    await manager.startComponent('head');
    try {
      expect((await manager.startComponent('worker')).code).toBe(
        'component_startup_timeout',
      );
      // `database` stalls, and is repaired before the pass retries it.
      await manager.stopComponent('database', {
        allowStopWithRunningDependents: true,
      });
      expect(manager.getStalledComponentNames()).toEqual(['database']);
      isDatabaseBroken = false;
      forceCalls = 0;
      const result = await manager.stopAllComponents({
        timeoutMS: 2000,
        retryStalled: true,
      });
      didPassEnd = true;
      // Whenever the pass saw the late start cleaned up, it retried the stall too.
      if (didCleanupEndDuringPass) {
        checked++;
        expect({ ticks, forceCalls, code: result.code }).toEqual({
          ticks,
          forceCalls: 1,
          code: undefined,
        });
      }
    } finally {
      gate.resolve();
      isDatabaseBroken = false;
      await new Promise((resolve) => setTimeout(resolve, 40));
      await manager.stopAllComponents({ retryStalled: true });
      await logger.close();
    }
  }
  expect(checked).toBeGreaterThan(0);
});

// What `start()` returns, as each shape is read: one that works with `await` starts the
// component, and one whose settlement cannot be observed keeps the instance blocked.
async function startWith(makeResult: () => unknown): Promise<{
  first?: string;
  retry?: string;
  aborted: boolean;
  calls: number;
}> {
  const { logger, manager } = setup();
  const worker = new Plain(logger, 'worker');
  let calls = 0;
  let firstSignal: AbortSignal | undefined;
  worker.start = ((signal?: AbortSignal) => {
    calls++;
    firstSignal ??= signal;
    return calls === 1 ? makeResult() : Promise.resolve();
  }) as Plain['start'];
  await manager.registerComponent(worker);
  try {
    const first = await manager.startComponent('worker');
    const retry = first.success
      ? undefined
      : (await manager.startComponent('worker')).code;
    return {
      first: first.success ? 'started' : first.code,
      retry,
      aborted: firstSignal?.aborted === true,
      calls,
    };
  } finally {
    await manager.stopAllComponents();
    await logger.close();
  }
}

test('a start() returning a proxy with a bound inherited then starts the component', async () => {
  const settled = Promise.resolve();
  const proxy = new Proxy(settled, {
    get: (target, key) => {
      const member: unknown = Reflect.get(target, key, target);
      return typeof member === 'function' ? member.bind(target) : member;
    },
  });
  expect(await startWith(() => proxy)).toEqual({
    first: 'started',
    retry: undefined,
    aborted: false,
    calls: 1,
  });
});

test('a start() returning a subclass whose own then never reads its species starts the component', async () => {
  class Delegating<T> extends Promise<T> {
    public static override get [Symbol.species](): PromiseConstructor {
      throw new Error('no species');
    }
    public override then<A = T, B = never>(
      onfulfilled?: ((value: T) => A | PromiseLike<A>) | null,
      onrejected?: ((reason: unknown) => B | PromiseLike<B>) | null,
    ): Promise<A | B> {
      return Promise.resolve(undefined as T).then(onfulfilled, onrejected);
    }
  }
  expect(
    await startWith(() => new Delegating<void>((resolve) => resolve())),
  ).toEqual({ first: 'started', retry: undefined, aborted: false, calls: 1 });
});

test('a start() returning a promise subclass whose species throws fails as await would, and the component can start again', async () => {
  class Unreadable<T> extends Promise<T> {
    public static override get [Symbol.species](): PromiseConstructor {
      throw new Error('no species');
    }
  }
  const result = await startWith(() => new Unreadable<void>(() => {}));
  expect(result.first).not.toBe('started');
  expect(result.retry).toBeUndefined();
  expect(result.calls).toBe(2);
});

test('a start() returning a promise subclass whose then getter throws fails as await would, and the component can start again', async () => {
  class Unreadable<T> extends Promise<T> {}
  Reflect.defineProperty(Unreadable.prototype, 'then', {
    get() {
      throw new Error('no then');
    },
  });
  const result = await startWith(() => new Unreadable<void>(() => {}));
  expect(result.first).not.toBe('started');
  expect(result.retry).toBeUndefined();
  expect(result.calls).toBe(2);
});

test('a start() returning a plain thenable whose then throws fails as await would, and the component can start again', async () => {
  const result = await startWith(() => ({
    then() {
      throw new Error('start failed');
    },
  }));
  expect(result.first).not.toBe('started');
  expect(result.retry).toBeUndefined();
  expect(result.calls).toBe(2);
});

test('a start() returning a thenable that fulfills with a promise whose species throws fails, and the component can start again', async () => {
  class Unreadable<T> extends Promise<T> {
    public static override get [Symbol.species](): PromiseConstructor {
      throw new Error('no species');
    }
  }
  const result = await startWith(() => ({
    then(onFulfilled: (value: unknown) => void) {
      onFulfilled(new Unreadable<void>(() => {}));
    },
  }));
  expect(result.first).not.toBe('started');
  expect(result.retry).toBeUndefined();
  expect(result.calls).toBe(2);
});

test('a start() returning a native promise whose inherited then claims success waits for the promise itself, as await does', async () => {
  const { logger, manager } = setup();
  const worker = new Plain(logger, 'worker');
  const first = deferred();
  Object.setPrototypeOf(
    first.promise,
    Object.create(Promise.prototype, {
      then: {
        value(onFulfilled: (value: unknown) => void) {
          onFulfilled(undefined);
        },
      },
    }) as object,
  );
  let stops = 0;
  worker.start = () => first.promise;
  worker.stop = () => {
    stops++;
    return Promise.resolve();
  };
  Object.defineProperty(worker, 'startupTimeoutMS', { value: 20 });
  await manager.registerComponent(worker);
  try {
    expect((await manager.startComponent('worker')).code).toBe(
      'component_startup_timeout',
    );
    expect(stops).toBe(0);
  } finally {
    first.resolve();
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a stalled component skipped for a late start keeps its dependencies up until the pass retries it', async () => {
  let checked = 0;
  for (let ticks = 0; ticks <= 60; ticks++) {
    const { logger, manager } = setup();
    const database = new Plain(logger, 'database');
    const head = new Plain(logger, 'head');
    const cache = new Plain(logger, 'cache', ['database']);
    const worker = new Plain(logger, 'worker', ['cache']);
    const gate = deferred();
    let isCacheBroken = true;
    let wasDatabaseUpAtRetry: boolean | undefined;
    worker.start = () => gate.promise;
    Object.defineProperty(worker, 'startupTimeoutMS', { value: 10 });
    cache.stop = () =>
      isCacheBroken
        ? Promise.reject(new Error('stop failed'))
        : Promise.resolve();
    cache.onShutdownForce = () => {
      if (isCacheBroken) {
        throw new Error('force failed');
      }
      wasDatabaseUpAtRetry = manager.isComponentRunning('database');
    };
    head.stop = () => {
      releaseAfter(gate, ticks);
      return Promise.resolve();
    };
    await manager.registerComponent(database);
    await manager.registerComponent(head);
    await manager.registerComponent(cache);
    await manager.registerComponent(worker);
    for (const name of ['database', 'head', 'cache']) {
      await manager.startComponent(name);
    }
    try {
      await manager.startComponent('worker');
      await manager.stopComponent('cache', {
        allowStopWithRunningDependents: true,
      });
      expect(manager.getStalledComponentNames()).toEqual(['cache']);
      isCacheBroken = false;
      await manager.stopAllComponents({ timeoutMS: 2000, retryStalled: true });
      if (wasDatabaseUpAtRetry !== undefined) {
        checked++;
        expect({ ticks, wasDatabaseUpAtRetry }).toEqual({
          ticks,
          wasDatabaseUpAtRetry: true,
        });
      }
    } finally {
      gate.resolve();
      isCacheBroken = false;
      await new Promise((resolve) => setTimeout(resolve, 30));
      await manager.stopAllComponents({ retryStalled: true });
      await logger.close();
    }
  }
  expect(checked).toBeGreaterThan(0);
});

test('a shutdown counts the waits of its return to skipped dependencies before deciding it is done', async () => {
  let checked = 0;
  for (let ticks = 0; ticks <= 30; ticks++) {
    const { logger, manager } = setup();
    const alpha = new Plain(logger, 'alpha');
    const beta = new Plain(logger, 'beta');
    const head = new Plain(logger, 'head');
    const workerA = new Plain(logger, 'worker-a', ['alpha']);
    const workerB = new Plain(logger, 'worker-b', ['beta']);
    const gateA = deferred();
    const gateB = deferred();
    let didPassEnd = false;
    let didCleanupAEndDuringPass = false;
    let alphaStops = 0;
    workerA.start = () => gateA.promise;
    workerB.start = () => gateB.promise;
    for (const worker of [workerA, workerB]) {
      Object.defineProperty(worker, 'startupTimeoutMS', { value: 10 });
    }
    manager.on('component:stopped', (event) => {
      if ((event as { name: string }).name === 'worker-a') {
        didCleanupAEndDuringPass = !didPassEnd;
      }
    });
    // `worker-b`'s cleanup lets `worker-a` come up, and stalls while that cleanup ends.
    workerB.stop = async () => {
      gateA.resolve();
      await new Promise((resolve) => setTimeout(resolve, 30));
      throw new Error('stop failed');
    };
    workerB.onShutdownForce = () => {
      throw new Error('force failed');
    };
    alpha.stop = () => {
      alphaStops++;
      return Promise.resolve();
    };
    head.stop = () => {
      releaseAfter(gateB, ticks);
      return Promise.resolve();
    };
    // `head` first, then the late starts' dependencies: `alpha`, then `beta`.
    await manager.registerComponent(beta);
    await manager.registerComponent(alpha);
    await manager.registerComponent(head);
    await manager.registerComponent(workerA);
    await manager.registerComponent(workerB);
    for (const name of ['beta', 'alpha', 'head']) {
      await manager.startComponent(name);
    }
    try {
      await manager.startComponent('worker-a');
      await manager.startComponent('worker-b');
      // Marked as the pass answers, not a microtask after.
      manager.once('lifecycle-manager:shutdown-completed', () => {
        didPassEnd = true;
      });
      await manager.stopAllComponents({ timeoutMS: 2000, haltOnStall: false });
      if (didCleanupAEndDuringPass) {
        checked++;
        expect({ ticks, alphaStops }).toEqual({ ticks, alphaStops: 1 });
      }
    } finally {
      gateA.resolve();
      gateB.resolve();
      await new Promise((resolve) => setTimeout(resolve, 40));
      await manager.stopAllComponents({ retryStalled: false });
      await logger.close();
    }
  }
  expect(checked).toBeGreaterThan(0);
}, 20_000);

test('a stalled component skipped for a concurrent stop keeps its dependencies up until the pass retries it', async () => {
  let checked = 0;
  for (let ticks = 0; ticks <= 40; ticks++) {
    const { logger, manager } = setup();
    const database = new Plain(logger, 'database');
    const head = new Plain(logger, 'head');
    const cache = new Plain(logger, 'cache', ['database']);
    const worker = new Plain(logger, 'worker', ['cache']);
    const workerStop = deferred();
    let isCacheBroken = true;
    let wasDatabaseUpAtRetry: boolean | undefined;
    worker.stop = () => workerStop.promise;
    cache.stop = () =>
      isCacheBroken
        ? Promise.reject(new Error('stop failed'))
        : Promise.resolve();
    cache.onShutdownForce = () => {
      if (isCacheBroken) {
        throw new Error('force failed');
      }
      wasDatabaseUpAtRetry = manager.isComponentRunning('database');
    };
    head.stop = () => {
      releaseAfter(workerStop, ticks);
      return Promise.resolve();
    };
    for (const component of [database, head, cache, worker]) {
      await manager.registerComponent(component);
      await manager.startComponent(component.getName());
    }
    try {
      await manager.stopComponent('cache', {
        allowStopWithRunningDependents: true,
      });
      expect(manager.getStalledComponentNames()).toEqual(['cache']);
      isCacheBroken = false;
      const workerStopping = manager.stopComponent('worker');
      await manager.stopAllComponents({
        timeoutMS: 2000,
        retryStalled: true,
        haltOnStall: true,
      });
      await workerStopping;
      if (wasDatabaseUpAtRetry !== undefined) {
        checked++;
        expect({ ticks, wasDatabaseUpAtRetry }).toEqual({
          ticks,
          wasDatabaseUpAtRetry: true,
        });
      }
    } finally {
      workerStop.resolve();
      isCacheBroken = false;
      await manager.stopAllComponents({ retryStalled: true });
      await logger.close();
    }
  }
  expect(checked).toBeGreaterThan(0);
});

test('a shutdown waits for a concurrent stop it reaches while going back to skipped dependencies', async () => {
  let checked = 0;
  for (let ticks = 0; ticks <= 20; ticks++) {
    const { logger, manager } = setup();
    const database = new Plain(logger, 'database');
    const cache = new Plain(logger, 'cache', ['database']);
    const worker = new Plain(logger, 'worker', ['cache']);
    const head = new Plain(logger, 'head');
    const gate = deferred();
    const cacheStop = deferred();
    let didPassEnd = false;
    let wasWorkerStoppedDuringPass = false;
    worker.start = () => gate.promise;
    worker.stop = async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      wasWorkerStoppedDuringPass = !didPassEnd;
      setTimeout(() => cacheStop.resolve(), 20);
    };
    Object.defineProperty(worker, 'startupTimeoutMS', { value: 10 });
    cache.stop = () => cacheStop.promise;
    head.stop = () => {
      releaseAfter(gate, ticks);
      return Promise.resolve();
    };
    await manager.registerComponent(database);
    await manager.registerComponent(cache);
    await manager.registerComponent(worker);
    await manager.registerComponent(head);
    await manager.startComponent('database');
    await manager.startComponent('cache');
    await manager.startComponent('head');
    try {
      expect((await manager.startComponent('worker')).code).toBe(
        'component_startup_timeout',
      );
      const cacheStopping = manager.stopComponent('cache', {
        allowStopWithRunningDependents: true,
      });
      const result = await manager.stopAllComponents({ timeoutMS: 2000 });
      didPassEnd = true;
      await cacheStopping;
      if (wasWorkerStoppedDuringPass) {
        checked++;
        expect({ ticks, code: result.code }).toEqual({
          ticks,
          code: undefined,
        });
        expect(manager.getRunningComponentNames()).toEqual([]);
      }
    } finally {
      gate.resolve();
      cacheStop.resolve();
      await new Promise((resolve) => setTimeout(resolve, 60));
      await manager.stopAllComponents();
      await logger.close();
    }
  }
  expect(checked).toBeGreaterThan(0);
});

test('a start that fulfills just past the bulk startup deadline cannot be started again before its late cleanup', async () => {
  const { logger, manager } = setup();
  const worker = new Plain(logger, 'worker');
  const events: string[] = [];
  worker.start = () => {
    events.push('start');
    if (events.length === 1) {
      const until = Date.now() + 250;
      while (Date.now() < until) {
        // Spend the bulk budget synchronously, then fulfill. The budget is wide enough
        // for the startup's own setup on a slow runner, which counts against it too.
      }
    }
    return Promise.resolve();
  };
  worker.stop = () => {
    events.push('stop');
    return Promise.resolve();
  };
  await manager.registerComponent(worker);
  try {
    const bulk = await manager.startAllComponents({ timeoutMS: 100 });
    expect(bulk.success).toBe(false);
    await manager.startComponent('worker');
    // The late cleanup stops the first start before any second start() runs.
    expect(events.slice(0, 2)).toEqual(['start', 'stop']);
  } finally {
    await manager.stopAllComponents();
    await logger.close();
  }
});

// A dependency read the shutdown pass makes, rather than the dependents check of the
// stop a settled start runs on its own: that stop reads its active dependents' getters
// as any individual stop does.
function countsAsPassRead(): number {
  const limit = Error.stackTraceLimit;
  Error.stackTraceLimit = 100;
  const stack = new Error().stack ?? '';
  Error.stackTraceLimit = limit;
  return stack.includes('checkIndividualStopDependents') ? 0 : 1;
}

test('a shutdown that timed out while joining a start reads no dependencies once that start settles', async () => {
  const { logger, manager } = setup();
  const database = new Plain(logger, 'database');
  const worker = new Plain(logger, 'worker', ['database']);
  const other = new Plain(logger, 'other');
  const gate = deferred();
  worker.start = () => gate.promise;
  await manager.registerComponent(database);
  await manager.registerComponent(worker);
  await manager.registerComponent(other);
  await manager.startComponent('database');
  const starting = manager.startComponent('worker');
  try {
    const result = await manager.stopAllComponents({ timeoutMS: 20 });
    expect(result.code).toBe('shutdown_timeout');
    // A start begun since cancels the follow-up shutdown, which would read them anew.
    await manager.startComponent('other');
    let reads = 0;
    for (const component of [database, worker]) {
      const original = component.getDependencies.bind(component);
      component.getDependencies = () => {
        reads += countsAsPassRead();
        return original();
      };
    }
    gate.resolve();
    await starting;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(reads).toBe(0);
  } finally {
    gate.resolve();
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a start-timeout listener cannot start again a start that fulfilled past the bulk deadline before its late cleanup', async () => {
  const { logger, manager } = setup();
  const worker = new Plain(logger, 'worker');
  const events: string[] = [];
  let retry: Promise<unknown> | undefined;
  worker.start = () => {
    events.push('start');
    if (events.length === 1) {
      const until = Date.now() + 250;
      while (Date.now() < until) {
        // Spend the bulk budget synchronously, then fulfill. The budget is wide enough
        // for the startup's own setup on a slow runner, which counts against it too.
      }
    }
    return Promise.resolve();
  };
  worker.stop = () => {
    events.push('stop');
    return Promise.resolve();
  };
  manager.on('component:start-timeout', () => {
    retry ??= manager.startComponent('worker', {
      allowDuringBulkStartup: true,
    });
  });
  await manager.registerComponent(worker);
  try {
    await manager.startAllComponents({ timeoutMS: 100 });
    await retry;
    expect(events[0]).toBe('start');
    expect(events[1]).toBe('stop');
  } finally {
    await new Promise((resolve) => setTimeout(resolve, 20));
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a shutdown that timed out while joining a start does not walk a late cleanup that began meanwhile', async () => {
  const { logger, manager } = setup();
  const database = new Plain(logger, 'database');
  const first = new Plain(logger, 'first', ['database']);
  const late = new Plain(logger, 'late', ['database']);
  const firstGate = deferred();
  const lateGate = deferred();
  first.start = () => firstGate.promise;
  late.start = () => lateGate.promise;
  Object.defineProperty(late, 'startupTimeoutMS', { value: 10 });
  late.stop = () => new Promise<void>((resolve) => setTimeout(resolve, 60));
  const other = new Plain(logger, 'other');
  for (const component of [database, first, late, other]) {
    await manager.registerComponent(component);
  }
  await manager.startComponent('database');
  const starting = manager.startComponent('first');
  expect((await manager.startComponent('late')).code).toBe(
    'component_startup_timeout',
  );
  try {
    const result = await manager.stopAllComponents({ timeoutMS: 30 });
    expect(result.code).toBe('shutdown_timeout');
    // A start begun since cancels the follow-up shutdown, which would read them anew.
    await manager.startComponent('other');
    let reads = 0;
    const original = late.getDependencies.bind(late);
    late.getDependencies = () => {
      reads += countsAsPassRead();
      return original();
    };
    lateGate.resolve();
    await new Promise((resolve) => setTimeout(resolve, 5));
    firstGate.resolve();
    await starting;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(reads).toBe(0);
  } finally {
    firstGate.resolve();
    lateGate.resolve();
    await new Promise((resolve) => setTimeout(resolve, 80));
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a shutdown with haltOnStall halts when a late cleanup it joined stalls', async () => {
  let checked = 0;
  for (let ticks = 0; ticks <= 20; ticks++) {
    const { logger, manager } = setup();
    // `database` is unrelated to `worker`, but needed by `idle`, whose start is still
    // running as the pass begins: so it is stopped after `cache`.
    const database = new Plain(logger, 'database');
    const idle = new Plain(logger, 'idle', ['database']);
    const cache = new Plain(logger, 'cache');
    const worker = new Plain(logger, 'worker', ['cache']);
    const head = new Plain(logger, 'head');
    const gate = deferred();
    let databaseStops = 0;
    let didWorkerStall = false;
    worker.start = () => gate.promise;
    Object.defineProperty(worker, 'startupTimeoutMS', { value: 10 });
    worker.stop = async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      throw new Error('stop failed');
    };
    worker.onShutdownForce = () => {
      didWorkerStall = true;
      throw new Error('force failed');
    };
    database.stop = () => {
      if (didWorkerStall) {
        databaseStops++;
      }
      return Promise.resolve();
    };
    head.stop = () => {
      releaseAfter(gate, ticks);
      return Promise.resolve();
    };
    await manager.registerComponent(database);
    await manager.registerComponent(cache);
    await manager.registerComponent(worker);
    await manager.registerComponent(idle);
    await manager.registerComponent(head);
    idle.start = () => new Promise<void>((resolve) => setTimeout(resolve, 5));
    await manager.startComponent('database');
    await manager.startComponent('cache');
    await manager.startComponent('head');
    try {
      expect((await manager.startComponent('worker')).code).toBe(
        'component_startup_timeout',
      );
      const idleStarting = manager.startComponent('idle');
      await manager.stopAllComponents({ timeoutMS: 2000, haltOnStall: true });
      await idleStarting;
      if (
        didWorkerStall &&
        manager.getStalledComponentNames().includes('worker')
      ) {
        checked++;
        expect({ ticks, databaseStops }).toEqual({ ticks, databaseStops: 0 });
      }
    } finally {
      gate.resolve();
      await new Promise((resolve) => setTimeout(resolve, 40));
      worker.stop = () => Promise.resolve();
      worker.onShutdownForce = () => {};
      await manager.stopAllComponents({ retryStalled: true });
      await logger.close();
    }
  }
  expect(checked).toBeGreaterThan(0);
});

test('under haltOnStall without retries, a component that stalls while skipped keeps its dependencies up', async () => {
  const { logger, manager } = setup();
  const database = new Plain(logger, 'database');
  const separator = new Plain(logger, 'separator');
  const cache = new Plain(logger, 'cache', ['database']);
  const worker = new Plain(logger, 'worker', ['cache']);
  const head = new Plain(logger, 'head');
  const workerStop = deferred();
  const cacheStop = deferred();
  let cacheStopping: Promise<unknown> | undefined;
  let workerStopping: Promise<unknown> | undefined;
  let wasCacheStalledAtDatabaseStop: boolean | undefined;
  worker.stop = () => workerStop.promise;
  cache.stop = () => cacheStop.promise;
  cache.onShutdownForce = () => {
    throw new Error('force failed');
  };
  database.stop = () => {
    wasCacheStalledAtDatabaseStop = manager
      .getStalledComponentNames()
      .includes('cache');
    return Promise.resolve();
  };
  // `head` is stopped first: the cache's own stop stalls under it.
  head.stop = async () => {
    cacheStop.reject(new Error('stop failed'));
    await cacheStopping;
  };
  // Stopped after the pass skipped `cache` for `worker`'s stop: `worker` settles here.
  separator.stop = async () => {
    workerStop.resolve();
    await workerStopping;
  };
  for (const component of [database, separator, cache, worker, head]) {
    await manager.registerComponent(component);
    await manager.startComponent(component.getName());
  }
  try {
    workerStopping = manager.stopComponent('worker');
    cacheStopping = manager.stopComponent('cache', {
      allowStopWithRunningDependents: true,
    });
    await manager.stopAllComponents({
      timeoutMS: 2000,
      retryStalled: false,
      haltOnStall: true,
    });
    expect(manager.getStalledComponentNames()).toEqual(['cache']);
    expect(wasCacheStalledAtDatabaseStop).toBeUndefined();
    expect(manager.isComponentRunning('database')).toBe(true);
  } finally {
    workerStop.resolve();
    cache.stop = () => Promise.resolve();
    cache.onShutdownForce = () => {};
    await manager.stopAllComponents({ retryStalled: true });
    await logger.close();
  }
});

test('a shutdown joins a late cleanup that begins while it waits for a concurrent stop on its way back', async () => {
  let checked = 0;
  for (let ticks = 0; ticks <= 20; ticks++) {
    const { logger, manager } = setup();
    const cache = new Plain(logger, 'cache');
    const worker = new Plain(logger, 'worker', ['cache']);
    const other = new Plain(logger, 'other');
    const head = new Plain(logger, 'head');
    const gate = deferred();
    const otherGate = deferred();
    const cacheStop = deferred();
    let didPassEnd = false;
    let didOtherCleanupBeginDuringPass = false;
    worker.start = () => gate.promise;
    other.start = () => otherGate.promise;
    for (const late of [worker, other]) {
      Object.defineProperty(late, 'startupTimeoutMS', { value: 10 });
    }
    worker.stop = async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      setTimeout(() => cacheStop.resolve(), 10);
    };
    other.stop = async () => {
      didOtherCleanupBeginDuringPass = !didPassEnd;
      await new Promise((resolve) => setTimeout(resolve, 20));
    };
    cache.stop = async () => {
      await cacheStop.promise;
      otherGate.resolve();
    };
    head.stop = () => {
      releaseAfter(gate, ticks);
      return Promise.resolve();
    };
    for (const component of [cache, worker, other, head]) {
      await manager.registerComponent(component);
    }
    await manager.startComponent('cache');
    await manager.startComponent('head');
    try {
      await manager.startComponent('worker');
      await manager.startComponent('other');
      const cacheStopping = manager.stopComponent('cache', {
        allowStopWithRunningDependents: true,
      });
      const result = await manager.stopAllComponents({ timeoutMS: 2000 });
      didPassEnd = true;
      await cacheStopping;
      if (didOtherCleanupBeginDuringPass) {
        checked++;
        expect({ ticks, code: result.code }).toEqual({
          ticks,
          code: undefined,
        });
      }
    } finally {
      gate.resolve();
      otherGate.resolve();
      cacheStop.resolve();
      await new Promise((resolve) => setTimeout(resolve, 60));
      await manager.stopAllComponents();
      await logger.close();
    }
  }
  expect(checked).toBeGreaterThan(0);
});

test('a shutdown retries a stall whose forced start timed out and then rejected while the pass waited for it', async () => {
  const { logger, manager } = setup();
  const database = new Plain(logger, 'database');
  const worker = new Plain(logger, 'worker', ['database']);
  const forcedStart = deferred();
  let forceCalls = 0;
  worker.stop = () => Promise.reject(new Error('stop failed'));
  worker.onShutdownForce = () => {
    forceCalls++;
    if (forceCalls === 1) {
      throw new Error('force failed');
    }
  };
  await manager.registerComponent(database);
  await manager.registerComponent(worker);
  await manager.startComponent('database');
  await manager.startComponent('worker');
  try {
    await manager.stopComponent('worker');
    expect(manager.getStalledComponentNames()).toEqual(['worker']);
    worker.start = () => forcedStart.promise;
    Object.defineProperty(worker, 'startupTimeoutMS', { value: 10 });
    expect(
      (await manager.startComponent('worker', { forceStalled: true })).code,
    ).toBe('component_startup_timeout');
    setTimeout(() => forcedStart.reject(new Error('start failed')), 10);
    const result = await manager.stopAllComponents({
      timeoutMS: 2000,
      retryStalled: true,
      haltOnStall: true,
      waitForAbandonedStarts: true,
    });
    expect(forceCalls).toBe(2);
    expect(result.success).toBe(true);
    expect(manager.isComponentRunning('database')).toBe(false);
  } finally {
    forcedStart.resolve();
    worker.onShutdownForce = () => {};
    await manager.stopAllComponents({ retryStalled: true });
    await logger.close();
  }
});

test('a shutdown with haltOnStall halts when a late cleanup it joined is refused for invalid options', async () => {
  let checked = 0;
  for (let ticks = 0; ticks <= 20; ticks++) {
    const { logger, manager } = setup();
    // `database` is unrelated to `worker`, but needed by `idle`, whose start is still
    // running as the pass begins: so it is stopped after `cache`.
    const database = new Plain(logger, 'database');
    const idle = new Plain(logger, 'idle', ['database']);
    const cache = new Plain(logger, 'cache');
    const worker = new Plain(logger, 'worker', ['cache']);
    const head = new Plain(logger, 'head');
    const gate = deferred();
    let databaseStops = 0;
    worker.start = () => gate.promise;
    Object.defineProperty(worker, 'startupTimeoutMS', { value: 10 });
    database.stop = () => {
      databaseStops++;
      return Promise.resolve();
    };
    head.stop = () => {
      releaseAfter(gate, ticks);
      return Promise.resolve();
    };
    await manager.registerComponent(database);
    await manager.registerComponent(cache);
    await manager.registerComponent(worker);
    await manager.registerComponent(idle);
    await manager.registerComponent(head);
    idle.start = () => new Promise<void>((resolve) => setTimeout(resolve, 5));
    await manager.startComponent('database');
    await manager.startComponent('cache');
    await manager.startComponent('head');
    try {
      expect((await manager.startComponent('worker')).code).toBe(
        'component_startup_timeout',
      );
      Object.defineProperty(worker, 'shutdownGracefulTimeoutMS', {
        value: -1,
        configurable: true,
      });
      const idleStarting = manager.startComponent('idle');
      await manager.stopAllComponents({ timeoutMS: 2000, haltOnStall: true });
      await idleStarting;
      if (manager.isComponentRunning('worker')) {
        checked++;
        expect({ ticks, databaseStops }).toEqual({ ticks, databaseStops: 0 });
      }
    } finally {
      gate.resolve();
      Object.defineProperty(worker, 'shutdownGracefulTimeoutMS', {
        value: 1000,
        configurable: true,
      });
      await manager.stopAllComponents({ retryStalled: true });
      await logger.close();
    }
  }
  expect(checked).toBeGreaterThan(0);
});

test('a shutdown with haltOnStall stops waiting on starts once the stop of a start it joined stalls', async () => {
  const { logger, manager } = setup();
  const database = new Plain(logger, 'database');
  const worker = new Plain(logger, 'worker', ['database']);
  const slow = new Plain(logger, 'slow');
  const workerStart = deferred();
  const slowStart = deferred();
  worker.start = () => workerStart.promise;
  worker.stop = () => Promise.reject(new Error('stop failed'));
  worker.onShutdownForce = () => {
    throw new Error('force failed');
  };
  slow.start = () => slowStart.promise;
  for (const component of [worker, slow]) {
    Object.defineProperty(component, 'startupTimeoutMS', { value: 0 });
  }
  // Joined in shutdown order: `worker` before `slow`.
  await manager.registerComponent(database);
  await manager.registerComponent(slow);
  await manager.registerComponent(worker);
  await manager.startComponent('database');
  const workerStarting = manager.startComponent('worker');
  const slowStarting = manager.startComponent('slow');
  try {
    const startedAt = Date.now();
    const shutdown = manager.stopAllComponents({
      timeoutMS: 2000,
      haltOnStall: true,
    });
    // `worker` comes up under the pass, which joins it first: its stop stalls.
    workerStart.resolve();
    const result = await shutdown;
    // Halted with `slow` still starting: reported unfinished, not waited out.
    expect(result.code).toBe('cleanup_incomplete');
    expect(result.stalledComponents.map((stall) => stall.name)).toEqual([
      'worker',
    ]);
    expect(Date.now() - startedAt).toBeLessThan(1000);
    expect(manager.getStalledComponentNames()).toEqual(['worker']);
    expect(manager.isComponentRunning('database')).toBe(true);
  } finally {
    slowStart.resolve();
    await workerStarting;
    await slowStarting;
    worker.stop = () => Promise.resolve();
    worker.onShutdownForce = () => {};
    await manager.stopAllComponents({ retryStalled: true });
    await logger.close();
  }
});

test.each([false, true])(
  'allowStopWithPendingStarts does not wait for the abandoned forced start of a stall, with waitForAbandonedStarts %p',
  async (shouldWaitForAbandonedStarts) => {
    const { logger, manager } = setup();
    const worker = new Plain(logger, 'worker');
    const forcedStart = deferred();
    worker.stop = () => Promise.reject(new Error('stop failed'));
    worker.onShutdownForce = () => {
      throw new Error('force failed');
    };
    await manager.registerComponent(worker);
    await manager.startComponent('worker');
    try {
      await manager.stopComponent('worker');
      worker.start = () => forcedStart.promise;
      Object.defineProperty(worker, 'startupTimeoutMS', { value: 10 });
      expect(
        (await manager.startComponent('worker', { forceStalled: true })).code,
      ).toBe('component_startup_timeout');
      const startedAt = Date.now();
      const result = await manager.stopAllComponents({
        timeoutMS: 2000,
        allowStopWithPendingStarts: true,
        waitForAbandonedStarts: shouldWaitForAbandonedStarts,
      });
      expect(result.code).toBe('cleanup_incomplete');
      expect(Date.now() - startedAt).toBeLessThan(1000);
    } finally {
      forcedStart.reject(new Error('start failed'));
      worker.stop = () => Promise.resolve();
      worker.onShutdownForce = () => {};
      await manager.stopAllComponents({ retryStalled: true });
      await logger.close();
    }
  },
);

test('a stop or restart asked from a component:starting listener answers component_already_starting', async () => {
  const { logger, manager } = setup();
  const worker = new Plain(logger, 'worker');
  await manager.registerComponent(worker);
  const codes: Array<string | undefined> = [];
  let isAsking = true;
  manager.on('component:starting', () => {
    if (!isAsking) {
      return;
    }
    isAsking = false;
    void manager.stopComponent('worker').then((result) => {
      codes.push(`stop ${result.code}`);
    });
    void manager.restartComponent('worker').then((result) => {
      codes.push(`restart ${result.code}`);
    });
  });

  try {
    expect((await manager.startComponent('worker')).success).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(codes.sort()).toEqual([
      'restart component_already_starting',
      'stop component_already_starting',
    ]);
    expect(manager.isComponentRunning('worker')).toBe(true);
  } finally {
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a stop or restart asked from the starting listener of a forced start still answers component_stalled', async () => {
  const { logger, manager } = setup();
  const stuck = new Stalls(logger, 'stuck');
  await manager.registerComponent(stuck);
  await manager.startComponent('stuck');
  await manager.stopComponent('stuck');
  expect(manager.getStalledComponents().map(({ name }) => name)).toEqual([
    'stuck',
  ]);
  const codes: Array<string | undefined> = [];
  let isAsking = true;
  manager.on('component:starting', () => {
    if (!isAsking) {
      return;
    }
    isAsking = false;
    void manager.stopComponent('stuck').then((result) => {
      codes.push(`stop ${result.code}`);
    });
    void manager.restartComponent('stuck').then((result) => {
      codes.push(`restart ${result.code}`);
    });
  });

  try {
    await manager.startComponent('stuck', { forceStalled: true });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(codes.sort()).toEqual([
      'restart component_stalled',
      'stop component_stalled',
    ]);
  } finally {
    await logger.close();
  }
});
