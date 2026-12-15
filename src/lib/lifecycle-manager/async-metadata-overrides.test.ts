import { afterEach, beforeEach, expect, test } from 'bun:test';
import { LifecycleManager } from './lifecycle-manager';
import type { ComponentStatus } from './types';
import { claimReports, Plain, setup } from './test-helpers';

// A component's metadata methods are synchronous: the manager never waits for one. An
// accidentally `async` override answers a promise, which the manager refuses or ignores
// - and observes, so its rejection is not left unhandled.

const unhandled: unknown[] = [];
const onUnhandled = (reason: unknown): void => {
  unhandled.push(reason);
};

// Refusals are reported on the global channel; claimed so they do not print.
let releaseReports: () => void = () => {};

beforeEach(() => {
  unhandled.length = 0;
  process.on('unhandledRejection', onUnhandled);
  releaseReports = claimReports().release;
});

afterEach(() => {
  process.off('unhandledRejection', onUnhandled);
  releaseReports();
});

async function settle(): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, 5));
}

function rejected(): Promise<never> {
  return Promise.reject(new Error('metadata rejected'));
}

test.each([
  ['getDependencies', 'registerComponent'],
  ['getName', 'registerComponent'],
  ['_isRegisteredWithManager', 'registerComponent'],
  ['isOptional', 'startAllComponents'],
  ['onStartupAborted', 'registerComponent'],
] as const)(
  'a %s that answers a rejected promise leaves no unhandled rejection after %s',
  async (member, operation) => {
    const { logger, manager } = setup();
    const a = new Plain(logger, 'a');
    if (operation === 'startAllComponents') {
      // Optionality is read for a member whose start fails.
      a.start = (): Promise<void> => Promise.reject(new Error('start failed'));
      await manager.registerComponent(a);
    }
    if (member === 'onStartupAborted') {
      // A removed hook, read as a property: a getter answering a rejected promise.
      Object.defineProperty(a, member, { get: rejected, configurable: true });
    } else {
      Object.assign(a, { [member]: rejected });
    }

    try {
      await (operation === 'registerComponent'
        ? manager.registerComponent(a)
        : manager.startAllComponents());
      await settle();
      expect(unhandled).toEqual([]);
    } finally {
      await manager.stopAllComponents();
      await logger.close();
    }
  },
);

/** Whether a report, or its cause, says `text`. */
function reported(reports: unknown[], text: string): boolean {
  return reports.some((report) => {
    const error = report as Error;
    return (
      error.message.includes(text) ||
      ((error.cause as Error | undefined)?.message.includes(text) ?? false)
    );
  });
}

test('an async getComponentStatus() override is contained and left out of getAllComponentStatuses()', async () => {
  class Overriding extends LifecycleManager {
    public override getComponentStatus(): ComponentStatus | undefined {
      return rejected() as unknown as ComponentStatus;
    }
  }
  const { logger } = setup();
  const manager = new Overriding({ logger, shutdownWarningTimeoutMS: -1 });
  await manager.registerComponent(new Plain(logger, 'a'));
  const { reports, release } = claimReports();

  try {
    expect(manager.getAllComponentStatuses()).toEqual([]);
    await settle();
    expect(unhandled).toEqual([]);
    expect(reported(reports, 'getComponentStatus() answered a promise')).toBe(
      true,
    );
  } finally {
    release();
    await logger.close();
  }
});

test('an async isComponentRunning() override is contained during a shutdown', async () => {
  class Overriding extends LifecycleManager {
    public override isComponentRunning(name: string): boolean {
      super.isComponentRunning(name);
      return rejected() as unknown as boolean;
    }
  }
  const { logger } = setup();
  const manager = new Overriding({ logger, shutdownWarningTimeoutMS: -1 });
  await manager.registerComponent(new Plain(logger, 'a'));
  await manager.startComponent('a');
  const { release } = claimReports();

  try {
    expect((await manager.stopAllComponents()).success).toBe(true);
    await settle();
    expect(unhandled).toEqual([]);
  } finally {
    release();
    await logger.close();
  }
});

test('a startupTimeoutMS getter answering a rejected promise is refused without an unhandled rejection', async () => {
  const { logger, manager } = setup();
  const a = new Plain(logger, 'a');
  Object.defineProperty(a, 'startupTimeoutMS', { get: rejected });
  await manager.registerComponent(a);

  try {
    expect((await manager.startComponent('a')).code).toBe('invalid_options');
    await settle();
    expect(unhandled).toEqual([]);
  } finally {
    await logger.close();
  }
});

test('an onShutdownForce getter answering a rejected promise is ignored without an unhandled rejection', async () => {
  const { logger, manager } = setup();
  const a = new Plain(logger, 'a');
  await manager.registerComponent(a);
  await manager.startComponent('a');
  Object.defineProperty(a, 'onShutdownForce', { get: rejected });

  try {
    expect((await manager.stopComponent('a')).success).toBe(true);
    await settle();
    expect(unhandled).toEqual([]);
  } finally {
    await logger.close();
  }
});

test('an async isOptional() is reported, and the component counts as required', async () => {
  const { logger, manager } = setup();
  const a = new Plain(logger, 'a');
  Object.assign(a, { isOptional: rejected });
  await manager.registerComponent(a);
  const { reports, release } = claimReports();

  try {
    manager.validateDependencies();
    await manager.startAllComponents();
    await settle();
    expect(unhandled).toEqual([]);
    expect(reported(reports, 'isOptional() answered a promise')).toBe(true);
  } finally {
    release();
    await manager.stopAllComponents();
    await logger.close();
  }
});

