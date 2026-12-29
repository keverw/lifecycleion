// Edge cases of startComponent() and start(): option reads, late-start cleanup, failed starts and their bookkeeping.
import { describe, test, expect } from 'bun:test';
import vm from 'node:vm';
import { sleep } from '../sleep';
import { Logger } from '../logger';
import { LifecycleManager } from './lifecycle-manager';
import {
  claimReports,
  coreOf,
  deferred,
  hasReport,
  Plain,
  setup,
  failStatusReadOnce,
} from './test-helpers';
import type { ComponentOperationResult } from './types';
import { BaseComponent } from './base-component';
import { invalidOperationOptionError } from './internal/operation-policy';

// A manager whose single sink hands every message to `onLog`, which a test swaps in
// once setup is done.
function setupWithLogHook(): {
  logger: Logger;
  manager: LifecycleManager;
  setOnLog: (onLog: (message: string) => void) => void;
} {
  let onLog: (message: string) => void = () => {};
  const logger = new Logger({
    sinks: [{ write: (entry) => onLog(entry.message) }],
    callProcessExit: false,
  });

  return {
    logger,
    manager: new LifecycleManager({ logger, shutdownWarningTimeoutMS: -1 }),
    setOnLog: (next) => {
      onLog = next;
    },
  };
}

function reportUnexpectedStop(component: Plain, error?: Error): boolean {
  return (
    component as unknown as {
      reportUnexpectedStop: (error?: Error) => boolean;
    }
  ).reportUnexpectedStop(error);
}

test('a start that reported an unexpected stop is not marked running when start() fulfills, and a restart beside it is refused', async () => {
  const { logger, manager } = setup();
  const startGate = deferred();
  let startCalls = 0;
  let stopCalls = 0;

  class Flaky extends Plain {
    public override start(): Promise<void> {
      startCalls++;
      this.reportUnexpectedStop(new Error('lost'));
      return startGate.promise;
    }
    public override stop(): Promise<void> {
      stopCalls++;
      return Promise.resolve();
    }
  }

  await manager.registerComponent(new Flaky(logger, 'a'));

  const restarts: Promise<{ code?: string }>[] = [];
  manager.once('component:unexpected-stop', () => {
    restarts.push(manager.startComponent('a'));
  });

  const first = manager.startComponent('a');
  expect((await Promise.all(restarts)).map(({ code }) => code)).toEqual([
    'component_already_starting',
  ]);
  startGate.resolve();
  const result = await first;

  expect(result.success).toBe(false);
  // The component reported itself stopped, so the start ends as that stop: nothing
  // is marked running, and there is nothing for the manager to stop.
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(startCalls).toBe(1);
  expect(stopCalls).toBe(0);
  expect(manager.isComponentRunning('a')).toBe(false);
});

test('a resolved start whose bookkeeping crashes before running is stopped again, not left registered', async () => {
  const { logger, manager } = setup();
  let stops = 0;
  const a = new Plain(logger, 'a');
  a.stop = (): Promise<void> => {
    stops++;
    return Promise.resolve();
  };
  await manager.registerComponent(a);
  const internals = coreOf(manager).componentStart as unknown as {
    markComponentRunning: (name: string) => void;
  };
  const original = internals.markComponentRunning.bind(internals);
  let hasCrashed = false;
  internals.markComponentRunning = (name: string): void => {
    if (!hasCrashed) {
      hasCrashed = true;
      throw new Error('bookkeeping exploded');
    }
    original(name);
  };
  const events: string[] = [];
  manager.on('component:started', () => {
    events.push('started');
  });
  manager.on('component:stopped', () => {
    events.push('stopped');
  });

  const { reports, release } = claimReports();
  let result;
  try {
    result = await manager.startComponent('a');
  } finally {
    release();
  }

  expect(result).toMatchObject({
    success: false,
    code: 'operation_crashed',
  });
  expect(hasReport(reports, 'component start')).toBe(true);
  expect(stops).toBe(1);
  expect(manager.getComponentStatus('a')?.state).toBe('stopped');
  // It was marked running before the net stopped it, so observers see both ends.
  expect(events).toEqual(['started', 'stopped']);
});

