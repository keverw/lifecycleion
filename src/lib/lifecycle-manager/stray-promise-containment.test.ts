import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import { Logger } from '../logger';
import { ArraySink } from '../logger/sinks/array';
import type { LoggerService } from '../logger/logger-service';
import type {
  LoggerExitRequest,
  LoggerExitState,
  LogSink,
} from '../logger/types';
import { isObjectLike } from '../internal/is-object-like';
import { BaseComponent } from './base-component';
import { createGuardedLoggerService } from './guarded-logger';
import { isLinkedToAbort } from './internal/operation-policy';
import { LifecycleManager } from './lifecycle-manager';
import type { ComponentHealthResult } from './types';
import {
  claimReports,
  deferred,
  Plain,
  sendSignal,
  setup,
} from './test-helpers';

// A promise the manager reads where it wants something else - a list entry, a result
// field, a logger, a component's metadata method, a `then` - is refused or ignored with
// its rejection observed, not left unhandled.

let claimed: ReturnType<typeof claimReports> = claimReports();

beforeEach(() => {
  claimed.release();
  claimed = claimReports();
});

afterEach(() => {
  claimed.release();
});

/**
 * A rejected native promise that counts its `constructor` reads: any native reaction
 * reads it, so a read means its rejection was observed.
 */
function trackedRejection(): {
  promise: Promise<never>;
  isObserved: () => boolean;
} {
  let reads = 0;
  const promise = Promise.reject(new Error('tracked rejection'));
  void Object.defineProperty(promise, 'constructor', {
    get: (): PromiseConstructor => {
      reads++;
      return Promise;
    },
  });
  return { promise, isObserved: () => reads > 0 };
}

/**
 * The message `fn` throws. Caught here rather than with `toThrow`: in Bun that reports a
 * rejection observed inside the callback as unhandled.
 */
function thrownMessage(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    return (error as Error).message;
  }
  return 'did not throw';
}

function newLogger(): Logger {
  return new Logger({ sinks: [new ArraySink()], callProcessExit: false });
}

class Named extends BaseComponent {
  public async start(): Promise<void> {}
  public async stop(): Promise<void> {}
}

