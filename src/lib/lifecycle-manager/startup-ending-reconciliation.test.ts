import { expect, test } from 'bun:test';
import { testMS } from '../internal/time-test-utils';
import { Logger } from '../logger';
import { BaseComponent } from './base-component';
import { LifecycleManager } from './lifecycle-manager';
import { coreOf, deferred, Plain, setup } from './test-helpers';

type Reporter = { reportUnexpectedStop: (error?: Error) => void };

test('an optional component that stops while the rollback awaits another stop is reported, and not rolled back', async () => {
  const { logger, manager } = setup();
  const cache = new Plain(logger, 'cache');
  Object.defineProperty(cache, 'optional', { value: true });
  const db = new Plain(logger, 'db');
  const api = new Plain(logger, 'api');
  const dbStopEntered = deferred();
  const dbStopGate = deferred();
  db.stop = () => {
    dbStopEntered.resolve();
    return dbStopGate.promise;
  };
  api.start = () => Promise.reject(new Error('api failed'));
  await manager.registerComponent(cache);
  await manager.registerComponent(db);
  await manager.registerComponent(api);
  const rolledBack: string[] = [];
  manager.on('component:startup-rollback', (data: { name: string }) => {
    rolledBack.push(data.name);
  });
  try {
    const startup = manager.startAllComponents();
    await dbStopEntered.promise;
    (cache as unknown as Reporter).reportUnexpectedStop();
    dbStopGate.resolve();
    const result = await startup;
    expect(result.code).toBe('required_component_failed');
    expect(result.failedOptionalComponents.map((entry) => entry.name)).toEqual([
      'cache',
    ]);
    expect(rolledBack).toEqual(['db']);
  } finally {
    dbStopGate.resolve();
    await logger.close();
  }
});

test('a bulk startup a shutdown interrupts reports the start rejection of an optional member that reported an unexpected stop', async () => {
  const { logger, manager } = setup();
  const cache = new Plain(logger, 'cache');
  Object.defineProperty(cache, 'optional', { value: true });
  const gate = deferred();
  cache.start = () => gate.promise;
  await manager.registerComponent(cache);
  const startup = manager.startAllComponents();
  try {
    await new Promise((resolve) => setTimeout(resolve, 5));
    (cache as unknown as Reporter).reportUnexpectedStop();
    const shutdown = manager.stopAllComponents();
    gate.reject(new Error('handshake failed'));
    const result = await startup;
    await shutdown;
    expect(result.code).toBe('shutdown_in_progress');
    expect(
      result.failedOptionalComponents.map((entry) => [
        entry.name,
        entry.error.message,
      ]),
    ).toEqual([['cache', 'handshake failed']]);
  } finally {
    gate.resolve();
    await logger.close();
  }
});

test('a force handler that stop() installs before failing runs at escalation', async () => {
  const { logger, manager } = setup();
  let forceCalls = 0;
  class Late extends BaseComponent {
    public async start(): Promise<void> {}
    public stop(): Promise<void> {
      (this as { onShutdownForce?: () => void }).onShutdownForce = () => {
        forceCalls++;
      };
      return Promise.reject(new Error('stop failed'));
    }
  }
  const late = new Late(logger, { name: 'late' });
  await manager.registerComponent(late);
  try {
    await manager.startComponent('late');
    const result = await manager.stopComponent('late');
    expect(forceCalls).toBe(1);
    expect(result.success).toBe(true);
    expect(manager.getStalledComponents()).toEqual([]);
  } finally {
    await logger.close();
  }
});

test("without keepStuckDependencies, a shutdown begun when a start owning its late cleanup times out warns that start's dependencies, and stops them", async () => {
  const { logger, manager } = setup({
    shutdownWarningTimeoutMS: testMS(50),
    shutdownOptions: { keepStuckDependencies: false },
  });
  const db = new Plain(logger, 'db');
  let dbWarnings = 0;
  (db as unknown as { onShutdownWarning: () => void }).onShutdownWarning =
    () => {
      dbWarnings++;
    };
  const gate = deferred();
  class Hung extends BaseComponent {
    public start(): Promise<void> {
      return gate.promise;
    }
    public async stop(): Promise<void> {}
  }
  const api = new Hung(logger, {
    name: 'api',
    dependencies: ['db'],
    startupTimeoutMS: 20,
    ownsLateStartCleanup: true,
  });
  await manager.registerComponent(db);
  await manager.registerComponent(api);
  let shutdown: Promise<unknown> | undefined;
  manager.on('component:start-timeout', () => {
    shutdown = manager.stopAllComponents();
  });
  try {
    await manager.startComponent('db');
    await manager.startComponent('api');
    expect(shutdown).toBeDefined();
    await shutdown;
    expect(dbWarnings).toBe(1);
    expect(manager.isComponentRunning('db')).toBe(false);
  } finally {
    gate.resolve();
    await logger.close();
  }
});

