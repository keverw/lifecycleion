import { describe, test, expect, spyOn } from 'bun:test';
import { Logger } from '../logger';
import { ArraySink } from '../logger/sinks/array';
import { BaseComponent } from './base-component';
import { LifecycleManager } from './lifecycle-manager';
import { testMS } from '../internal/time-test-utils';
import { sleep } from '../sleep';
import { deferred } from './test-helpers';

function setup() {
  const logger = new Logger({
    sinks: [new ArraySink()],
    callProcessExit: false,
  });
  return {
    logger,
    manager: new LifecycleManager({ logger, shutdownWarningTimeoutMS: -1 }),
  };
}

describe('Bulk deadlines, broadcasts, and signals', () => {
  test.each(['triggerReload', 'triggerInfo', 'triggerDebug'] as const)(
    '%s skips stop in flight after bulk timeout',
    async (trigger) => {
      const { logger, manager } = setup();
      const gate = deferred();
      let calls = 0;
      class Component extends BaseComponent {
        public start() {}
        public stop() {
          return gate.promise;
        }
        public onReload() {
          calls++;
        }
        public onInfo() {
          calls++;
        }
        public onDebug() {
          calls++;
        }
      }
      await manager.registerComponent(
        new Component(logger, { name: 'target', shutdownGracefulTimeoutMS: 0 }),
      );
      await manager.startAllComponents();
      const shutdown = await manager.stopAllComponents({
        timeoutMS: testMS(30),
      });
      try {
        expect(shutdown.timedOut).toBe(true);
        expect(manager.getComponentStatus('target')?.state).toBe('stopping');
        expect((await manager[trigger]()).results).toEqual([]);
        expect(calls).toBe(0);
      } finally {
        gate.resolve();
        await sleep(10);
      }
    },
  );

  test('broadcast rechecks targets after earlier callbacks and synchronous events', async () => {
    const { logger, manager } = setup();
    const first = deferred();
    let calls = 0;
    class Component extends BaseComponent {
      public start() {}
      public stop() {}
      public onReload() {
        if (this.getName() === 'first') {
          return first.promise;
        }
        calls++;
      }
    }
    await manager.registerComponent(new Component(logger, { name: 'first' }));
    await manager.registerComponent(new Component(logger, { name: 'second' }));
    await manager.startAllComponents();
    const broadcast = manager.triggerReload();
    await sleep(1);
    await manager.stopComponent('second');
    first.resolve();
    await broadcast;
    expect(calls).toBe(0);
    await manager.startComponent('second');
    manager.on<{ name: string }>('component:reload-started', ({ name }) => {
      if (name === 'second') {
        void manager.stopComponent(name);
      }
    });
    await manager.triggerReload();
    expect(calls).toBe(0);
    await manager.stopAllComponents();
  });

  test.each(
    [false, true].flatMap((doesOwnCleanup) =>
      (['cleanup', 'restart', 'replace'] as const).map((recovery) => ({
        doesOwnCleanup,
        recovery,
      })),
    ),
  )(
    'bulk deadline permits recovery and handles late completion (%p)',
    async ({ doesOwnCleanup, recovery }) => {
      const { logger, manager } = setup();
      const gate = deferred();
      let starts = 0,
        stops = 0,
        aborts = 0;
      class Component extends BaseComponent {
        public start(signal: AbortSignal) {
          starts++;
          signal.addEventListener('abort', () => {
            aborts++;
          });
          return starts === 1 ? gate.promise : undefined;
        }
        public stop() {
          stops++;
        }
      }
      // A bulk deadline's late start is cleaned up by the manager unless the component
      // owns that cleanup.
      const component = new Component(logger, {
        name: 'hung',
        startupTimeoutMS: 0,
        ownsLateStartCleanup: doesOwnCleanup,
      });
      await manager.registerComponent(component);
      // The first start never settles before the gate opens in the finally block, so
      // only the bulk deadline can settle the call. The sentinel stands in for
      // that hang, far past the deadline and inside the test timeout.
      let sentinel: ReturnType<typeof setTimeout> | undefined;
      const hung = new Promise<'hung'>((resolve) => {
        sentinel = setTimeout(() => resolve('hung'), testMS(400));
      });
      const result = await Promise.race([
        manager.startAllComponents({ timeoutMS: testMS(20) }),
        hung,
      ]);
      clearTimeout(sentinel);
      try {
        expect(result).not.toBe('hung');
        expect(result).toMatchObject({
          success: false,
          timedOut: true,
          code: 'startup_timeout',
          startedComponents: [],
        });
        await sleep(10);
        expect(starts).toBe(1);
        expect(aborts).toBe(1);
        if (recovery === 'replace') {
          expect((await manager.unregisterComponent('hung')).success).toBe(
            true,
          );
          await manager.registerComponent(
            new Component(logger, { name: 'hung' }),
          );
        }
        if (recovery === 'restart') {
          // One `start()` at a time: the same instance is not started again while its
          // abandoned start is still running.
          expect((await manager.startComponent('hung')).code).toBe(
            'component_already_starting',
          );
        } else if (recovery === 'replace') {
          expect((await manager.startComponent('hung')).success).toBe(true);
        }
        expect(stops).toBe(0);
      } finally {
        gate.resolve();
        await sleep(20);
      }
      if (recovery !== 'replace') {
        expect(stops).toBe(doesOwnCleanup ? 0 : 1);
        expect(manager.isComponentRunning('hung')).toBe(false);
        expect((await manager.startComponent('hung')).success).toBe(true);
      } else {
        // The old completion must not stop the replacement instance.
        expect(starts).toBe(2);
        expect(stops).toBe(0);
        expect(manager.isComponentRunning('hung')).toBe(true);
      }
      await manager.stopAllComponents();
    },
  );

  test('bulk deadline preserves prior successes and stops initiating dependents', async () => {
    const { logger, manager } = setup();
    const gate = deferred();
    const starts: string[] = [];
    class Component extends BaseComponent {
      public start() {
        starts.push(this.getName());
        if (this.getName() === 'hung') {
          return gate.promise;
        }
      }
      public stop() {}
    }
    await manager.registerComponent(new Component(logger, { name: 'ready' }));
    await manager.registerComponent(
      new Component(logger, {
        name: 'hung',
        dependencies: ['ready'],
        startupTimeoutMS: 0,
      }),
    );
    await manager.registerComponent(
      new Component(logger, { name: 'next', dependencies: ['hung'] }),
    );
    try {
      const result = await manager.startAllComponents({
        timeoutMS: testMS(20),
      });
      expect(result.startedComponents).toEqual(['ready']);
      expect(starts).toEqual(['ready', 'hung']);
      expect(manager.isComponentRunning('ready')).toBe(true);
    } finally {
      gate.resolve();
      await sleep(20);
      await manager.stopAllComponents();
    }
  });

  test('failure rollback outlives the startup deadline, blocks overlap, and preserves the failure', async () => {
    const { logger, manager } = setup();
    const gate = deferred();
    const rollbackStarted = deferred();
    class Component extends BaseComponent {
      public start() {
        if (this.getName() === 'fails') {
          throw new Error('startup failed');
        }
      }
      public stop() {
        rollbackStarted.resolve();
        return gate.promise;
      }
    }
    await manager.registerComponent(
      new Component(logger, { name: 'ready', shutdownGracefulTimeoutMS: 0 }),
    );
    await manager.registerComponent(
      new Component(logger, { name: 'fails', dependencies: ['ready'] }),
    );
    let isSettled = false;
    const startup = manager
      .startAllComponents({ timeoutMS: testMS(20) })
      .then((result) => {
        isSettled = true;
        return result;
      });
    try {
      await rollbackStarted.promise;
      await sleep(testMS(40));
      expect(isSettled).toBe(false);
      expect((await manager.startAllComponents()).code).toBe(
        'already_in_progress',
      );
    } finally {
      gate.resolve();
      await startup;
    }
    expect(await startup).toMatchObject({
      success: false,
      code: 'required_component_failed',
    });
    expect((await startup).error?.message).toBe('startup failed');
    expect(manager.isComponentRunning('ready')).toBe(false);
  });

  test('includeStopped cannot enter startup handlers', async () => {
    const { logger, manager } = setup();
    const gate = deferred();
    let calls = 0;
    class Component extends BaseComponent {
      public start() {
        return gate.promise;
      }
      public stop() {}
      public onMessage<T>() {
        calls++;
        return undefined as T;
      }
      public getValue<T>() {
        calls++;
        return { found: true, value: 1 as T };
      }
    }
    await manager.registerComponent(
      new Component(logger, { name: 'starting' }),
    );
    const start = manager.startComponent('starting');
    try {
      expect(
        (
          await manager.sendMessageToComponent(
            'starting',
            {},
            { includeStopped: true },
          )
        ).sent,
      ).toBe(false);
      expect(
        manager.getValue('starting', 'value', { includeStopped: true }).found,
      ).toBe(false);
      expect(calls).toBe(0);
    } finally {
      gate.resolve();
      await start;
      await manager.stopAllComponents();
    }
  });

  test('a throwing shutdown notification logger does not consume the signal', async () => {
    const { logger } = setup();
    const service = logger.service.bind(logger);
    let stops = 0;
    logger.service = (name) => {
      const scoped = service(name);
      const info = scoped.info.bind(scoped);
      scoped.info = (...args) => {
        if (args[0] === 'Shutdown signal received') {
          throw new Error('logger failed');
        }
        return info(...args);
      };
      return scoped;
    };
    const manager = new LifecycleManager({
      logger,
      shutdownWarningTimeoutMS: -1,
    });
    class Component extends BaseComponent {
      public start() {}
      public stop() {
        stops++;
      }
    }
    await manager.registerComponent(new Component(logger, { name: 'target' }));
    await manager.startAllComponents();
    const reports: Event[] = [];
    const onError = (event: Event) => {
      reports.push(event);
      event.preventDefault();
    };
    globalThis.addEventListener('error', onError);
    manager.attachSignals();
    try {
      process.emit('SIGTERM', 'SIGTERM');
      await sleep(20);
      expect(stops).toBe(1);
      expect(reports).toHaveLength(1);
    } finally {
      manager.detachSignals();
      globalThis.removeEventListener('error', onError);
      await manager.stopAllComponents();
    }
  });
});