test('a start() promise whose constructor throws only when observed fails the start', async () => {
  const { logger, manager } = setup();
  const gate = deferred();
  const failure = new Error('species read');
  const a = new Plain(logger, 'a');
  a.start = (): Promise<void> => {
    const pending = gate.promise.then(() => undefined);
    let reads = 0;
    // Adoption reads it once and gets `Promise`; observing the raw start reads it
    // again. Later reads succeed, so a race attached after that waits normally.
    void Object.defineProperty(pending, 'constructor', {
      get() {
        reads++;
        if (reads === 2) {
          throw failure;
        }
        return Promise;
      },
    });
    return pending;
  };
  await manager.registerComponent(a);

  const starting = manager.startComponent('a');
  await sleep(0);
  gate.resolve();
  const result = await starting;

  expect(result).toMatchObject({ success: false, code: 'error' });
  expect(result.error).toBe(failure);
  expect(manager.getComponentStatus('a')?.state).not.toBe('running');
});

test('a throwing _clearUnexpectedStopHandler does not lose a start timeout', async () => {
  const { logger, manager } = setup();
  const a = new Plain(logger, 'a');
  Object.assign(a, { startupTimeoutMS: 10 });
  a.start = (): Promise<void> => new Promise<void>(() => {});
  const original = a._clearUnexpectedStopHandler.bind(a);
  let clears = 0;
  a._clearUnexpectedStopHandler = (): void => {
    clears++;
    if (clears === 1) {
      throw new Error('hook exploded');
    }
    original();
  };
  await manager.registerComponent(a);

  const { release } = claimReports();
  let result;

  try {
    result = await manager.startComponent('a');
  } finally {
    release();
  }

  expect(result.code).toBe('component_startup_timeout');
  expect(manager.getComponentStatus('a')?.state).toBe('starting-timed-out');
});

test('a start() promise with its own no-op then still fails the start promptly', async () => {
  const { logger, manager } = setup();
  const a = new Plain(logger, 'a');
  Object.assign(a, { startupTimeoutMS: 10_000 });
  a.start = (): Promise<void> => {
    const promise: object = Promise.reject(new Error('start failed'));
    Object.defineProperty(promise, 'then', { value: () => undefined });

    return promise as Promise<void>;
  };
  await manager.registerComponent(a);

  const rejections: unknown[] = [];
  const onUnhandled = (reason: unknown): void => {
    rejections.push(reason);
  };
  process.on('unhandledRejection', onUnhandled);

  const startedAt = Date.now();
  let result;

  try {
    result = await manager.startComponent('a');
    await sleep(10);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }

  expect(result.success).toBe(false);
  expect(result.error?.message).toBe('start failed');
  expect(Date.now() - startedAt).toBeLessThan(5000);
  expect(rejections).toEqual([]);
});

test('a start whose component was unregistered by its own getDependencies() is refused', async () => {
  const { logger, manager } = setup();
  const c = new Plain(logger, 'c');
  let startCalls = 0;
  c.start = (): Promise<void> => {
    startCalls++;

    return Promise.resolve();
  };
  await manager.registerComponent(c);
  c.getDependencies = (): string[] => {
    void manager.unregisterComponent('c');

    return [];
  };

  const result = await manager.startComponent('c');

  expect(result.code).toBe('component_not_found');
  expect(startCalls).toBe(0);
});

test('a start reads each of its options once', async () => {
  const { logger, manager } = setup();
  await manager.registerComponent(new Plain(logger, 'c'));
  const reads: Record<string, number> = {};
  const options = {};

  for (const key of [
    'allowDuringBulkStartup',
    'forceStalled',
    'allowNonRunningDependencies',
  ]) {
    Object.defineProperty(options, key, {
      get: (): boolean => {
        reads[key] = (reads[key] ?? 0) + 1;

        return false;
      },
    });
  }

  expect((await manager.startComponent('c', options)).success).toBe(true);
  expect(Object.values(reads).every((count) => count <= 1)).toBe(true);
});