test.each(['healthCheckTimeoutMS', 'signalTimeoutMS'] as const)(
  'a %s getter answering a rejected promise is refused without an unhandled rejection',
  async (setting) => {
    const { logger, manager } = setup();
    const a = new Plain(logger, 'a');
    Object.assign(a, {
      healthCheck: () => ({ healthy: true }),
      onReload: () => {},
    });
    Object.defineProperty(a, setting, { get: rejected });
    await manager.registerComponent(a);
    await manager.startComponent('a');

    try {
      if (setting === 'healthCheckTimeoutMS') {
        expect((await manager.checkComponentHealth('a')).code).toBe(
          'invalid_options',
        );
      } else {
        await manager.triggerReload();
      }
      await settle();
      expect(unhandled).toEqual([]);
    } finally {
      await manager.stopAllComponents();
      await logger.close();
    }
  },
);

test('a healthCheck getter answering a rejected promise does not make the component healthy', async () => {
  const { logger, manager } = setup();
  const a = new Plain(logger, 'a');
  Object.defineProperty(a, 'healthCheck', { get: rejected });
  await manager.registerComponent(a);
  await manager.startComponent('a');
  const { release } = claimReports();

  try {
    expect((await manager.checkComponentHealth('a')).healthy).toBe(false);
    expect((await manager.checkAllHealth()).healthy).toBe(false);
    await settle();
    expect(unhandled).toEqual([]);
  } finally {
    release();
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('an allowStopWithRunningDependents getter answering a rejected promise grants nothing', async () => {
  const { logger, manager } = setup();
  await manager.registerComponent(new Plain(logger, 'db'));
  await manager.registerComponent(new Plain(logger, 'api', ['db']));
  await manager.startAllComponents();
  const options = {};
  Object.defineProperty(options, 'allowStopWithRunningDependents', {
    get: rejected,
  });

  try {
    const result = await manager.stopComponent('db', options);
    expect(result.success).toBe(false);
    expect(result.code).toBe('invalid_options');
    expect(manager.isComponentRunning('db')).toBe(true);
    await settle();
    expect(unhandled).toEqual([]);
  } finally {
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('an unregister forceStop getter answering a rejected promise grants nothing', async () => {
  const { logger, manager } = setup();
  await manager.registerComponent(new Plain(logger, 'db'));
  await manager.registerComponent(new Plain(logger, 'api', ['db']));
  await manager.startAllComponents();
  const options = {};
  Object.defineProperty(options, 'forceStop', { get: rejected });

  try {
    const result = await manager.unregisterComponent('db', options);
    expect(result.success).toBe(false);
    expect(manager.isComponentRunning('db')).toBe(true);
    await settle();
    expect(unhandled).toEqual([]);
  } finally {
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a stopAllComponents timeoutMS getter answering a rejected promise is refused without an unhandled rejection', async () => {
  const { logger, manager } = setup();
  await manager.registerComponent(new Plain(logger, 'a'));
  await manager.startComponent('a');
  const options = {};
  Object.defineProperty(options, 'timeoutMS', { get: rejected });

  try {
    expect((await manager.stopAllComponents(options)).code).toBe(
      'invalid_options',
    );
    await settle();
    expect(unhandled).toEqual([]);
  } finally {
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a component started by a started listener that stalls it attaches signals', async () => {
  const { logger, manager } = setup({ attachSignalsOnStart: true });
  let attachCalls = 0;
  manager.attachSignals = (): void => {
    attachCalls++;
  };
  const stuck = new Plain(logger, 'stuck');
  Object.assign(stuck, { onShutdownForce: undefined });
  await manager.registerComponent(stuck);
  let stop: Promise<unknown> | undefined;
  manager.once('component:started', () => {
    stop = manager.stopComponent('stuck', { forceImmediate: true });
  });

  try {
    await manager.startComponent('stuck');
    await stop;
    expect(manager.getStalledComponents().map(({ name }) => name)).toEqual([
      'stuck',
    ]);
    expect(attachCalls).toBe(1);
  } finally {
    await logger.close();
  }
});

test('an allowStopWithRunningDependents whose then cannot be read grants nothing', async () => {
  const { logger, manager } = setup();
  await manager.registerComponent(new Plain(logger, 'db'));
  await manager.registerComponent(new Plain(logger, 'api', ['db']));
  await manager.startAllComponents();
  const unreadable = {
    get then(): never {
      throw new Error('Cannot read then');
    },
  };

  try {
    const result = await manager.stopComponent('db', {
      allowStopWithRunningDependents: unreadable as unknown as boolean,
    });
    expect(result.code).toBe('invalid_options');
    expect(manager.isComponentRunning('db')).toBe(true);
  } finally {
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a callable healthCheck carrying its own then still runs', async () => {
  const { logger, manager } = setup();
  const a = new Plain(logger, 'a');
  let calls = 0;
  Object.assign(a, {
    healthCheck: Object.assign(
      () => {
        calls++;
        return { healthy: true };
      },
      { then(): void {} },
    ),
  });
  await manager.registerComponent(a);
  await manager.startComponent('a');

  try {
    expect((await manager.checkComponentHealth('a')).healthy).toBe(true);
    expect(calls).toBe(1);
  } finally {
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a promise-valued startupTimeoutMS has its then read once', async () => {
  const { logger, manager } = setup();
  const a = new Plain(logger, 'a');
  let thenReads = 0;
  const value = {
    get then(): undefined {
      thenReads++;
      return undefined;
    },
  };
  Object.defineProperty(a, 'startupTimeoutMS', { get: () => value });
  await manager.registerComponent(a);

  try {
    expect((await manager.startComponent('a')).code).toBe('invalid_options');
    expect(thenReads).toBe(1);
  } finally {
    await logger.close();
  }
});
