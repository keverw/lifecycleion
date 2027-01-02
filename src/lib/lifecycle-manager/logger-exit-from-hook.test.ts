import { expect, test } from 'bun:test';
import { testMS } from '../internal/time-test-utils';
import { sleep } from '../sleep';
import { Logger } from '../logger';
import { ArraySink } from '../logger/sinks/array';
import { LifecycleManager } from './lifecycle-manager';
import type { ShutdownResult } from './types';
import {
  coreOf,
  deferred,
  holdStop,
  Plain,
  sendSignal,
  setup,
  Stalls,
} from './test-helpers';

// `x` depends on `db`. A hook of `x` logs an exit in its synchronous part, the way a
// fatal config check at the top of `start()` does. The shutdown the logger exit hook
// begins was not requested by `x` - nothing can await an exit - so it waits for that
// hook, still running a moment after the log line, and stops `db` before the exit
// commits.
for (const hook of ['start', 'stop', 'onShutdownForce'] as const) {
  test(`an exit logged synchronously from ${hook}() stops the hook's dependencies before it commits`, async () => {
    const logger = new Logger({
      sinks: [new ArraySink()],
      callProcessExit: false,
    });
    const manager = new LifecycleManager({
      logger,
      enableLoggerExitHook: true,
      shutdownWarningTimeoutMS: -1,
    });
    const db = new Plain(logger, 'db');
    const x = new Plain(logger, 'x', ['db']);
    let dbStateAtExit: string | undefined;
    logger.on<{ eventType: string }>('logger', ({ eventType }) => {
      if (eventType === 'exit-process' && dbStateAtExit === undefined) {
        dbStateAtExit = manager.getComponentStatus('db')?.state;
      }
    });
    const logExit = (): void => {
      logger.error('bad config', { exitCode: 1 });
    };
    if (hook === 'start') {
      x.start = (): Promise<void> => {
        logExit();
        return sleep(20);
      };
    } else if (hook === 'stop') {
      x.stop = (): Promise<void> => {
        logExit();
        return sleep(20);
      };
    } else {
      x.stop = () => Promise.reject(new Error('stop failed'));
      Object.defineProperty(x, 'onShutdownForce', {
        value: (): Promise<void> => {
          logExit();
          return sleep(20);
        },
        writable: true,
      });
    }
    await manager.registerComponent(db);
    await manager.registerComponent(x);
    if (hook === 'start') {
      await manager.startComponent('db');
      await manager.startComponent('x');
    } else {
      await manager.startAllComponents();
      await manager.stopComponent('x');
    }
    for (let i = 0; i < 200 && dbStateAtExit === undefined; i++) {
      await sleep(5);
    }
    expect(logger.didExit).toBe(true);
    expect(dbStateAtExit).toBe('stopped');
    await logger.close();
  });
}

// The logger's mark belongs to the call the exit hook makes, not to a shutdown that
// caller code begins from inside it: here a component's own handle request, made from an
// escalation callback that the logger's call reaches, keeps its requester.
test("a handle request made from inside the logger's shutdown call keeps its requester", async () => {
  const shutdownRequests: Promise<ShutdownResult>[] = [];
  let nestedRequesters: ReadonlySet<unknown> | undefined;
  const { logger, manager } = setup({
    enableLoggerExitHook: true,
    shutdownOptions: { timeoutMS: 200 },
    repeatedShutdownRequestPolicy: {
      forceAfterCount: 1,
      withinMS: 10_000,
      countManualRetriesTowardEscalation: true,
      onForceShutdown: () => {
        shutdownRequests.push(
          (
            app as unknown as { lifecycle: LifecycleManager }
          ).lifecycle.stopAllComponents(),
        );
        nestedRequesters =
          coreOf(manager).state.activeShutdownPass?.requestingComponents;
      },
    },
  });
  const stalls = new Stalls(logger, 'stalls');
  const app = new Plain(logger, 'app');
  const startGate = deferred();
  await manager.registerComponent(stalls);
  await manager.startAllComponents();
  // A failed pass arms the escalation window.
  const firstPass = new Promise<void>((resolve) => {
    manager.once('lifecycle-manager:shutdown-completed', () => resolve());
  });
  sendSignal(manager, 'SIGINT');
  await firstPass;
  await manager.registerComponent(app);
  app.start = () => startGate.promise;
  const starting = manager.startComponent('app');
  try {
    // The exit hook's own `stopAllComponents()` is a manual retry while the window is
    // armed, so it reaches `onForceShutdown`.
    logger.exit(1);
    for (let i = 0; i < 200 && shutdownRequests.length === 0; i++) {
      await sleep(5);
    }
    expect(shutdownRequests).toHaveLength(1);
    // The handle request's pass counts `app` as its requester.
    expect(nestedRequesters?.has(app)).toBe(true);
    await shutdownRequests[0];
    // The exit hook waits for that pass, then the exit commits.
    for (let i = 0; i < 200 && !logger.didExit; i++) {
      await sleep(5);
    }
    expect(logger.didExit).toBe(true);
  } finally {
    startGate.resolve();
    await starting;
    await manager.stopAllComponents({ retryStalled: true });
    await logger.close();
  }
});