test('a bulk startup a shutdown interrupts keeps the error an optional member reported, over a later start rejection', async () => {
  const { logger, manager } = setup();
  const cache = new Plain(logger, 'cache');
  Object.defineProperty(cache, 'optional', { value: true });
  const gate = deferred();
  cache.start = () => gate.promise;
  await manager.registerComponent(cache);
  const startup = manager.startAllComponents();
  try {
    await new Promise((resolve) => setTimeout(resolve, 5));
    (cache as unknown as Reporter).reportUnexpectedStop(
      new Error('cache disconnected'),
    );
    const shutdown = manager.stopAllComponents();
    gate.reject(new Error('handshake failed'));
    const result = await startup;
    await shutdown;
    expect(
      result.failedOptionalComponents.map((entry) => [
        entry.name,
        entry.error.message,
      ]),
    ).toEqual([['cache', 'cache disconnected']]);
  } finally {
    gate.resolve();
    await logger.close();
  }
});

test('a bulk startup a shutdown interrupts keeps the error an optional member reported once started, over the shutdown answer', async () => {
  const { logger, manager } = setup();
  const cache = new Plain(logger, 'cache');
  Object.defineProperty(cache, 'optional', { value: true });
  const gate = deferred();
  cache.start = () => gate.promise;
  await manager.registerComponent(cache);
  manager.on('component:started', () => {
    (cache as unknown as Reporter).reportUnexpectedStop(
      new Error('cache disconnected'),
    );
  });
  const startup = manager.startAllComponents();
  try {
    await new Promise((resolve) => setTimeout(resolve, 5));
    const shutdown = manager.stopAllComponents();
    gate.resolve();
    const result = await startup;
    await shutdown;
    expect(result.code).toBe('shutdown_in_progress');
    expect(
      result.failedOptionalComponents.map((entry) => [
        entry.name,
        entry.error.message,
      ]),
    ).toEqual([['cache', 'cache disconnected']]);
  } finally {
    gate.resolve();
    await logger.close();
  }
});

test.each([
  ['no unexpected stops are pending', 'none'],
  [
    'a required member reported an unexpected stop before its start rejected',
    'required',
  ],
  [
    'an optional member reported an unexpected stop before its start rejected',
    'optional',
  ],
] as const)(
  'a rollback skips reconciliation when %s',
  async (_label, reporter) => {
    const { logger, manager } = setup();
    for (const name of ['a', 'b', 'c', 'd']) {
      await manager.registerComponent(new Plain(logger, name));
    }
    if (reporter === 'optional') {
      const cache = new Plain(logger, 'cache');
      Object.defineProperty(cache, 'optional', { value: true });
      cache.start = () => {
        (cache as unknown as Reporter).reportUnexpectedStop();
        return Promise.reject(new Error('cache failed'));
      };
      await manager.registerComponent(cache);
    }
    const failing = new Plain(logger, 'failing');
    failing.start = () => {
      if (reporter === 'required') {
        (failing as unknown as Reporter).reportUnexpectedStop();
      }
      return Promise.reject(new Error('failing failed'));
    };
    await manager.registerComponent(failing);
    const unexpectedStops = coreOf(manager).unexpectedStops;
    const consume =
      unexpectedStops.consumeUnexpectedStopsDuringStartup.bind(unexpectedStops);
    let calls = 0;
    let isRollingBack = false;
    manager.on('component:startup-rollback', () => {
      isRollingBack = true;
    });
    unexpectedStops.consumeUnexpectedStopsDuringStartup = (...args) => {
      if (isRollingBack) {
        calls++;
      }
      return consume(...args);
    };
    try {
      const result = await manager.startAllComponents();
      expect(result.code).toBe('required_component_failed');
      expect(calls).toBe(0);
    } finally {
      await logger.close();
    }
  },
);