test('late cleanup still runs when an abort listener immediately resolves start', async () => {
  const { logger, manager } = setup();
  const gate = deferred();
  let stops = 0;
  class Component extends BaseComponent {
    public start(signal: AbortSignal) {
      signal.addEventListener('abort', () => {
        gate.resolve();
      });
      return gate.promise;
    }
    public stop() {
      stops++;
    }
  }
  await manager.registerComponent(
    new Component(logger, { name: 'abort-resolves', startupTimeoutMS: 0 }),
  );
  expect(
    (await manager.startAllComponents({ timeoutMS: testMS(30) })).code,
  ).toBe('startup_timeout');
  await sleep(testMS(20));
  expect(stops).toBe(1);
  expect(manager.isComponentRunning('abort-resolves')).toBe(false);
});

test('bulk deadline skips later components after synchronous work exhausts the budget', async () => {
  const { logger, manager } = setup();
  const starts: string[] = [];
  class Component extends BaseComponent {
    public start() {
      starts.push(this.getName());
      const end = Date.now() + testMS(60);
      while (Date.now() < end) {
        /* Simulate synchronous startup work. */
      }
    }
    public stop() {}
  }
  await manager.registerComponent(new Component(logger, { name: 'first' }));
  await manager.registerComponent(
    new Component(logger, { name: 'second', dependencies: ['first'] }),
  );
  try {
    const result = await manager.startAllComponents({ timeoutMS: testMS(30) });
    expect(result.code).toBe('startup_timeout');
    expect(result.startedComponents).toEqual([]);
    await sleep(10);
    expect(manager.isComponentRunning('first')).toBe(false);
    expect(starts).toEqual(['first']);
  } finally {
    await manager.stopAllComponents();
  }
});

