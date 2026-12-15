import { afterEach, beforeEach, expect, test } from 'bun:test';
import { Logger } from '../logger';
import { ArraySink } from '../logger/sinks/array';
import { BaseComponent } from './base-component';
import { InvalidComponentNameError } from './errors';
import { LifecycleManager } from './lifecycle-manager';
import type {
  LifecycleManagerOptions,
  RestartAllOptions,
  RestartComponentOptions,
  StopComponentOptions,
} from './types';
import { claimReports, Plain, setup } from './test-helpers';

// Options objects, the operation's own and nested ones, must be plain objects; each
// value is type-checked as it is read, before the next is read; and a promise refused
// anywhere has its rejection observed.

const unhandled: unknown[] = [];
const onUnhandled = (reason: unknown): void => {
  unhandled.push(reason);
};
let claimed: ReturnType<typeof claimReports> = claimReports();

beforeEach(() => {
  unhandled.length = 0;
  process.on('unhandledRejection', onUnhandled);
  claimed.release();
  claimed = claimReports();
});

afterEach(() => {
  process.off('unhandledRejection', onUnhandled);
  claimed.release();
});

async function settle(): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, 5));
}

function rejected(): Promise<never> {
  return Promise.reject(new Error('option rejected'));
}

function newLogger(): Logger {
  return new Logger({ sinks: [new ArraySink()], callProcessExit: false });
}

class CountsStops extends Plain {
  public stops = 0;
  public override stop(): Promise<void> {
    this.stops++;
    return Promise.resolve();
  }
}

test.each([
  ['an array', []],
  ['a function', () => {}],
] as const)(
  'restartComponent() refuses %s as stopOptions or startOptions without stopping the component',
  async (_label, value) => {
    const { logger, manager } = setup();
    const c = new CountsStops(logger, 'c');
    await manager.registerComponent(c);
    await manager.startComponent('c');
    try {
      for (const key of ['stopOptions', 'startOptions']) {
        const result = await manager.restartComponent('c', {
          [key]: value,
        });
        expect(result.code).toBe('invalid_options');
      }
      expect(c.stops).toBe(0);
      expect(manager.isComponentRunning('c')).toBe(true);
    } finally {
      await manager.stopAllComponents();
      await logger.close();
    }
  },
);

test('restartAllComponents() refuses an array as startupOptions without stopping anything', async () => {
  const { logger, manager } = setup();
  const c = new CountsStops(logger, 'c');
  await manager.registerComponent(c);
  await manager.startAllComponents();
  try {
    const result = await manager.restartAllComponents({
      startupOptions: [],
    } as unknown as RestartAllOptions);
    expect(result.shutdownResult.code).toBe('invalid_options');
    expect(c.stops).toBe(0);
  } finally {
    await manager.stopAllComponents();
    await logger.close();
  }
});

test.each([
  ['shutdownOptions', []],
  ['shutdownOptions', () => {}],
  ['repeatedShutdownRequestPolicy', []],
] as const)('the constructor refuses a non-plain %s', async (key, value) => {
  const logger = newLogger();
  try {
    expect(
      () =>
        new LifecycleManager({
          logger,
          [key]: value,
        }),
    ).toThrow(`${key} must be an options object`);
  } finally {
    await logger.close();
  }
});

test.each([
  [
    'stopAllComponents',
    (m: LifecycleManager, o: unknown) => m.stopAllComponents(o as never),
  ],
  [
    'stopComponent',
    (m: LifecycleManager, o: unknown) => m.stopComponent('c', o as never),
  ],
  [
    'restartAllComponents',
    (m: LifecycleManager, o: unknown) => m.restartAllComponents(o as never),
  ],
  [
    'restartComponent',
    (m: LifecycleManager, o: unknown) => m.restartComponent('c', o as never),
  ],
] as const)(
  '%s() refuses a rejected promise passed as its options, leaving the component running',
  async (_name, run) => {
    const { logger, manager } = setup();
    const c = new CountsStops(logger, 'c');
    await manager.registerComponent(c);
    await manager.startComponent('c');
    try {
      const result = (await run(manager, rejected())) as {
        code?: string;
        shutdownResult?: { code?: string };
      };
      expect(result.code ?? result.shutdownResult?.code).toBe(
        'invalid_options',
      );
      expect(c.stops).toBe(0);
      await settle();
      expect(unhandled).toEqual([]);
    } finally {
      await manager.stopAllComponents();
      await logger.close();
    }
  },
);

test.each([
  ['registerComponent', 'false'],
  ['insertComponentAt', 0],
] as const)(
  '%s() answers an invalid autoStart with invalid_options, unreported',
  async (operation, autoStart) => {
    const { logger, manager } = setup();
    const reasons: unknown[] = [];
    manager.on('component:registration-rejected', (data) => {
      reasons.push((data as { reason: unknown }).reason);
    });
    try {
      const c = new Plain(logger, 'c');
      const options = { autoStart } as unknown as { autoStart: boolean };
      const result =
        operation === 'registerComponent'
          ? await manager.registerComponent(c, options)
          : await manager.insertComponentAt(c, 'end', undefined, options);
      expect(result.code).toBe('invalid_options');
      expect(result.registered).toBe(false);
      expect(reasons).toEqual(['invalid_options']);
      expect(claimed.reports).toEqual([]);
    } finally {
      await logger.close();
    }
  },
);