test("a previous run's reporter cannot end a new start from a starting listener", async () => {
  const { logger, manager } = setup();

  class Reporting extends Plain {
    public staleReporter?: () => boolean;

    public override start(): Promise<void> {
      this.staleReporter = this.getUnexpectedStopReporter();
      return Promise.resolve();
    }
  }

  const a = new Reporting(logger, 'a');
  await manager.registerComponent(a);
  await manager.startComponent('a');
  (
    a as unknown as { reportUnexpectedStop: () => boolean }
  ).reportUnexpectedStop();
  expect(manager.getComponentStatus('a')?.state).toBe('stopped');

  const staleReporter = a.staleReporter;
  let didStaleReportStop: boolean | undefined;
  manager.on('component:starting', () => {
    didStaleReportStop = staleReporter?.();
  });

  const result = await manager.startComponent('a');
  expect(didStaleReportStop).toBe(false);
  expect(result.success).toBe(true);
  expect(manager.getComponentStatus('a')?.state).toBe('running');
  await manager.stopAllComponents();
  await logger.close();
});

describe('late-start cleanup', () => {
  test('its component:stopped carries the state the component is left in', async () => {
    const { logger, manager } = setup();
    const gate = deferred();
    const component = new (class extends BaseComponent {
      public start(): Promise<void> {
        return gate.promise;
      }
      public async stop(): Promise<void> {}
    })(logger, { name: 'late', startupTimeoutMS: 20 });
    const stoppedStates: Array<string | undefined> = [];
    manager.on('component:stopped', (data: { status?: { state: string } }) => {
      stoppedStates.push(data.status?.state);
    });
    await manager.registerComponent(component);

    const result = await manager.startComponent('late');
    expect(result.code).toBe('component_startup_timeout');

    gate.resolve();
    await sleep(20);

    const status = manager.getComponentStatus('late');
    expect(status?.state).toBe('starting-timed-out');
    expect(status?.lastError).toBe(result.error ?? null);
    expect(stoppedStates).toEqual(['starting-timed-out']);
  });
});

describe('an option refusal thrown after an attempt claimed its component', () => {
  test('is a crash even once another claim superseded it', async () => {
    const { logger, manager } = setup();
    await manager.registerComponent(new Plain(logger, 'a'));
    const core = coreOf(manager);
    // Runs right after the start claims `a`: hands the claim to someone else, then
    // throws a branded option refusal.
    core.unexpectedStops.clearUnexpectedStopHandler = (): void => {
      core.state.componentClaims.set('a', {
        claim: Symbol('other'),
        previousState: 'registered',
      });
      throw invalidOperationOptionError('late option refusal');
    };

    const { reports, release } = claimReports();
    let result;
    try {
      result = await manager.startComponent('a');
    } finally {
      release();
    }

    expect(result.code).toBe('operation_crashed');
    expect(reports).toHaveLength(1);
  });
});

test('a dependent cannot start on a dependency its late-start cleanup is stopping', async () => {
  const { logger, manager, setOnLog } = setupWithLogHook();
  const db = new Plain(logger, 'db');
  const gate = deferred();
  db.start = () => gate.promise;
  Object.defineProperty(db, 'startupTimeoutMS', { value: 10 });
  const api = new Plain(logger, 'api', ['db']);
  let apiStarts = 0;
  api.start = () => {
    apiStarts++;
    return Promise.resolve();
  };
  await manager.registerComponent(db);
  await manager.registerComponent(api);
  expect((await manager.startComponent('db')).code).toBe(
    'component_startup_timeout',
  );

  let apiStart: Promise<ComponentOperationResult> | undefined;
  setOnLog((message) => {
    if (
      apiStart === undefined &&
      message.includes('completed startup after timeout')
    ) {
      apiStart = manager.startComponent('api');
    }
  });
  gate.resolve();
  for (let i = 0; i < 100 && apiStart === undefined; i++) {
    await sleep(1);
  }

  expect((await apiStart)?.code).toBe('dependency_not_running');
  expect(apiStarts).toBe(0);
  expect(manager.isComponentRunning('api')).toBe(false);

  await manager.stopAllComponents();
});