test('signals skip force-stop work still in flight', async () => {
  const { logger, manager } = setup();
  const gate = deferred();
  let calls = 0;
  class Component extends BaseComponent {
    public start() {}
    public stop() {
      throw new Error('force required');
    }
    public onShutdownForce() {
      return gate.promise;
    }
    public onReload() {
      calls++;
    }
  }
  await manager.registerComponent(
    new Component(logger, { name: 'force', shutdownForceTimeoutMS: 0 }),
  );
  await manager.startAllComponents();
  const stop = manager.stopComponent('force');
  try {
    await sleep(5);
    expect(manager.getComponentStatus('force')?.state).toBe('force-stopping');
    await manager.triggerReload();
    expect(calls).toBe(0);
  } finally {
    gate.resolve();
    await stop;
  }
});

test('a start resolving between the outer bulk deadline and inner timer is cleaned up', async () => {
  const { logger } = setup();
  const gate = deferred();
  let stops = 0;
  const timeoutMS = testMS(30);
  // Both timers are due at the same deadline, give or take a millisecond, so the inner
  // one is moved later: the start then always resolves between the two. By more than the
  // whole budget, as a pause while the outer one is set makes that one late too.
  const innerDelayMS = timeoutMS + 10;
  const setTimer = globalThis.setTimeout;
  const timers = spyOn(globalThis, 'setTimeout');
  const clears = spyOn(globalThis, 'clearTimeout');
  let innerTimer = 'not armed';
  let innerHandle: ReturnType<typeof setTimeout> | undefined;
  let innerTimerAsStartResolved: string | undefined;
  const service = logger.service.bind(logger);
  logger.service = (name) => {
    const scoped = service(name);
    const warn = scoped.warn.bind(scoped);
    scoped.warn = (...args) => {
      if (args[0] === 'Startup timeout exceeded, returning partial results') {
        innerTimerAsStartResolved = innerTimer;
        gate.resolve();
      }
      return warn(...args);
    };
    return scoped;
  };
  const manager = new LifecycleManager({
    logger,
    shutdownWarningTimeoutMS: -1,
  });
  class Component extends BaseComponent {
    public start() {
      // The next timer armed is this start's own.
      timers.mockImplementationOnce(((callback: () => void, ms: number) => {
        innerTimer = 'armed';
        innerHandle = setTimer(() => {
          innerTimer = 'fired';
          callback();
        }, ms + innerDelayMS);
        return innerHandle;
      }) as typeof setTimeout);
      return gate.promise;
    }
    public stop() {
      stops++;
    }
  }
  await manager.registerComponent(
    new Component(logger, { name: 'deadline-race', startupTimeoutMS: 0 }),
  );
  try {
    const result = await manager.startAllComponents({ timeoutMS });
    expect(result.code).toBe('startup_timeout');
    expect(result.startedComponents).toEqual([]);
    expect(innerTimerAsStartResolved).toBe('armed');
    await sleep(20);
    expect(clears.mock.calls.map(([timer]) => timer)).toContain(innerHandle);
    expect(manager.isComponentRunning('deadline-race')).toBe(false);
    expect(stops).toBe(1);
  } finally {
    timers.mockRestore();
    clears.mockRestore();
    gate.resolve();
    await manager.stopAllComponents();
  }
});