// `x` depends on `db` and asks for a shutdown itself. That pass does not wait for the
// hook that asked, and keeps `db` up for it. A logger exit that waits behind it runs a
// shutdown of its own once it ends, which waits for the hook and stops `db`, before the
// exit commits.
for (const pattern of [
  'start() awaits its handle request, and a shutdown-completed listener exits',
  'start() makes a handle request, then logs an exit',
  "start() calls the manager's stopAllComponents(), then logs an exit",
  'stop() makes a handle request, then logs an exit',
] as const) {
  test(`an exit behind a component's own shutdown request stops its dependencies before it commits: ${pattern}`, async () => {
    const logger = new Logger({
      sinks: [new ArraySink()],
      callProcessExit: false,
    });
    const manager = new LifecycleManager({
      logger,
      enableLoggerExitHook: true,
      shutdownWarningTimeoutMS: -1,
    });
    const db = new Plain(logger, 'db');
    const x = new Plain(logger, 'x', ['db']);
    const handle = (): LifecycleManager =>
      (x as unknown as { lifecycle: LifecycleManager }).lifecycle;
    let dbStateAtExit: string | undefined;
    logger.on<{ eventType: string }>('logger', ({ eventType }) => {
      if (eventType === 'exit-process' && dbStateAtExit === undefined) {
        dbStateAtExit = manager.getComponentStatus('db')?.state;
      }
    });
    const logExit = (): void => {
      logger.error('fatal', { exitCode: 1 });
    };
    if (pattern.startsWith('start() awaits')) {
      manager.once('lifecycle-manager:shutdown-completed', () => {
        logger.exit(0);
      });
      x.start = async (): Promise<void> => {
        await handle().stopAllComponents();
        await sleep(20);
      };
    } else if (pattern.startsWith('start() makes')) {
      x.start = (): Promise<void> => {
        void handle().stopAllComponents();
        logExit();
        return sleep(20);
      };
    } else if (pattern.startsWith('start() calls')) {
      x.start = (): Promise<void> => {
        void manager.stopAllComponents();
        logExit();
        return sleep(20);
      };
    } else {
      x.stop = (): Promise<void> => {
        void handle().stopAllComponents();
        logExit();
        return sleep(20);
      };
    }
    await manager.registerComponent(db);
    await manager.registerComponent(x);
    await manager.startComponent('db');
    if (pattern.startsWith('stop()')) {
      await manager.startComponent('x');
      await manager.stopComponent('x');
    } else {
      await manager.startComponent('x');
    }
    for (let i = 0; i < 200 && dbStateAtExit === undefined; i++) {
      await sleep(5);
    }
    expect(logger.didExit).toBe(true);
    expect(dbStateAtExit).toBe('stopped');
    await logger.close();
  });
}