test('a rollback skips reconciliation when the only pending report is from a member the startup never reached', async () => {
  const { logger, manager } = setup();
  for (const name of ['a', 'b', 'c', 'd']) {
    await manager.registerComponent(new Plain(logger, name));
  }
  const api = new Plain(logger, 'api');
  const apiEntered = deferred();
  const apiGate = deferred();
  api.start = () => {
    apiEntered.resolve();
    return apiGate.promise;
  };
  await manager.registerComponent(api);
  const cache = new Plain(logger, 'cache');
  Object.defineProperty(cache, 'optional', { value: true });
  await manager.registerComponent(cache);
  const unexpectedStops = coreOf(manager).unexpectedStops;
  const consume =
    unexpectedStops.consumeUnexpectedStopsDuringStartup.bind(unexpectedStops);
  let calls = 0;
  let isRollingBack = false;
  manager.on('component:startup-rollback', () => {
    isRollingBack = true;
  });
  unexpectedStops.consumeUnexpectedStopsDuringStartup = (...args) => {
    if (isRollingBack) {
      calls++;
    }
    return consume(...args);
  };
  try {
    const startup = manager.startAllComponents();
    await apiEntered.promise;
    expect(
      (
        await manager.startComponent('cache', {
          allowDuringBulkStartup: true,
        })
      ).success,
    ).toBe(true);
    (cache as unknown as Reporter).reportUnexpectedStop(
      new Error('cache disconnected'),
    );
    apiGate.reject(new Error('api failed'));
    const result = await startup;
    expect(result.code).toBe('required_component_failed');
    expect(calls).toBe(0);
  } finally {
    apiGate.resolve();
    await logger.close();
  }
});

test('a bulk startup a shutdown interrupts keeps the error of an optional member it found already running', async () => {
  const { logger, manager } = setup();
  const first = new Plain(logger, 'first');
  const firstEntered = deferred();
  const firstGate = deferred();
  first.start = () => {
    firstEntered.resolve();
    return firstGate.promise;
  };
  const cache = new Plain(logger, 'cache');
  Object.defineProperty(cache, 'optional', { value: true });
  await manager.registerComponent(first);
  await manager.registerComponent(cache);
  const startup = manager.startAllComponents();
  try {
    await firstEntered.promise;
    // Started independently while the startup waits on `first`, then stopped with a
    // report still pending for this startup, and started again.
    const options = { allowDuringBulkStartup: true };
    expect((await manager.startComponent('cache', options)).success).toBe(true);
    (cache as unknown as Reporter).reportUnexpectedStop(
      new Error('cache disconnected'),
    );
    expect((await manager.startComponent('cache', options)).success).toBe(true);
    // The startup reads the status of `cache` as it answers it already running; the
    // shutdown begins before the startup accounts for that answer.
    let shutdown: Promise<unknown> | undefined;
    const getComponentStatus = manager.getComponentStatus.bind(manager);
    manager.getComponentStatus = (name) => {
      if (name === 'cache' && shutdown === undefined) {
        queueMicrotask(() => {
          shutdown = manager.stopAllComponents();
        });
      }
      return getComponentStatus(name);
    };
    firstGate.resolve();
    const result = await startup;
    await shutdown;
    expect(shutdown).toBeDefined();
    expect(result.code).toBe('shutdown_in_progress');
    expect(
      result.failedOptionalComponents.map((entry) => [
        entry.name,
        entry.error.message,
      ]),
    ).toEqual([['cache', 'cache disconnected']]);
  } finally {
    firstGate.resolve();
    await logger.close();
  }
});

test.each([0, 1, 2, 3, 4, 6, 8, 12])(
  "an optional component that stops %i microtasks after the rollback's completion log, while the startup is still active, is reported",
  async (microtasks) => {
    let onCompleted = (): void => {};
    const logger = new Logger({
      sinks: [
        {
          write: (entry): void => {
            if (entry.message === 'Rollback completed') {
              onCompleted();
            }
          },
        },
      ],
      callProcessExit: false,
    });
    const manager = new LifecycleManager({
      logger,
      shutdownWarningTimeoutMS: -1,
    });
    const cache = new Plain(logger, 'cache');
    Object.defineProperty(cache, 'optional', { value: true });
    const api = new Plain(logger, 'api');
    const apiEntered = deferred();
    const apiGate = deferred();
    api.start = () => {
      apiEntered.resolve();
      return apiGate.promise;
    };
    // Started on its own while the startup waits on `api`: it keeps `cache` running
    // through the rollback.
    const web = new BaseComponentWithDeps(logger, 'web', ['cache']);
    await manager.registerComponent(cache);
    await manager.registerComponent(api);
    await manager.registerComponent(web);
    let wasStartingAtReport = false;
    const reported = deferred();
    onCompleted = () => {
      onCompleted = () => {};
      const report = (): void => {
        wasStartingAtReport = manager.getStatus().isStarting;
        (cache as unknown as Reporter).reportUnexpectedStop(
          new Error('cache disconnected'),
        );
        reported.resolve();
      };
      if (microtasks === 0) {
        report();
        return;
      }
      // `.then(report)` is the last of the `microtasks` hops.
      let chain = Promise.resolve();
      for (let index = 1; index < microtasks; index++) {
        chain = chain.then(() => {});
      }
      void chain.then(report);
    };
    try {
      const startup = manager.startAllComponents();
      await apiEntered.promise;
      expect(
        (
          await manager.startComponent('web', {
            allowDuringBulkStartup: true,
          })
        ).success,
      ).toBe(true);
      apiGate.reject(new Error('api failed'));
      const result = await startup;
      await reported.promise;
      expect(result.code).toBe('required_component_failed');
      // Reported once the startup had answered, it is not this startup's to report.
      expect(
        result.failedOptionalComponents.map((entry) => [
          entry.name,
          entry.error.message,
        ]),
      ).toEqual(wasStartingAtReport ? [['cache', 'cache disconnected']] : []);
    } finally {
      apiGate.resolve();
      await logger.close();
    }
  },
);