test('a throwing signal:shutdown listener is contained and shutdown continues', async () => {
  const { logger, manager } = setup();
  let stops = 0;
  class Component extends BaseComponent {
    public start() {}
    public stop() {
      stops++;
    }
  }
  await manager.registerComponent(new Component(logger, { name: 'target' }));
  await manager.startAllComponents();
  manager.on('signal:shutdown', () => {
    throw new Error('listener failed');
  });
  const reports: Event[] = [];
  const onError = (event: Event) => {
    reports.push(event);
    event.preventDefault();
  };
  globalThis.addEventListener('error', onError);
  manager.attachSignals();
  try {
    process.emit('SIGTERM', 'SIGTERM');
    await sleep(10);
    expect(stops).toBe(1);
    expect(reports).toHaveLength(1);
  } finally {
    manager.detachSignals();
    globalThis.removeEventListener('error', onError);
    await manager.stopAllComponents();
  }
});

test.each([false, true])(
  'records a promoted component before an expired timer can snapshot startup (microtask delay=%p)',
  async (useMicrotaskDelay) => {
    const { logger, manager } = setup();
    let didTimerRun = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    class Component extends BaseComponent {
      public start() {}
      public stop() {}
    }
    await manager.registerComponent(
      new Component(logger, { name: 'finished' }),
    );
    await manager.registerComponent(
      new Component(logger, { name: 'next', dependencies: ['finished'] }),
    );
    manager.once('component:started', () => {
      // Cross the deadline after the inner start has checked it. In the
      // microtask case this work sits ahead of the parent's await continuation.
      const exhaustBudget = (): void => {
        const end = Date.now() + testMS(120);
        while (Date.now() < end) {
          // Model expensive completion observers while a timer becomes due.
        }
      };
      if (useMicrotaskDelay) {
        queueMicrotask(exhaustBudget);
      } else {
        exhaustBudget();
      }
      timer = setTimeout(() => {
        didTimerRun = true;
      }, 0);
    });
    try {
      const result = await manager.startAllComponents({
        timeoutMS: testMS(100),
      });
      expect(result.code).toBe('startup_timeout');
      expect(result.startedComponents).toEqual(['finished']);
      expect(manager.isComponentRunning('finished')).toBe(true);
      expect(manager.isComponentRunning('next')).toBe(false);
      expect(didTimerRun).toBe(false);
    } finally {
      clearTimeout(timer);
      await manager.stopAllComponents();
    }
  },
);