/** A manager under the exit hook, with `x` depending on `db`, and `db`'s state at the exit. */
function exitHookSetup(
  options: Partial<ConstructorParameters<typeof LifecycleManager>[0]> = {},
): {
  logger: Logger;
  manager: LifecycleManager;
  db: Plain;
  x: Plain;
  handle: () => LifecycleManager;
  dbStateAtExit: () => string | undefined;
} {
  const logger = new Logger({
    sinks: [new ArraySink()],
    callProcessExit: false,
  });
  const manager = new LifecycleManager({
    logger,
    enableLoggerExitHook: true,
    shutdownWarningTimeoutMS: -1,
    ...options,
  });
  const db = new Plain(logger, 'db');
  const x = new Plain(logger, 'x', ['db']);
  let dbState: string | undefined;
  logger.on<{ eventType: string }>('logger', ({ eventType }) => {
    if (eventType === 'exit-process' && dbState === undefined) {
      dbState = manager.getComponentStatus('db')?.state ?? 'none';
    }
  });
  return {
    logger,
    manager,
    db,
    x,
    handle: () => (x as unknown as { lifecycle: LifecycleManager }).lifecycle,
    dbStateAtExit: () => dbState,
  };
}

async function waitForExit(
  logger: Logger,
  dbStateAtExit: () => string | undefined,
): Promise<void> {
  // Counted in sleeps, so a pause uses up one of them. Two seconds or more in all, well over
  // the longest any test here holds the exit up.
  for (let i = 0; i < 400 && dbStateAtExit() === undefined; i++) {
    await sleep(5);
  }
  expect(logger.didExit).toBe(true);
}

test('an exit whose own shutdown call is refused by a requested pass that already ended still stops the dependencies', async () => {
  const { logger, manager, db, x, handle, dbStateAtExit } = exitHookSetup();
  const startGate = deferred();
  x.start = () => startGate.promise;
  // Forwards at once, but answers the hook late: the pass the sink below began has
  // ended by then.
  const original = manager.stopAllComponents.bind(manager);
  Object.assign(manager, {
    stopAllComponents: async (...args: Parameters<typeof original>) => {
      const request = original(...args);
      await sleep(30);
      return await request;
    },
  });
  await manager.registerComponent(db);
  await manager.registerComponent(x);
  await manager.startComponent('db');
  const starting = manager.startComponent('x');
  // A sink behind the exit's own log line makes the component's request first.
  const sink = new ArraySink();
  const write = sink.write.bind(sink);
  let didRequest = false;
  sink.write = (entry) => {
    write(entry);
    if (!didRequest && entry.message.startsWith('Logger exit triggered')) {
      didRequest = true;
      void handle().stopAllComponents();
      setTimeout(() => startGate.resolve(), 60);
    }
  };
  logger.addSink(sink);
  logger.exit(1);
  await waitForExit(logger, dbStateAtExit);
  expect(dbStateAtExit()).toBe('stopped');
  await starting;
  await logger.close();
});

test('nothing starts between a requested pass and the exit shutdown that follows it', async () => {
  const { logger, manager, db, x, handle, dbStateAtExit } = exitHookSetup();
  const late = new Plain(logger, 'late');
  let didLateStart = false;
  late.start = (): Promise<void> => {
    didLateStart = true;
    return Promise.resolve();
  };
  x.start = (): Promise<void> => {
    void handle().stopAllComponents();
    logger.error('fatal', { exitCode: 1 });
    return sleep(20);
  };
  manager.once('lifecycle-manager:shutdown-completed', () => {
    queueMicrotask(() => {
      void manager.startComponent('late');
    });
  });
  await manager.registerComponent(db);
  await manager.registerComponent(x);
  await manager.registerComponent(late);
  await manager.startComponent('db');
  await manager.startComponent('x');
  await waitForExit(logger, dbStateAtExit);
  expect(dbStateAtExit()).toBe('stopped');
  expect(didLateStart).toBe(false);
  await logger.close();
});