describe('start failure re-entry', () => {
  test('a restart from _clearUnexpectedStopHandler in a failed start is not clobbered', async () => {
    const { logger, manager } = setup();
    const a = new Plain(logger, 'a');
    let starts = 0;
    let isArmed = false;
    a.start = (): Promise<void> => {
      starts++;
      if (starts === 1) {
        isArmed = true;
        return Promise.reject(new Error('start failed'));
      }

      // The restarted run stays in `start()`, so a third start would overlap it.
      return new Promise<void>(() => {});
    };
    const clear = a._clearUnexpectedStopHandler.bind(a);
    a._clearUnexpectedStopHandler = (): void => {
      if (isArmed) {
        isArmed = false;
        // Still this attempt's handler: the component reports a stop, and a listener
        // starts it again before the failed attempt writes its outcome.
        reportUnexpectedStop(a);
      }
      clear();
    };
    let restart: Promise<unknown> | undefined;
    manager.on('component:unexpected-stop', () => {
      restart ??= manager.startComponent('a');
    });
    await manager.registerComponent(a);

    const first = await manager.startComponent('a');
    await sleep(1);

    expect(restart).toBeDefined();
    expect(first.success).toBe(false);
    expect(first.code).toBe('component_unexpected_stop');
    // The restarted attempt still owns the component.
    expect(manager.getComponentStatus('a')?.state).toBe('starting');

    const third = await manager.startComponent('a');
    expect(third.code).toBe('component_already_starting');
    expect(starts).toBe(2);
  });
});

describe('late-start cleanup availability', () => {
  test.each([
    ['at once', -1],
    ['a turn later', 0],
    ['a millisecond later', 1],
  ])(
    'an optional component whose start() settles %s after its bulk deadline aborts it is left failed',
    async (_when, delayMS) => {
      const { logger, manager } = setup();
      const required = new Plain(logger, 'required');
      const late = new Plain(logger, 'late');
      Object.defineProperty(late, 'optional', { value: true });
      Object.defineProperty(late, 'startupTimeoutMS', { value: 5 });
      let stopCalls = 0;
      late.stop = (): Promise<void> => {
        stopCalls++;
        return Promise.resolve();
      };
      late.start = (signal: AbortSignal): Promise<void> =>
        new Promise<void>((resolve) => {
          signal.addEventListener('abort', () => {
            if (delayMS < 0) {
              resolve();
            } else {
              setTimeout(resolve, delayMS);
            }
          });
        });
      await manager.registerComponent(required);
      await manager.registerComponent(late);
      try {
        const result = await manager.startAllComponents();
        expect(
          result.failedOptionalComponents.map((entry) => entry.name),
        ).toEqual(['late']);
        for (let index = 0; index < 20 && stopCalls === 0; index++) {
          await sleep(2);
        }
        await sleep(1);
        expect(stopCalls).toBe(1);
        expect(manager.getComponentStatus('late')?.state).toBe('failed');
      } finally {
        await manager.stopAllComponents();
        await logger.close();
      }
    },
  );

  test('a late start is not entered by getValue between settling and its cleanup stopping it', async () => {
    const { logger, manager } = setup();
    const required = new Plain(logger, 'required');
    const late = new Plain(logger, 'late');
    Object.defineProperty(late, 'optional', { value: true });
    Object.defineProperty(late, 'startupTimeoutMS', { value: 5 });
    let resolveLateStart!: () => void;
    late.start = (): Promise<void> =>
      new Promise<void>((resolve) => {
        resolveLateStart = resolve;
      });
    let hasCleanupStopped = false;
    late.stop = (): Promise<void> => {
      hasCleanupStopped = true;
      return Promise.resolve();
    };
    let callsBeforeCleanup = 0;
    Object.assign(late, {
      getValue: (): unknown => {
        if (!hasCleanupStopped) {
          callsBeforeCleanup++;
        }
        return { found: true, value: 'live' };
      },
    });
    await manager.registerComponent(required);
    await manager.registerComponent(late);
    try {
      await manager.startAllComponents();
      expect(manager.getComponentStatus('late')?.state).toBe('failed');
      resolveLateStart();
      for (let index = 0; index < 20 && !hasCleanupStopped; index++) {
        manager.getValue('late', 'key', { includeStopped: true });
        await Promise.resolve();
      }
      expect(hasCleanupStopped).toBe(true);
      expect(callsBeforeCleanup).toBe(0);
    } finally {
      await sleep(1);
      await manager.stopAllComponents();
      await logger.close();
    }
  });

  test('a component under late-start cleanup is not entered by getValue, health checks or signals', async () => {
    const { logger, manager } = setup();
    const a = new Plain(logger, 'a');
    let hookCalls = 0;
    let starts = 0;
    let stops = 0;
    let resolveLateStart!: () => void;
    let resolveOldStop!: () => void;
    a.start = (): Promise<void> => {
      starts++;
      return starts === 2
        ? new Promise<void>((resolve) => {
            resolveLateStart = resolve;
          })
        : Promise.resolve();
    };
    a.stop = (): Promise<void> => {
      stops++;
      return stops === 1
        ? new Promise<void>((resolve) => {
            resolveOldStop = resolve;
          })
        : Promise.resolve();
    };
    Object.assign(a, {
      getValue: (): unknown => {
        hookCalls++;
        return { found: true, value: 'live' };
      },
      healthCheck: (): boolean => {
        hookCalls++;
        return true;
      },
      onReload: (): void => {
        hookCalls++;
      },
    });
    Object.defineProperty(a, 'onShutdownForce', { value: undefined });
    Object.defineProperty(a, 'startupTimeoutMS', { value: 5 });
    await manager.registerComponent(a);
    await manager.startComponent('a');
    await manager.stopComponent('a', { timeout: 5 });
    expect(manager.getComponentStatus('a')?.state).toBe('stalled');

    let value: ReturnType<LifecycleManager['getValue']> | undefined;
    let checks:
      | Promise<
          [
            Awaited<ReturnType<LifecycleManager['checkComponentHealth']>>,
            Awaited<ReturnType<LifecycleManager['triggerReload']>>,
          ]
        >
      | undefined;
    manager.on('component:stalled-resolved', (event) => {
      if ((event as { reason?: string }).reason !== 'late-start-cleanup') {
        return;
      }
      value = manager.getValue('a', 'key', { includeStopped: true });
      checks = Promise.all([
        manager.checkComponentHealth('a'),
        manager.triggerReload(),
      ]);
    });

    try {
      expect(
        (await manager.startComponent('a', { forceStalled: true })).code,
      ).toBe('component_startup_timeout');
      resolveLateStart();
      await sleep(20);

      expect(checks).toBeDefined();
      const [health, reload] = await (checks as NonNullable<typeof checks>);
      expect(value?.code).toBe('stopped');
      expect(health.code).toBe('stopped');
      expect(reload.results.some((row) => row.name === 'a')).toBe(false);
      expect(hookCalls).toBe(0);
    } finally {
      resolveOldStop?.();
      await sleep(1);
      await manager.stopAllComponents();
    }
  });
});