class BaseComponentWithDeps extends BaseComponent {
  constructor(logger: Logger, name: string, dependencies: string[]) {
    super(logger, { name, dependencies });
  }
  public async start(): Promise<void> {}
  public async stop(): Promise<void> {}
}

test.each(
  [true, false].flatMap((isOptional) =>
    [0, 1, 2, 3, 4, 6, 8].map((microtasks) => [
      isOptional ? 'an optional' : 'a required',
      microtasks,
      isOptional,
    ]),
  ) as Array<[string, number, boolean]>,
)(
  '%s component that stops %i microtasks after it started, while a partial-state startup is still active, is reported',
  async (_kind, microtasks, isOptional) => {
    const { logger, manager } = setup();
    const optional = new Plain(logger, 'optional');
    Object.defineProperty(optional, 'optional', { value: isOptional });
    const optionalGate = deferred();
    const optionalEntered = deferred();
    optional.start = () => {
      optionalEntered.resolve();
      return optionalGate.promise;
    };
    // Started on its own while the startup waits on `optional`: the startup finds it
    // starting and ends as `partial_state`.
    const independent = new Plain(logger, 'independent');
    const independentGate = deferred();
    independent.start = () => independentGate.promise;
    await manager.registerComponent(optional);
    await manager.registerComponent(independent);
    let wasStartingAtReport = false;
    const reported = deferred();
    manager.on('component:started', (event) => {
      if ((event as { name: string }).name !== 'optional') {
        return;
      }
      const report = (): void => {
        wasStartingAtReport = manager.getStatus().isStarting;
        (optional as unknown as Reporter).reportUnexpectedStop(
          new Error('optional disconnected'),
        );
        reported.resolve();
      };
      if (microtasks === 0) {
        report();
        return;
      }
      // `.then(report)` is the last of the `microtasks` hops.
      let chain = Promise.resolve();
      for (let index = 1; index < microtasks; index++) {
        chain = chain.then(() => {});
      }
      void chain.then(report);
    });
    try {
      const startup = manager.startAllComponents();
      await optionalEntered.promise;
      const independentStart = manager.startComponent('independent', {
        allowDuringBulkStartup: true,
      });
      optionalGate.resolve();
      const result = await startup;
      await reported.promise;
      // A required stop the start loop meets itself fails the startup before the
      // independent start is reached.
      if (!isOptional && result.code === 'component_unexpected_stop') {
        expect(result.error?.message).toBe('optional disconnected');
        return;
      }
      expect(result.code).toBe('partial_state');
      // Reported once the startup had answered, it is not this startup's to report.
      const isReportedHere = wasStartingAtReport;
      expect(
        result.failedOptionalComponents.map((entry) => [
          entry.name,
          entry.error.message,
        ]),
      ).toEqual(
        isReportedHere && isOptional
          ? [['optional', 'optional disconnected']]
          : [],
      );
      if (!isOptional) {
        expect(result.error?.message).toBe(
          isReportedHere ? 'optional disconnected' : undefined,
        );
        expect(result.reason?.includes('stopped unexpectedly')).toBe(
          isReportedHere,
        );
      }
      independentGate.resolve();
      await independentStart;
    } finally {
      optionalGate.resolve();
      independentGate.resolve();
      await manager.stopAllComponents();
      await logger.close();
    }
  },
);