test('the exit shutdown that follows a requested pass does not count toward escalation', async () => {
  let forceCalls = 0;
  const { logger, manager, db, x, handle, dbStateAtExit } = exitHookSetup({
    repeatedShutdownRequestPolicy: {
      forceAfterCount: 1,
      withinMS: 10_000,
      countManualRetriesTowardEscalation: true,
      onForceShutdown: () => {
        forceCalls++;
      },
    },
  });
  x.start = (): Promise<void> => {
    void handle().stopAllComponents();
    logger.error('fatal', { exitCode: 1 });
    return sleep(20);
  };
  await manager.registerComponent(db);
  await manager.registerComponent(x);
  await manager.startComponent('db');
  await manager.startComponent('x');
  await waitForExit(logger, dbStateAtExit);
  expect(dbStateAtExit()).toBe('stopped');
  expect(forceCalls).toBe(0);
  await logger.close();
});

test('an exit behind a requested pass that left only a stall runs its own shutdown, which retries it', async () => {
  const { logger, manager } = exitHookSetup();
  const worker = new Plain(logger, 'worker');
  worker.stop = function (this: Plain): Promise<void> {
    void this.lifecycle.stopAllComponents();
    logger.error('fatal', { exitCode: 1 });
    return Promise.resolve();
  };
  // Stalls in the requested pass, and its force stop succeeds on the retry.
  const cache = new Plain(logger, 'cache');
  cache.stop = () => Promise.reject(new Error('stop failed'));
  let forceCalls = 0;
  cache.onShutdownForce = (): void => {
    forceCalls++;
    if (forceCalls === 1) {
      throw new Error('force failed');
    }
  };
  let cacheStateAtExit: string | undefined;
  logger.on<{ eventType: string }>('logger', ({ eventType }) => {
    if (eventType === 'exit-process' && cacheStateAtExit === undefined) {
      cacheStateAtExit = manager.getComponentStatus('cache')?.state;
    }
  });
  await manager.registerComponent(cache);
  await manager.registerComponent(worker);
  await manager.startAllComponents();
  void manager.stopComponent('worker');
  for (let i = 0; i < 200 && cacheStateAtExit === undefined; i++) {
    await sleep(5);
  }
  expect(logger.didExit).toBe(true);
  expect(cacheStateAtExit).toBe('stopped');
  await logger.close();
});

test('a signal during the exit shutdown that follows a failed requested pass counts toward escalation', async () => {
  let forceCalls = 0;
  const { logger, manager } = exitHookSetup({
    repeatedShutdownRequestPolicy: {
      forceAfterCount: 1,
      withinMS: 10_000,
      armedAfterFailureMS: 30,
      onForceShutdown: () => {
        forceCalls++;
      },
    },
  });
  const worker = new Plain(logger, 'worker');
  worker.stop = function (this: Plain): Promise<void> {
    void this.lifecycle.stopAllComponents();
    logger.error('fatal', { exitCode: 1 });
    return Promise.resolve();
  };
  // Stalls in the requested pass, so that pass fails and arms the window. The retry in
  // the exit's own shutdown outlasts the window before it succeeds.
  const cache = new Plain(logger, 'cache');
  cache.stop = () => Promise.reject(new Error('stop failed'));
  const retryEntered = deferred();
  const retryGate = deferred();
  let cacheForceCalls = 0;
  Object.defineProperty(cache, 'onShutdownForce', {
    value: async (): Promise<void> => {
      cacheForceCalls++;
      if (cacheForceCalls === 1) {
        throw new Error('force failed');
      }
      retryEntered.resolve();
      await retryGate.promise;
    },
  });
  await manager.registerComponent(cache);
  await manager.registerComponent(worker);
  await manager.startAllComponents();
  void manager.stopComponent('worker');
  await retryEntered.promise;
  try {
    await sleep(50);
    sendSignal(manager, 'SIGINT');
    expect(forceCalls).toBe(1);
    retryGate.resolve();
    for (let i = 0; i < 200 && !logger.didExit; i++) {
      await sleep(5);
    }
    expect(logger.didExit).toBe(true);
  } finally {
    retryGate.resolve();
    await logger.close();
  }
});