test('a per-name current start settlement agrees with the full map', async () => {
  const { logger, manager } = setup();
  const a = new Plain(logger, 'a');
  const gate = deferred();
  a.start = (): Promise<void> => gate.promise;
  await manager.registerComponent(a);
  await manager.registerComponent(new Plain(logger, 'b'));
  const settlements = coreOf(manager).startSettlements;
  try {
    const starting = manager.startComponent('a');
    await sleep(0);
    expect(settlements.currentStartSettlementOf('a')).toBeDefined();
    for (const name of ['a', 'b']) {
      expect(settlements.currentStartSettlementOf(name)).toBe(
        settlements.currentStartSettlements().get(name),
      );
    }
    gate.resolve();
    await starting;
  } finally {
    gate.resolve();
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a resolved start whose bookkeeping crashes announces started before it is stopped', async () => {
  const { logger, manager } = setup();
  const a = new Plain(logger, 'a');
  await manager.registerComponent(a);
  const internals = coreOf(manager).componentStart as unknown as {
    markComponentRunning: (name: string) => void;
  };
  const original = internals.markComponentRunning.bind(internals);
  let hasCrashed = false;
  internals.markComponentRunning = (name: string): void => {
    if (!hasCrashed) {
      hasCrashed = true;
      throw new Error('bookkeeping exploded');
    }
    original(name);
  };
  const events: string[] = [];
  for (const event of [
    'component:starting',
    'component:started',
    'component:stopping',
    'component:stopped',
  ] as const) {
    manager.on(event, () => {
      events.push(event);
    });
  }

  const { reports, release } = claimReports();
  try {
    const result = await manager.startComponent('a');
    expect(result).toMatchObject({
      success: false,
      code: 'operation_crashed',
    });
    expect(hasReport(reports, 'component start')).toBe(true);
    expect(events).toEqual([
      'component:starting',
      'component:started',
      'component:stopping',
      'component:stopped',
    ]);
  } finally {
    release();
    await logger.close();
  }
});

test('a branded option refusal thrown after the claim is a crash, reported once', async () => {
  const { logger, manager } = setup();
  await manager.registerComponent(new Plain(logger, 'a'));
  // A refusal our own validation branded, rethrown later from caller code.
  const refused = await manager.stopAllComponents({ timeoutMS: Number.NaN });
  expect(refused.code).toBe('invalid_options');
  expect(refused.error).toBeInstanceOf(Error);
  const brandedError = refused.error as Error;

  // Fails the success path's status read, after the component is marked running.
  const restoreStatusRead = failStatusReadOnce(brandedError, (name) =>
    manager.isComponentRunning(name),
  );

  const { reports, release } = claimReports();
  let result;
  try {
    result = await manager.startComponent('a');
  } finally {
    restoreStatusRead();
    release();
  }

  expect(result.success).toBe(false);
  expect(result.code).toBe('operation_crashed');
  expect(result.reason).toStartWith(
    'Start failed unexpectedly after the component was running',
  );
  expect(reports).toHaveLength(1);
  expect(hasReport(reports, 'component start')).toBe(true);
  expect(manager.isComponentRunning('a')).toBe(false);
});

test.each([
  ['a later turn', 'rejects', true],
  ['the same turn', 'rejects', false],
  ['the same turn', 'fulfills', false],
] as const)(
  "a forced start that reported an unexpected stop keeps that outcome when the old stall's stop finishes first, in %s, and start() %s",
  async (_turn, settle, shouldYield) => {
    const { logger, manager } = setup();
    const component = new Plain(logger, 'c');
    Object.defineProperty(component, 'shutdownGracefulTimeoutMS', {
      value: 20,
    });
    Object.defineProperty(component, 'shutdownForceTimeoutMS', { value: 20 });
    await manager.registerComponent(component);
    await manager.startComponent('c');
    const stopGate = deferred();
    component.stop = () => stopGate.promise;
    component.onShutdownForce = () => stopGate.promise as unknown as void;
    const startGate = deferred();
    const startEntered = deferred();
    try {
      expect((await manager.stopComponent('c')).code).toBe(
        'component_shutdown_timeout',
      );
      component.start = () => {
        startEntered.resolve();
        return startGate.promise;
      };
      const forced = manager.startComponent('c', { forceStalled: true });
      await startEntered.promise;
      (
        component as unknown as {
          reportUnexpectedStop: (error?: Error) => void;
        }
      ).reportUnexpectedStop(new Error('reported'));
      stopGate.resolve();
      if (shouldYield) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      if (settle === 'rejects') {
        startGate.reject(new Error('secondary'));
      } else {
        startGate.resolve();
      }
      const result = await forced;
      expect(result.code).toBe('component_unexpected_stop');
      expect(result.error?.message).toBe('reported');
      expect(manager.getComponentStatus('c')?.lastError?.message).toBe(
        'reported',
      );
    } finally {
      stopGate.resolve();
      startGate.resolve();
      await logger.close();
    }
  },
);

test.each([
  ['a native promise', 'none'],
  ['a native promise with its own then', 'own'],
  ['a native promise inheriting a custom then', 'inherited'],
  ['a native promise inheriting a then getter that throws', 'throwing'],
] as const)(
  'a start that returned %s already rejected with an AbortError when a shutdown cue landed is answered as a failed start',
  async (_kind, customThen) => {
    const { logger, manager } = setup();
    const component = new Plain(logger, 'c');
    component.start = () => {
      const rejected = Promise.reject(
        new DOMException('gave up', 'AbortError'),
      );
      if (customThen === 'own') {
        void Object.defineProperty(rejected, 'then', {
          value: Promise.prototype.then.bind(rejected),
        });
      } else if (customThen === 'inherited') {
        // Still `Promise` as its constructor, so `Promise.resolve()` hands it back.
        const prototype = Object.create(Promise.prototype) as object;
        Object.defineProperty(prototype, 'then', {
          value(this: Promise<unknown>, ...args: unknown[]): unknown {
            // eslint-disable-next-line @typescript-eslint/unbound-method
            return Reflect.apply(Promise.prototype.then, this, args);
          },
        });
        Object.setPrototypeOf(rejected, prototype);
      } else if (customThen === 'throwing') {
        const prototype = Object.create(Promise.prototype) as object;
        Object.defineProperty(prototype, 'then', {
          get(): never {
            throw new Error('then read');
          },
        });
        Object.setPrototypeOf(rejected, prototype);
      }
      return rejected;
    };
    await manager.registerComponent(component);
    try {
      const start = manager.startComponent('c');
      const shutdown = manager.stopAllComponents({ abortPendingStarts: true });
      const result = await start;
      await shutdown;
      expect(result.code).toBe('error');
      expect(result.error?.message).toBe('gave up');
    } finally {
      await logger.close();
    }
  },
);

test.each(['a Promise subclass', "another realm's promise"] as const)(
  'a shutdown cue reads a rejected start that returned %s without following it a second time',
  async (kind) => {
    const { logger, manager } = setup();
    const component = new Plain(logger, 'c');
    let thenCalls = 0;
    const gate = deferred();
    class Counted<T> extends Promise<T> {
      public override then<A = T, B = never>(
        onFulfilled?: ((value: T) => A | PromiseLike<A>) | null,
        onRejected?: ((reason: unknown) => B | PromiseLike<B>) | null,
      ): Promise<A | B> {
        thenCalls++;
        return super.then(onFulfilled, onRejected);
      }
    }
    component.start = () => {
      if (kind === 'a Promise subclass') {
        return new Counted<void>((_resolve, reject) => {
          void gate.promise.then(() => reject(new Error('start failed')));
        });
      }
      const foreign = vm.runInNewContext(
        '(gate) => new Promise((_resolve, reject) => { gate.then(() => reject(new Error("start failed"))); })',
      ) as (gate: Promise<void>) => Promise<void>;
      return foreign(gate.promise);
    };
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    await manager.registerComponent(component);
    try {
      const start = manager.startComponent('c');
      const shutdown = manager.stopAllComponents({ abortPendingStarts: true });
      gate.resolve();
      await start;
      await shutdown;
      for (let index = 0; index < 5; index++) {
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
      expect(unhandled).toEqual([]);
      if (kind === 'a Promise subclass') {
        expect(thenCalls).toBe(1);
      }
    } finally {
      process.off('unhandledRejection', onUnhandled);
      gate.resolve();
      await logger.close();
    }
  },
);

test('a synchronous start() that already returned is not aborted by a shutdown cue in the same turn', async () => {
  const { logger, manager } = setup();
  const a = new Plain(logger, 'a');
  let wasAborted = false;
  let stops = 0;
  (a as unknown as { start: (signal: AbortSignal) => void }).start = (
    signal,
  ): void => {
    signal.addEventListener('abort', () => {
      wasAborted = true;
    });
  };
  a.stop = (): Promise<void> => {
    stops++;
    return Promise.resolve();
  };
  await manager.registerComponent(a);
  const messages: string[] = [];
  logger.addSink({
    write(entry) {
      messages.push(entry.message);
    },
  });

  try {
    const start = manager.startComponent('a');
    const shutdown = manager.stopAllComponents({ abortPendingStarts: true });
    expect((await start).code).toBe('shutdown_in_progress');
    expect((await shutdown).success).toBe(true);
    expect(wasAborted).toBe(false);
    expect(messages).not.toContain('Aborted pending start for shutdown');
    expect(stops).toBe(1);
    expect(manager.isComponentRunning('a')).toBe(false);
  } finally {
    await logger.close();
  }
});