test('a start() answer whose then is a rejected promise succeeds, and that promise is observed', async () => {
  const { logger, manager } = setup();
  const c = new Plain(logger, 'c');
  const tracked = trackedRejection();
  c.start = (() => ({
    get then(): unknown {
      return tracked.promise;
    },
  })) as never;
  try {
    await manager.registerComponent(c);
    expect((await manager.startComponent('c')).success).toBe(true);
    expect(tracked.isObserved()).toBe(true);
  } finally {
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('an onMessage answer whose then is a rejected promise is delivered, and that promise is observed', async () => {
  const { logger, manager } = setup();
  const c = new Plain(logger, 'c');
  const tracked = trackedRejection();
  c.onMessage = (() => ({
    get then(): unknown {
      return tracked.promise;
    },
  })) as never;
  try {
    await manager.registerComponent(c);
    await manager.startComponent('c');
    expect((await manager.sendMessageToComponent('c', 'hi')).sent).toBe(true);
    expect(tracked.isObserved()).toBe(true);
  } finally {
    await manager.stopAllComponents();
    await logger.close();
  }
});

/** An array whose entry 0 is `first` and whose entry 1 throws when read. */
function arrayThrowingAfter(first: unknown): string[] {
  return Object.defineProperties([] as string[], {
    0: { get: (): unknown => first, enumerable: true },
    1: {
      get: (): never => {
        throw new Error('second entry');
      },
      enumerable: true,
    },
  });
}

test('a promise among dependencies is observed even when a later entry throws', async () => {
  const { logger, manager } = setup();
  const tracked = trackedRejection();
  try {
    const c = new Named(logger, {
      name: 'c',
      dependencies: arrayThrowingAfter(tracked.promise),
    });
    const result = await manager.registerComponent(c);
    expect(result.success).toBe(false);
    expect(tracked.isObserved()).toBe(true);
  } finally {
    await logger.close();
  }
});

test('a promise among broadcast componentNames is observed even when a later entry throws', async () => {
  const { logger, manager } = setup();
  const tracked = trackedRejection();
  try {
    await manager.registerComponent(new Plain(logger, 'c'));
    await manager.startComponent('c');
    await manager.broadcastMessage('hi', {
      componentNames: arrayThrowingAfter(tracked.promise),
    });
    expect(tracked.isObserved()).toBe(true);
  } finally {
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('both constructors refuse a logger whose service() returns a promise, observing it', async () => {
  const logger = newLogger();
  const tracked = trackedRejection();
  const otherTracked = trackedRejection();
  void Object.defineProperty(logger, 'service', {
    configurable: true,
    value: (): unknown => tracked.promise,
  });
  try {
    expect(thrownMessage(() => new LifecycleManager({ logger }))).toBe(
      'logger.service() must return a logger, not a promise',
    );
    expect(tracked.isObserved()).toBe(true);
    void Object.defineProperty(logger, 'service', {
      configurable: true,
      value: (): unknown => otherTracked.promise,
    });
    expect(thrownMessage(() => new Named(logger, { name: 'c' }))).toBe(
      'rootLogger.service() must return a logger, not a promise',
    );
    expect(otherTracked.isObserved()).toBe(true);
  } finally {
    await logger.close();
  }
});

test('both constructors refuse a logger whose service is a promise, observing it', () => {
  const tracked = trackedRejection();
  const otherTracked = trackedRejection();
  expect(
    thrownMessage(
      () =>
        new LifecycleManager({ logger: { service: tracked.promise } as never }),
    ),
  ).toBe('logger must be a Logger with a service() method');
  expect(tracked.isObserved()).toBe(true);
  expect(
    thrownMessage(
      () =>
        new Named({ service: otherTracked.promise } as never, { name: 'c' }),
    ),
  ).toBe('rootLogger must be a Logger with a service() method');
  expect(otherTracked.isObserved()).toBe(true);
});

test.each([
  ['an empty object', (): unknown => ({})],
  ['an array', (): unknown => []],
  ['a function', (): unknown => () => {}],
  ['an object whose service is a number', (): unknown => ({ service: 42 })],
] as const)(
  'the manager refuses %s as its logger before reading any other option',
  (_label, make) => {
    let wasNameRead = false;
    expect(
      () =>
        new LifecycleManager({
          logger: make() as never,
          get name(): string {
            wasNameRead = true;
            throw new Error('name read first');
          },
        }),
    ).toThrow('logger must be a Logger with a service() method');
    expect(wasNameRead).toBe(false);
  },
);

test.each([
  [
    'healthy',
    (p: Promise<never>): ComponentHealthResult =>
      ({ healthy: p }) as unknown as ComponentHealthResult,
  ],
  [
    'message',
    (p: Promise<never>): ComponentHealthResult =>
      ({ healthy: true, message: p }) as unknown as ComponentHealthResult,
  ],
] as const)(
  'a health result whose %s is a promise answers error, and that promise is observed',
  async (_field, make) => {
    const { logger, manager } = setup();
    const c = new Plain(logger, 'c');
    const tracked = trackedRejection();
    c.healthCheck = (): ComponentHealthResult => make(tracked.promise);
    try {
      await manager.registerComponent(c);
      await manager.startComponent('c');
      const result = await manager.checkComponentHealth('c');
      expect(result.code).toBe('error');
      expect(tracked.isObserved()).toBe(true);
    } finally {
      await manager.stopAllComponents();
      await logger.close();
    }
  },
);

test('a getValue result whose found is a promise answers error, and that promise is observed', async () => {
  const { logger, manager } = setup();
  const c = new Plain(logger, 'c');
  const tracked = trackedRejection();
  c.getValue = (() => ({ found: tracked.promise })) as never;
  try {
    await manager.registerComponent(c);
    await manager.startComponent('c');
    expect(manager.getValue('c', 'key').code).toBe('error');
    expect(tracked.isObserved()).toBe(true);
  } finally {
    await manager.stopAllComponents();
    await logger.close();
  }
});

test.each(['getName', 'getDependencies'] as const)(
  'registration refuses a component whose %s is a promise, observing it',
  async (method) => {
    const { logger, manager } = setup();
    const c = new Plain(logger, 'c');
    const tracked = trackedRejection();
    void Object.defineProperty(c, method, {
      get: (): unknown => tracked.promise,
    });
    try {
      expect((await manager.registerComponent(c)).success).toBe(false);
      expect(tracked.isObserved()).toBe(true);
    } finally {
      await logger.close();
    }
  },
);

test('validateDependencies() observes a component whose isOptional is a promise', async () => {
  const { logger, manager } = setup();
  const c = new Plain(logger, 'c');
  const tracked = trackedRejection();
  try {
    await manager.registerComponent(c);
    void Object.defineProperty(c, 'isOptional', {
      get: (): unknown => tracked.promise,
    });
    expect(manager.validateDependencies().valid).toBe(true);
    expect(tracked.isObserved()).toBe(true);
  } finally {
    await logger.close();
  }
});

test.each(['warn', 'entity'] as const)(
  'the guarded logger observes a %s property that is a promise',
  (property) => {
    const tracked = trackedRejection();
    const service = Object.defineProperty({}, property, {
      get: (): unknown => tracked.promise,
    }) as LoggerService;
    const guarded = createGuardedLoggerService(service);
    if (property === 'entity') {
      guarded.entity('child').info('x');
    } else {
      guarded.warn('x');
    }
    expect(tracked.isObserved()).toBe(true);
  },
);

test('a start observes a root logger whose isFinishingExit is a promise', async () => {
  const { logger, manager } = setup();
  const tracked = trackedRejection();
  try {
    await manager.registerComponent(new Plain(logger, 'c'));
    void Object.defineProperty(logger, 'isFinishingExit', {
      configurable: true,
      get: (): unknown => tracked.promise,
    });
    expect((await manager.startComponent('c')).success).toBe(true);
    expect(tracked.isObserved()).toBe(true);
  } finally {
    void Object.defineProperty(logger, 'isFinishingExit', {
      configurable: true,
      value: false,
    });
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('restartAllComponents() inspects a force hook it discards for a shutdown its getter began once', async () => {
  const { logger, manager } = setup();
  const c = new Plain(logger, 'c');
  let thenReads = 0;
  const thenable = {
    get then(): () => void {
      thenReads++;
      return () => {};
    },
  };
  await manager.registerComponent(c);
  await manager.startAllComponents();
  void Object.defineProperty(c, 'onShutdownForce', {
    configurable: true,
    get: (): unknown => {
      void manager.stopAllComponents();
      return thenable;
    },
  });
  try {
    const result = await manager.restartAllComponents();
    expect(result.shutdownResult.success).toBe(false);
    expect(thenReads).toBe(1);
  } finally {
    void Object.defineProperty(c, 'onShutdownForce', {
      configurable: true,
      value: (): void => {},
    });
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a health result whose message is a promise and whose details getter throws observes the promise', async () => {
  const { logger, manager } = setup();
  const c = new Plain(logger, 'c');
  const tracked = trackedRejection();
  c.healthCheck = (): ComponentHealthResult =>
    ({
      healthy: true,
      message: tracked.promise,
      get details(): never {
        throw new Error('details failed');
      },
    }) as unknown as ComponentHealthResult;
  try {
    await manager.registerComponent(c);
    await manager.startComponent('c');
    expect((await manager.checkComponentHealth('c')).code).toBe('error');
    expect(tracked.isObserved()).toBe(true);
  } finally {
    await manager.stopAllComponents();
    await logger.close();
  }
});

async function waitUntil(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 200 && !condition(); attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test.each(['pendingExitCode', 'endsProcessOnExit'] as const)(
  'a logger exit observes a root logger %s that is a promise',
  async (property) => {
    const logger = newLogger();
    const tracked = trackedRejection();
    // Only the manager sees the change: the logger's own exit reads the real getters.
    const seenByManager = new Proxy(logger, {
      get: (target, key, receiver): unknown => {
        if (key !== property) {
          return Reflect.get(target, key, receiver);
        }
        return tracked.promise;
      },
    });
    const manager = new LifecycleManager({
      logger: seenByManager,
      enableLoggerExitHook: true,
      shutdownWarningTimeoutMS: -1,
    });
    await manager.registerComponent(new Plain(logger, 'c'));
    await manager.startAllComponents();
    logger.exit(0);
    await waitUntil(() => tracked.isObserved());
    expect(tracked.isObserved()).toBe(true);
    await waitUntil(() => logger.didExit);
  },
);

test('enabling the exit hook observes a setBeforeExitCallback that is a promise', async () => {
  const logger = newLogger();
  const tracked = trackedRejection();
  void Object.defineProperty(logger, 'setBeforeExitCallback', {
    configurable: true,
    value: tracked.promise,
  });
  try {
    try {
      new LifecycleManager({ logger, enableLoggerExitHook: true });
    } catch {
      // Whether enabling throws is not what is checked here.
    }
    expect(tracked.isObserved()).toBe(true);
  } finally {
    await logger.close();
  }
});

test('restartAllComponents() checks for a shutdown a force hook inspection began before reading on', async () => {
  const { logger, manager } = setup();
  const first = new Plain(logger, 'first');
  const second = new Plain(logger, 'second');
  let laterReads = 0;
  await manager.registerComponent(first);
  await manager.registerComponent(second);
  await manager.startAllComponents();
  const thenable = {
    get then(): undefined {
      void manager.stopAllComponents();
      return undefined;
    },
  };
  void Object.defineProperty(first, 'onShutdownForce', {
    configurable: true,
    get: (): unknown => thenable,
  });
  for (const key of [
    'shutdownGracefulTimeoutMS',
    'onShutdownForce',
    'startupTimeoutMS',
  ]) {
    void Object.defineProperty(second, key, {
      configurable: true,
      get: (): never => {
        laterReads++;
        throw new Error(`${key} read after the shutdown began`);
      },
    });
  }
  try {
    const result = await manager.restartAllComponents();
    expect(laterReads).toBe(0);
    expect(result.shutdownResult.code).not.toBe('operation_crashed');
  } finally {
    void Object.defineProperty(first, 'onShutdownForce', {
      configurable: true,
      value: (): void => {},
    });
    for (const key of [
      'shutdownGracefulTimeoutMS',
      'onShutdownForce',
      'startupTimeoutMS',
    ]) {
      void Object.defineProperty(second, key, {
        configurable: true,
        value: 30000,
      });
    }
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a shutdown cue reads a start answer whose then is no function only once', async () => {
  const { logger, manager } = setup();
  const c = new Plain(logger, 'c');
  let thenReads = 0;
  c.start = (() => ({
    get then(): undefined {
      thenReads++;
      return undefined;
    },
  })) as never;
  try {
    await manager.registerComponent(c);
    const starting = manager.startComponent('c');
    const stopping = manager.stopAllComponents({ abortPendingStarts: true });
    await Promise.all([starting, stopping]);
    expect(thenReads).toBe(1);
  } finally {
    await manager.stopAllComponents();
    await logger.close();
  }
});

class ReturnsItself extends BaseComponent {
  public aborts = 0;
  // Returns the component itself, an object that is no thenable, which the declared
  // return type cannot say.
  public start(signal: AbortSignal): void {
    signal.addEventListener('abort', () => {
      this.aborts++;
    });
    return this as never;
  }
  public async stop(): Promise<void> {}
}

test('a shutdown cue does not abort a synchronous start that returned a non-thenable object', async () => {
  const { logger, manager } = setup();
  const c = new ReturnsItself(logger, {
    name: 'c',
    ownsLateStartCleanup: true,
  });
  try {
    await manager.registerComponent(c);
    const starting = manager.startComponent('c');
    const stopping = manager.stopAllComponents({ abortPendingStarts: true });
    await Promise.all([starting, stopping]);
    expect(c.aborts).toBe(0);
  } finally {
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a logger whose endsProcessOnExit is a promise stays simulated, observing it', async () => {
  const exits: unknown[] = [];
  const realExit = Reflect.get(process, 'exit') as unknown;
  Reflect.set(process, 'exit', (code?: number): void => {
    exits.push(code);
  });
  const logger = newLogger();
  const tracked = trackedRejection();
  void Object.defineProperty(logger, 'endsProcessOnExit', {
    configurable: true,
    get: (): unknown => tracked.promise,
  });
  try {
    logger.exit(17);
    await waitUntil(() => logger.didExit);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(exits).toEqual([]);
    expect(tracked.isObserved()).toBe(true);
  } finally {
    Reflect.set(process, 'exit', realExit);
  }
});

test('an onMessage reply whose constructor is a rejected promise is delivered, and that promise is observed', async () => {
  const { logger, manager } = setup();
  const c = new Plain(logger, 'c');
  const tracked = trackedRejection();
  c.onMessage = (() => ({
    get constructor(): unknown {
      return tracked.promise;
    },
  })) as never;
  try {
    await manager.registerComponent(c);
    await manager.startComponent('c');
    expect((await manager.sendMessageToComponent('c', 'hi')).sent).toBe(true);
    expect(tracked.isObserved()).toBe(true);
  } finally {
    await manager.stopAllComponents();
    await logger.close();
  }
});

test.each([
  [
    'a then getter that throws',
    (): object => ({
      get then(): never {
        thenGetterReads++;
        throw new Error('then getter');
      },
    }),
  ],
  [
    'a promise subclass whose then getter answers the built-in then',
    (): object => {
      class Counted extends Promise<void> {}
      void Object.defineProperty(Counted.prototype, 'then', {
        get: (): unknown => {
          thenGetterReads++;
          // eslint-disable-next-line @typescript-eslint/unbound-method
          return Promise.prototype.then;
        },
      });
      return new Counted((resolve) => {
        resolve();
      });
    },
  ],
] as const)('a shutdown cue does not run %s again', async (_label, make) => {
  const { logger, manager } = setup();
  const c = new Plain(logger, 'c');
  c.start = (() => {
    const answer = make();
    thenGetterReads = 0;
    return answer;
  }) as never;
  try {
    await manager.registerComponent(c);
    const starting = manager.startComponent('c');
    const stopping = manager.stopAllComponents({ abortPendingStarts: true });
    await Promise.all([starting, stopping]);
    expect(thenGetterReads).toBe(1);
  } finally {
    await manager.stopAllComponents();
    await logger.close();
  }
});
let thenGetterReads = 0;

test.each([
  ['the string false', 'false'],
  ['0', 0],
  ['null', null],
  ['undefined', undefined],
] as const)(
  'a simulated logger exit whose endsProcessOnExit reads %s leaves later starts allowed',
  async (_label, answer) => {
    const logger = newLogger();
    const seenByManager = new Proxy(logger, {
      get: (target, key, receiver): unknown =>
        key === 'endsProcessOnExit'
          ? answer
          : Reflect.get(target, key, receiver),
    });
    const manager = new LifecycleManager({
      logger: seenByManager,
      enableLoggerExitHook: true,
      shutdownWarningTimeoutMS: -1,
    });
    await manager.registerComponent(new Plain(logger, 'c'));
    await manager.startAllComponents();
    logger.exit(0);
    await waitUntil(() => logger.didExit);
    await waitUntil(() => !logger.isPendingExit && !logger.isFinishingExit);
    expect((await manager.startComponent('c')).success).toBe(true);
    await manager.stopAllComponents();
  },
);

test('a simulated logger exit whose endsProcessOnExit throws for the manager leaves later starts allowed', async () => {
  const sink = new ArraySink();
  const logger = new Logger({ sinks: [sink], callProcessExit: false });
  const seenByManager = new Proxy(logger, {
    get: (target, key, receiver): unknown => {
      if (key === 'endsProcessOnExit') {
        throw new Error('endsProcessOnExit unreadable');
      }
      return Reflect.get(target, key, receiver);
    },
  });
  const manager = new LifecycleManager({
    logger: seenByManager,
    enableLoggerExitHook: true,
    shutdownWarningTimeoutMS: -1,
  });
  await manager.registerComponent(new Plain(logger, 'c'));
  await manager.startAllComponents();
  logger.exit(0);
  await waitUntil(() => logger.didExit);
  await waitUntil(() => !logger.isPendingExit && !logger.isFinishingExit);
  expect((await manager.startComponent('c')).success).toBe(true);
  expect(
    sink.logs.some((entry) => entry.message.includes('endsProcessOnExit')),
  ).toBe(true);
  await manager.stopAllComponents();
});

test('a logger whose endsProcessOnExit throws exits simulated instead of throwing', async () => {
  const exits: unknown[] = [];
  const realExit = Reflect.get(process, 'exit') as unknown;
  Reflect.set(process, 'exit', (code?: number): void => {
    exits.push(code);
  });
  const logger = new Logger({ sinks: [new ArraySink()] });
  void Object.defineProperty(logger, 'endsProcessOnExit', {
    configurable: true,
    get: (): never => {
      throw new Error('endsProcessOnExit unreadable');
    },
  });
  try {
    expect(thrownMessage(() => logger.exit(3))).toBe('did not throw');
    await waitUntil(() => logger.didExit);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(exits).toEqual([]);
    expect(claimed.reports).toHaveLength(1);
  } finally {
    Reflect.set(process, 'exit', realExit);
  }
});

test('abort classification observes a thrown name and cause that are promises', () => {
  const name = trackedRejection();
  const cause = trackedRejection();
  const thrown = {
    get name(): unknown {
      return name.promise;
    },
    get cause(): unknown {
      return cause.promise;
    },
  };
  expect(isLinkedToAbort(thrown, new Error('reason'))).toBe(false);
  expect(name.isObserved()).toBe(true);
  expect(cause.isObserved()).toBe(true);
});

/** A logger the manager sees with an `endsProcessOnExit` that throws, and a sink hook. */
function unreadableExitModeLogger(onWarning: () => void): {
  logger: Logger;
  seenByManager: Logger;
} {
  const logger = new Logger({
    sinks: [
      {
        write: (entry): void => {
          if (entry.message.includes('endsProcessOnExit')) {
            onWarning();
          }
        },
      },
    ],
    callProcessExit: false,
  });
  const seenByManager = new Proxy(logger, {
    get: (target, key, receiver): unknown => {
      if (key === 'endsProcessOnExit') {
        throw new Error('endsProcessOnExit unreadable');
      }
      return Reflect.get(target, key, receiver);
    },
  });
  return { logger, seenByManager };
}

test('a start from the unreadable exit-mode warning is refused', async () => {
  const holder: { manager?: LifecycleManager } = {};
  let startFromWarning: Promise<{ success: boolean }> | undefined;
  const { logger, seenByManager } = unreadableExitModeLogger(() => {
    startFromWarning ??= holder.manager?.startComponent('c');
  });
  const manager = new LifecycleManager({
    logger: seenByManager,
    enableLoggerExitHook: true,
    shutdownWarningTimeoutMS: -1,
  });
  holder.manager = manager;
  await manager.registerComponent(new Plain(logger, 'c'));
  await manager.startAllComponents();
  logger.exit(0);
  await waitUntil(() => logger.didExit && startFromWarning !== undefined);
  expect((await startFromWarning)?.success).toBe(false);
  await waitUntil(() => !logger.isPendingExit && !logger.isFinishingExit);
  await manager.stopAllComponents();
});

test('a forced exit whose exit-mode warning makes a sink exit again does not re-enter', async () => {
  let warnings = 0;
  const { logger, seenByManager } = unreadableExitModeLogger(() => {
    warnings++;
    if (warnings < 20) {
      logger.exit(1);
    }
  });
  const manager = new LifecycleManager({
    logger: seenByManager,
    enableLoggerExitHook: true,
    shutdownWarningTimeoutMS: -1,
    repeatedShutdownRequestPolicy: {
      forceAfterCount: 1,
      withinMS: 1000,
      onForceShutdown: () => {},
    },
  });
  const gate = deferred();
  const stopping = deferred();
  const component = new Plain(logger, 'a');
  component.stop = (): Promise<void> => {
    stopping.resolve();
    return gate.promise;
  };
  await manager.registerComponent(component);
  await manager.startAllComponents();
  const shutdown = manager.stopAllComponents();
  await stopping.promise;
  manager.once('lifecycle-manager:shutdown-escalation-forced', () => {
    logger.exit(1);
  });
  try {
    manager.once('signal:info', () => {
      sendSignal(manager, 'SIGINT');
    });
    await manager.triggerInfo();
    await waitUntil(() => logger.didExit);
    expect(warnings).toBe(1);
  } finally {
    gate.resolve();
    await shutdown;
  }
});

test('the logger reports an unreadable endsProcessOnExit after publishing the exit code', async () => {
  const logger = newLogger();
  void Object.defineProperty(logger, 'endsProcessOnExit', {
    configurable: true,
    get: (): never => {
      throw new Error('endsProcessOnExit unreadable');
    },
  });
  const seen: Array<number | undefined> = [];
  const onError = (): void => {
    seen.push(logger.exitCode);
  };
  globalThis.addEventListener('error', onError);
  try {
    logger.exit(7);
    await waitUntil(() => logger.didExit);
    expect(seen).toEqual([7]);
  } finally {
    globalThis.removeEventListener('error', onError);
  }
});

test('a start from the exit-mode warning is refused when isPendingExit is unreadable too', async () => {
  const holder: { manager?: LifecycleManager } = {};
  let startFromWarning: Promise<{ success: boolean }> | undefined;
  const logger = new Logger({
    sinks: [
      {
        write: (entry): void => {
          if (entry.message.includes('endsProcessOnExit')) {
            startFromWarning ??= holder.manager?.startComponent('c');
          }
        },
      },
    ],
    callProcessExit: false,
  });
  const seenByManager = new Proxy(logger, {
    get: (target, key, receiver): unknown => {
      if (key === 'endsProcessOnExit' || key === 'isPendingExit') {
        throw new Error(`${String(key)} unreadable`);
      }
      return Reflect.get(target, key, receiver);
    },
  });
  const manager = new LifecycleManager({
    logger: seenByManager,
    enableLoggerExitHook: true,
    shutdownWarningTimeoutMS: -1,
  });
  holder.manager = manager;
  await manager.registerComponent(new Plain(logger, 'c'));
  await manager.startAllComponents();
  logger.exit(0);
  await waitUntil(() => logger.didExit && startFromWarning !== undefined);
  expect((await startFromWarning)?.success).toBe(false);
  await waitUntil(() => !logger.isFinishingExit);
  await manager.stopAllComponents();
});

test('an error listener closing the logger during an exit a sink close requested joins that close', async () => {
  const holder: { logger?: Logger } = {};
  const logger = new Logger({
    sinks: [
      {
        write: (): void => {},
        close: (): void => {
          holder.logger?.exit(0);
        },
      },
    ],
    callProcessExit: false,
  });
  holder.logger = logger;
  void Object.defineProperty(logger, 'endsProcessOnExit', {
    configurable: true,
    get: (): never => {
      throw new Error('endsProcessOnExit unreadable');
    },
  });
  let closeFromListener: Promise<string> | undefined;
  const onError = (): void => {
    closeFromListener ??= logger.close().then(
      () => 'closed',
      (error: unknown) => (error as Error).message,
    );
  };
  globalThis.addEventListener('error', onError);
  try {
    await logger.close();
    await waitUntil(() => closeFromListener !== undefined);
    expect(await closeFromListener).toBe('closed');
  } finally {
    globalThis.removeEventListener('error', onError);
  }
});

/** A simulated-exit logger the manager sees with the named getters throwing. */
function loggerWithUnreadable(
  keys: string[],
  sink?: LogSink,
): { logger: Logger; seenByManager: Logger } {
  const logger = new Logger({
    sinks: sink === undefined ? [] : [sink],
    callProcessExit: false,
  });
  const seenByManager = new Proxy(logger, {
    get: (target, key, receiver): unknown => {
      if (typeof key === 'string' && keys.includes(key)) {
        throw new Error(`${key} unreadable`);
      }
      return Reflect.get(target, key, receiver);
    },
  });
  return { logger, seenByManager };
}

test('a start an async warning sink makes after a yield is refused when isPendingExit is unreadable', async () => {
  const holder: { manager?: LifecycleManager } = {};
  let startFromWarning: Promise<{ success: boolean }> | undefined;
  const { logger, seenByManager } = loggerWithUnreadable(
    ['endsProcessOnExit', 'isPendingExit'],
    {
      write: async (entry): Promise<void> => {
        if (entry.message.includes('endsProcessOnExit')) {
          await Promise.resolve();
          startFromWarning ??= holder.manager?.startComponent('c');
        }
      },
    },
  );
  const manager = new LifecycleManager({
    logger: seenByManager,
    enableLoggerExitHook: true,
    shutdownWarningTimeoutMS: -1,
  });
  holder.manager = manager;
  await manager.registerComponent(new Plain(logger, 'c'));
  await manager.startAllComponents();
  logger.exit(0);
  await waitUntil(() => logger.didExit && startFromWarning !== undefined);
  expect((await startFromWarning)?.success).toBe(false);
  await waitUntil(() => !logger.isFinishingExit);
  expect(manager.isComponentRunning('c')).toBe(false);
});

test('a start queued from shutdown-completed is refused when isPendingExit is unreadable', async () => {
  const { logger, seenByManager } = loggerWithUnreadable(['isPendingExit']);
  const manager = new LifecycleManager({
    logger: seenByManager,
    enableLoggerExitHook: true,
    shutdownWarningTimeoutMS: -1,
  });
  await manager.registerComponent(new Plain(logger, 'c'));
  await manager.startAllComponents();
  let queuedStart: Promise<{ success: boolean }> | undefined;
  manager.on('lifecycle-manager:shutdown-completed', () => {
    queueMicrotask(() => {
      queuedStart ??= manager.startComponent('c');
    });
  });
  logger.exit(0);
  await waitUntil(() => logger.didExit && queuedStart !== undefined);
  expect((await queuedStart)?.success).toBe(false);
  await waitUntil(() => !logger.isFinishingExit);
  expect(manager.isComponentRunning('c')).toBe(false);
  expect((await manager.startComponent('c')).success).toBe(true);
  await manager.stopAllComponents();
});

test('starts stay refused through sink cleanup when isFinishingExit is unreadable', async () => {
  const gate = deferred();
  const { logger, seenByManager } = loggerWithUnreadable(['isFinishingExit'], {
    write: (): void => {},
    close: (): Promise<void> => gate.promise,
  });
  const manager = new LifecycleManager({
    logger: seenByManager,
    enableLoggerExitHook: true,
    shutdownWarningTimeoutMS: -1,
  });
  await manager.registerComponent(new Plain(logger, 'c'));
  await manager.startAllComponents();
  logger.exit(0);
  await waitUntil(() => logger.didExit);
  expect(logger.isFinishingExit).toBe(true);
  expect((await manager.startComponent('c')).success).toBe(false);
  gate.resolve();
  await waitUntil(() => !logger.isFinishingExit);
  expect((await manager.startComponent('c')).success).toBe(true);
  await manager.stopAllComponents();
});

test('simulated exits whose exit-process emit fails leave no listener or guard behind', async () => {
  // The logger reports each failed emit on the console.
  const consoleError = spyOn(console, 'error').mockImplementation(() => {});
  try {
    await runFailedExitProcessEmits();
  } finally {
    consoleError.mockRestore();
  }
});

async function runFailedExitProcessEmits(): Promise<void> {
  const logger = new Logger({ sinks: [], callProcessExit: false });
  const emit: unknown = Reflect.get(logger, 'emit');
  Reflect.set(logger, 'emit', (event: string, data?: unknown): void => {
    if (
      isObjectLike(data) &&
      Reflect.get(data, 'eventType') === 'exit-process'
    ) {
      throw new Error('emit failed');
    }
    Reflect.apply(emit as typeof logger.emit, logger, [event, data]);
  });
  const manager = new LifecycleManager({
    logger,
    enableLoggerExitHook: true,
    shutdownWarningTimeoutMS: -1,
  });
  await manager.registerComponent(new Plain(logger, 'c'));
  const listeners = logger.listenerCount('logger');

  for (let exit = 0; exit < 4; exit++) {
    await manager.startAllComponents();
    logger.exit(0);
    await waitUntil(() => logger.didExit && !logger.isFinishingExit);
    await waitUntil(() => !logger.isPendingExit && !logger.isFinishingExit);
  }

  expect(logger.listenerCount('logger')).toBe(listeners);

  // A later exit the application's own callback holds pending does not refuse starts.
  const hold = deferred();
  logger.setBeforeExitCallback(async () => {
    await hold.promise;
    return { action: 'proceed' };
  });
  logger.exit(0);
  expect(logger.isPendingExit).toBe(true);
  expect((await manager.startComponent('c')).success).toBe(true);
  hold.resolve();
  await waitUntil(() => !logger.isPendingExit && !logger.isFinishingExit);
  await manager.stopAllComponents();
}

/** A simulated-exit logger the manager sees with an exit getter answering `value`. */
function loggerWithExitGetter(
  key: string,
  value: unknown,
  sink?: LogSink,
): { logger: Logger; seenByManager: Logger } {
  const logger = new Logger({
    sinks: sink === undefined ? [] : [sink],
    callProcessExit: false,
  });
  const seenByManager = new Proxy(logger, {
    get: (target, property, receiver): unknown =>
      property === key ? value : Reflect.get(target, property, receiver),
  });
  return { logger, seenByManager };
}

test.each([
  ['isPendingExit', 'false'],
  ['isPendingExit', 'undefined'],
  ['isFinishingExit', 'false'],
  ['isFinishingExit', 'undefined'],
] as const)(
  'starts stay refused from proceed through sink cleanup when %s answers %s',
  async (key, answer) => {
    const gate = deferred();
    const { logger, seenByManager } = loggerWithExitGetter(
      key,
      answer === 'false' ? false : undefined,
      {
        write: (): void => {},
        close: (): Promise<void> => gate.promise,
      },
    );
    const manager = new LifecycleManager({
      logger: seenByManager,
      enableLoggerExitHook: true,
      shutdownWarningTimeoutMS: -1,
    });
    await manager.registerComponent(new Plain(logger, 'c'));
    await manager.startAllComponents();
    let queuedStart: Promise<{ success: boolean }> | undefined;
    manager.on('lifecycle-manager:shutdown-completed', () => {
      queueMicrotask(() => {
        queuedStart ??= manager.startComponent('c');
      });
    });
    logger.exit(0);
    await waitUntil(() => logger.didExit && queuedStart !== undefined);
    expect((await queuedStart)?.success).toBe(false);
    expect((await manager.startComponent('c')).success).toBe(false);
    gate.resolve();
    await waitUntil(() => !logger.isFinishingExit);
    expect((await manager.startComponent('c')).success).toBe(true);
    await manager.stopAllComponents();
  },
);

test('a start from the exit-mode warning is refused when isPendingExit answers false', async () => {
  const holder: { manager?: LifecycleManager } = {};
  let startFromWarning: Promise<{ success: boolean }> | undefined;
  const logger = new Logger({
    sinks: [
      {
        write: (entry): void => {
          if (entry.message.includes('endsProcessOnExit')) {
            startFromWarning ??= holder.manager?.startComponent('c');
          }
        },
      },
    ],
    callProcessExit: false,
  });
  const seenByManager = new Proxy(logger, {
    get: (target, key, receiver): unknown => {
      if (key === 'endsProcessOnExit') {
        throw new Error('endsProcessOnExit unreadable');
      }
      return key === 'isPendingExit'
        ? false
        : Reflect.get(target, key, receiver);
    },
  });
  const manager = new LifecycleManager({
    logger: seenByManager,
    enableLoggerExitHook: true,
    shutdownWarningTimeoutMS: -1,
  });
  holder.manager = manager;
  await manager.registerComponent(new Plain(logger, 'c'));
  await manager.startAllComponents();
  logger.exit(0);
  await waitUntil(() => logger.didExit && startFromWarning !== undefined);
  expect((await startFromWarning)?.success).toBe(false);
  await waitUntil(() => !logger.isFinishingExit);
  expect(manager.isComponentRunning('c')).toBe(false);
});

test('an exit-completed listener registered before the manager can start, getters unreadable', async () => {
  const { logger, seenByManager } = loggerWithUnreadable([
    'isPendingExit',
    'isFinishingExit',
  ]);
  const holder: { manager?: LifecycleManager } = {};
  let startFromListener: Promise<{ success: boolean }> | undefined;
  logger.on('logger', (event: { eventType?: string }) => {
    if (event.eventType === 'exit-completed') {
      startFromListener ??= holder.manager?.startComponent('c');
    }
  });
  const manager = new LifecycleManager({
    logger: seenByManager,
    enableLoggerExitHook: true,
    shutdownWarningTimeoutMS: -1,
  });
  holder.manager = manager;
  await manager.registerComponent(new Plain(logger, 'c'));
  await manager.startAllComponents();
  logger.exit(0);
  await waitUntil(() => startFromListener !== undefined);
  expect((await startFromListener)?.success).toBe(true);
  await manager.stopAllComponents();
});

test('an exit whose exit-completed is not delivered leaves no guard on a later application-held exit', async () => {
  const logger = new Logger({ sinks: [], callProcessExit: false });
  const emit: unknown = Reflect.get(logger, 'emit');
  Reflect.set(logger, 'emit', (event: string, data?: unknown): void => {
    if (
      isObjectLike(data) &&
      Reflect.get(data, 'eventType') === 'exit-completed'
    ) {
      throw new Error('emit failed');
    }
    Reflect.apply(emit as typeof logger.emit, logger, [event, data]);
  });
  const consoleError = spyOn(console, 'error').mockImplementation(() => {});
  try {
    const manager = new LifecycleManager({
      logger,
      enableLoggerExitHook: true,
      shutdownWarningTimeoutMS: -1,
    });
    await manager.registerComponent(new Plain(logger, 'c'));
    await manager.startAllComponents();
    logger.exit(0);
    await waitUntil(() => logger.didExit && !logger.isFinishingExit);

    const hold = deferred();
    logger.setBeforeExitCallback(async () => {
      await hold.promise;
      return { action: 'proceed' };
    });
    logger.exit(0);
    expect(logger.isPendingExit).toBe(true);
    expect((await manager.startComponent('c')).success).toBe(true);
    hold.resolve();
    await waitUntil(() => !logger.isPendingExit && !logger.isFinishingExit);
    await manager.stopAllComponents();
  } finally {
    consoleError.mockRestore();
  }
});

test('an exit made after a forced exit finished its leading exit is not left pending', async () => {
  const logger = new Logger({ sinks: [], callProcessExit: false });
  const stopGate = deferred();
  const manager = new LifecycleManager({
    logger,
    enableLoggerExitHook: true,
    shutdownWarningTimeoutMS: -1,
    repeatedShutdownRequestPolicy: {
      forceAfterCount: 1,
      onForceShutdown: (): void => {
        logger.exit(1);
      },
    },
  });
  const a = new Plain(logger, 'a');
  a.stop = (): Promise<void> => stopGate.promise;
  await manager.registerComponent(a);
  await manager.startAllComponents();

  logger.exit(0);
  await waitUntil(() => manager.getSystemState() === 'shutting-down');
  sendSignal(manager, 'SIGINT');
  await waitUntil(() => logger.didExit && !logger.isFinishingExit);
  expect(logger.exitCode).toBe(1);

  logger.exit(4);
  expect(logger.isPendingExit).toBe(true);
  stopGate.resolve();
  await waitUntil(() => !logger.isPendingExit && !logger.isFinishingExit);
  expect(logger.isPendingExit).toBe(false);
  expect(logger.exitCode).toBe(4);
  expect((await manager.startComponent('a')).success).toBe(true);
  await manager.stopAllComponents();
});

test.each(['exitState', 'request'] as const)(
  'the exit hook observes a promise passed as the logger exit %s, even one carrying its members',
  async (where) => {
    const tracked = trackedRejection();

    class RebuildingLogger extends Logger {
      public override setBeforeExitCallback(
        callback: Parameters<Logger['setBeforeExitCallback']>[0],
      ): void {
        if (callback === undefined) {
          super.setBeforeExitCallback(undefined);
          return;
        }
        // The promise carries the members the hook reads, so it looks valid.
        super.setBeforeExitCallback((request) => {
          if (where === 'request') {
            const carrier: unknown = Object.assign(tracked.promise, {
              requestedCode: request.requestedCode,
              isFirstExit: request.isFirstExit,
              exitState: request.exitState,
            });
            return callback(carrier as LoggerExitRequest);
          }
          void Object.defineProperties(tracked.promise, {
            phase: { get: () => request.exitState.phase },
            code: { get: () => request.exitState.code },
          });
          return callback({
            requestedCode: request.requestedCode,
            isFirstExit: request.isFirstExit,
            exitState: tracked.promise as unknown as LoggerExitState,
          });
        });
      }
    }

    const logger = new RebuildingLogger({
      sinks: [new ArraySink()],
      callProcessExit: false,
    });
    const manager = new LifecycleManager({
      logger,
      enableLoggerExitHook: true,
      shutdownWarningTimeoutMS: -1,
    });
    await manager.registerComponent(new Named(logger, { name: 'a' }));
    await manager.startAllComponents();

    logger.exit(0);
    await waitUntil(() => logger.didExit && !logger.isFinishingExit);
    expect(tracked.isObserved()).toBe(true);
    expect(manager.isComponentRunning('a')).toBe(false);
  },
);