test('an exit whose delayed shutdown call ends a requested pass waits for the exit shutdown that follows it', async () => {
  const { logger, manager, db, x, handle, dbStateAtExit } = exitHookSetup();
  const startGate = deferred();
  // Forwards every call late, the component's request later than the exit's: the exit's
  // call misses its no-requester mark and its pass counts the component as requester.
  const original = manager.stopAllComponents.bind(manager);
  let calls = 0;
  Object.assign(manager, {
    stopAllComponents: async (...args: Parameters<typeof original>) => {
      calls++;
      await sleep(calls === 1 ? 30 : 5);
      return await original(...args);
    },
  });
  x.start = (): Promise<void> => {
    void handle().stopAllComponents();
    logger.error('fatal', { exitCode: 1 });
    return startGate.promise;
  };
  await manager.registerComponent(db);
  await manager.registerComponent(x);
  await manager.startComponent('db');
  const starting = manager.startComponent('x');
  setTimeout(() => startGate.resolve(), 80);
  await waitForExit(logger, dbStateAtExit);
  expect(dbStateAtExit()).toBe('stopped');
  startGate.resolve();
  await starting;
  await logger.close();
});

test('an exit forced from inside a requested pass begins no exit shutdown after it', async () => {
  const { logger, manager, db, x, handle } = exitHookSetup({
    repeatedShutdownRequestPolicy: {
      forceAfterCount: 1,
      withinMS: 10_000,
      onForceShutdown: () => {
        logger.exit(1);
      },
    },
  });
  const startGate = deferred();
  x.start = (): Promise<void> => {
    void handle().stopAllComponents();
    logger.error('fatal', { exitCode: 1 });
    return startGate.promise;
  };
  // A press while the requested pass completes reaches the force handler, whose exit
  // the hook lets proceed at once.
  manager.once('lifecycle-manager:shutdown-completed', () => {
    sendSignal(manager, 'SIGINT');
  });
  await manager.registerComponent(db);
  await manager.registerComponent(x);
  await manager.startComponent('db');
  const starting = manager.startComponent('x');
  try {
    for (let i = 0; i < 200 && !logger.didExit; i++) {
      await sleep(5);
    }
    expect(logger.didExit).toBe(true);
    await sleep(20);
    expect(manager.getStatus().isShuttingDown).toBe(false);
  } finally {
    startGate.resolve();
    await starting;
    await logger.close();
  }
});

test('no follow-up shutdown runs after an exit forced from inside a requested pass, once its requester settles', async () => {
  const { logger, manager, db, x, handle } = exitHookSetup({
    repeatedShutdownRequestPolicy: {
      forceAfterCount: 1,
      withinMS: 10_000,
      onForceShutdown: () => {
        logger.exit(1);
      },
    },
  });
  const startGate = deferred();
  x.start = (): Promise<void> => {
    void handle().stopAllComponents();
    logger.error('fatal', { exitCode: 1 });
    return startGate.promise;
  };
  manager.once('lifecycle-manager:shutdown-completed', () => {
    sendSignal(manager, 'SIGINT');
  });
  await manager.registerComponent(db);
  await manager.registerComponent(x);
  await manager.startComponent('db');
  const starting = manager.startComponent('x');
  try {
    for (let i = 0; i < 200 && !logger.didExit; i++) {
      await sleep(5);
    }
    expect(logger.didExit).toBe(true);
    let passesAfterExit = 0;
    manager.on('lifecycle-manager:shutdown-initiated', () => {
      passesAfterExit++;
    });
    startGate.reject(new Error('bad config'));
    await starting;
    await sleep(30);
    expect(passesAfterExit).toBe(0);
  } finally {
    startGate.resolve();
    await starting;
    await logger.close();
  }
});