test('getValue() answers an invalid option with invalid_options, unreported, and its error is no refusal afterwards', async () => {
  const { logger, manager } = setup();
  await manager.registerComponent(new Plain(logger, 'c'));
  try {
    const result = manager.getValue('c', 'key', {
      includeStopped: 0 as unknown as boolean,
    });
    expect(result.code).toBe('invalid_options');
    expect(claimed.reports).toEqual([]);

    // Thrown again by caller code, the same error is that code's failure.
    const refusal = (result as { error?: Error }).error;
    if (!(refusal instanceof Error)) {
      throw new Error('expected the refusal on error');
    }
    const stopResult = await manager.stopAllComponents({
      get timeoutMS(): number {
        throw refusal;
      },
    });
    expect(stopResult.code).toBe('operation_crashed');
  } finally {
    await logger.close();
  }
});

/**
 * A getter answering a thenable, counting both how often it is read and how often the
 * thenable's `then` is: the manager observes a thenable's rejection by reading `then`,
 * so a thenable handed out and never examined is one left unobserved.
 */
function countingThenableGetter(): {
  get: () => object;
  handedOut: () => number;
  thenReads: () => number;
} {
  let handed = 0;
  let reads = 0;
  const value = {
    get then(): (onFulfilled: unknown, onRejected: unknown) => void {
      reads++;
      return () => {};
    },
  };
  return {
    get: () => {
      handed++;
      return value;
    },
    handedOut: () => handed,
    thenReads: () => reads,
  };
}

test.each([
  [
    'a shutdownOptions.timeoutMS',
    (get: () => object): object => ({
      shutdownOptions: Object.defineProperty(
        { retryStalled: 'bad' },
        'timeoutMS',
        { get },
      ),
    }),
  ],
  [
    'a shutdownOptions.haltOnStall',
    (get: () => object): object => ({
      shutdownOptions: Object.defineProperty(
        { retryStalled: 'bad' },
        'haltOnStall',
        { get },
      ),
    }),
  ],
  [
    'a repeatedShutdownRequestPolicy.armedAfterFailureMS',
    (get: () => object): object => ({
      repeatedShutdownRequestPolicy: Object.defineProperty(
        { forceAfterCount: 'x', onForceShutdown: (): void => {} },
        'armedAfterFailureMS',
        { get },
      ),
    }),
  ],
] as const)(
  'the constructor observes %s promise it reads before refusing an invalid field',
  async (_label, makeOptions) => {
    const logger = newLogger();
    const thenable = countingThenableGetter();
    try {
      expect(
        () =>
          new LifecycleManager({
            logger,
            ...makeOptions(thenable.get),
          }),
      ).toThrow(TypeError);
      expect(thenable.thenReads()).toBe(thenable.handedOut());
    } finally {
      await logger.close();
    }
  },
);

test('the constructor refuses a promise as its logger, observing its rejection', async () => {
  expect(
    () =>
      new LifecycleManager({
        logger: rejected() as unknown as Logger,
      }),
  ).toThrow('logger must be a Logger, not a promise');
  await settle();
  expect(unhandled).toEqual([]);
});

test('the constructor refuses a promise as its options, observing its rejection', async () => {
  expect(
    () =>
      new LifecycleManager(
        rejected() as unknown as LifecycleManagerOptions & { logger: Logger },
      ),
  ).toThrow('LifecycleManager options must be an options object');
  await settle();
  expect(unhandled).toEqual([]);
});

class Named extends BaseComponent {
  public async start(): Promise<void> {}
  public async stop(): Promise<void> {}
}

test('a component name that is a promise is refused once read, its rejection observed', async () => {
  const logger = newLogger();
  let reads = 0;
  const options = {
    get name(): string {
      reads++;
      return rejected() as unknown as string;
    },
  };
  try {
    expect(() => new Named(logger, options)).toThrow(InvalidComponentNameError);
    expect(reads).toBe(1);
    await settle();
    expect(unhandled).toEqual([]);
  } finally {
    await logger.close();
  }
});

test.each([
  ['a promise', (): unknown => rejected()],
  ['a string', (): unknown => 'db'],
] as const)(
  'component dependencies given as %s are refused',
  async (_label, make) => {
    const logger = newLogger();
    try {
      expect(
        () =>
          new Named(logger, {
            name: 'c',
            dependencies: make() as string[],
          }),
      ).toThrow('dependencies must be an array');
      await settle();
      expect(unhandled).toEqual([]);
    } finally {
      await logger.close();
    }
  },
);

test('null selects the default for every option in the public types', async () => {
  const stop: StopComponentOptions = {
    forceImmediate: null,
    allowStopWithRunningDependents: null,
    timeout: null,
  };
  const restart: RestartComponentOptions = {
    stopOptions: null,
    startOptions: { forceStalled: null, allowDuringBulkStartup: null },
  };
  const { logger, manager } = setup({
    shutdownOptions: null,
    attachSignalsOnStart: null,
    enableLoggerExitHook: null,
    repeatedShutdownRequestPolicy: null,
  });
  const c = new Named(logger, { name: 'c', dependencies: null });
  try {
    expect(
      (await manager.registerComponent(c, { autoStart: null })).success,
    ).toBe(true);
    expect((await manager.startComponent('c')).success).toBe(true);
    expect((await manager.restartComponent('c', restart)).success).toBe(true);
    expect((await manager.stopComponent('c', stop)).success).toBe(true);
    expect(manager.getValue('c', 'key', { includeStopped: null }).code).toBe(
      'stopped',
    );
    expect(
      (
        await manager.restartAllComponents({
          startupOptions: null,
          shutdownTimeoutMS: null,
        })
      ).shutdownResult.success,
    ).toBe(true);
  } finally {
    await manager.stopAllComponents();
    await logger.close();
  }
});