test('the exit shutdown that follows a requested pass reads no logger getter as it takes over', async () => {
  const { logger, manager, db, x, handle, dbStateAtExit } = exitHookSetup();
  const startGate = deferred();
  x.start = (): Promise<void> => {
    void handle().stopAllComponents();
    logger.error('fatal', { exitCode: 1 });
    return startGate.promise;
  };
  // Armed as the requested pass completes: a read of the logger's exit getter during
  // the handoff begins a shutdown of its own.
  let isArmed = false;
  const finishing = Object.getOwnPropertyDescriptor(
    Object.getPrototypeOf(logger) as object,
    'isFinishingExit',
  );
  Object.defineProperty(logger, 'isFinishingExit', {
    get(this: Logger): unknown {
      if (isArmed) {
        isArmed = false;
        void manager.stopAllComponents();
      }
      return finishing?.get?.call(this);
    },
  });
  let passes = 0;
  manager.on('lifecycle-manager:shutdown-initiated', () => {
    passes++;
  });
  manager.once('lifecycle-manager:shutdown-completed', () => {
    isArmed = true;
  });
  await manager.registerComponent(db);
  await manager.registerComponent(x);
  await manager.startComponent('db');
  const starting = manager.startComponent('x');
  setTimeout(() => startGate.resolve(), testMS(40));
  try {
    await waitForExit(logger, dbStateAtExit);
    expect(dbStateAtExit()).toBe('stopped');
    // The requested pass and the exit's own, with nothing in between.
    expect(passes).toBe(2);
  } finally {
    startGate.resolve();
    await starting;
    await logger.close();
  }
});

test('an exit behind a requested pass that timed out waits one shutdown budget in all', async () => {
  const { logger, manager, db, x, handle } = exitHookSetup({
    shutdownOptions: { timeoutMS: testMS(300) },
  });
  // Its stop outlasts both passes.
  const stuck = new Plain(logger, 'stuck');
  const finishStuckStop = holdStop(stuck);
  let exitedAt: number | undefined;
  logger.on<{ eventType: string }>('logger', ({ eventType }) => {
    if (eventType === 'exit-process' && exitedAt === undefined) {
      exitedAt = Date.now();
    }
  });
  x.start = (): Promise<void> => {
    void handle().stopAllComponents();
    logger.error('fatal', { exitCode: 1 });
    return sleep(20);
  };
  for (const component of [db, x, stuck]) {
    await manager.registerComponent(component);
  }
  await manager.startComponent('db');
  await manager.startComponent('stuck');
  try {
    const requestedAt = Date.now();
    await manager.startComponent('x');
    for (let i = 0; i < 1000 && exitedAt === undefined; i++) {
      await sleep(5);
    }
    expect(logger.didExit).toBe(true);
    // One budget from the exit, with room for a slow runner: not a second full one.
    expect((exitedAt ?? Infinity) - requestedAt).toBeLessThan(testMS(560));
  } finally {
    finishStuckStop();
    await logger.close();
  }
}, 10_000);

test('an exit whose budget a requested pass spent begins no shutdown after it', async () => {
  const { logger, manager, db, x, handle } = exitHookSetup({
    shutdownOptions: { timeoutMS: testMS(40) },
  });
  const stuck = new Plain(logger, 'stuck');
  const stuckStop = deferred();
  stuck.stop = () => stuckStop.promise;
  let initiated = 0;
  manager.on('lifecycle-manager:shutdown-initiated', () => {
    initiated++;
  });
  x.start = async (): Promise<void> => {
    const request = handle().stopAllComponents({ timeoutMS: testMS(100) });
    logger.error('fatal', { exitCode: 1 });
    await request;
  };
  for (const component of [db, x, stuck]) {
    await manager.registerComponent(component);
  }
  await manager.startComponent('db');
  await manager.startComponent('stuck');
  try {
    await manager.startComponent('x');
    for (let i = 0; i < 400 && !logger.didExit; i++) {
      await sleep(5);
    }
    expect(logger.didExit).toBe(true);
    await sleep(50);
    // Only the requested pass: none for the exit, none after it.
    expect(initiated).toBe(1);
  } finally {
    stuckStop.resolve();
    await logger.close();
  }
});
