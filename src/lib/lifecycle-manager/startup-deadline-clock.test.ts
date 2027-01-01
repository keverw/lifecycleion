import { expect, test } from 'bun:test';
import { testMS } from '../internal/time-test-utils';
import { Logger } from '../logger';
import { ArraySink } from '../logger/sinks/array';
import { LifecycleManager } from './lifecycle-manager';
import { deferred, Plain, setup } from './test-helpers';

// A bulk startup's budget is a point in time: synchronous caller code can spend it
// before the timer ever runs, and the startup reads the clock where that matters. The
// budgets leave room for the startup's own setup on a slow runner, which counts
// against them too, and each block is well past its budget.

// Synchronous caller code that takes `ms`: no timer can run meanwhile.
function block(ms: number): void {
  Bun.sleepSync(ms);
}

test('a start whose option reads spend the bulk budget does not call start() and is reported skipped', async () => {
  const { logger, manager } = setup();
  const slow = new Plain(logger, 'slow');
  const skipped: string[] = [];
  manager.on('component:start-skipped', (event: unknown) => {
    skipped.push((event as { name: string }).name);
  });
  let starts = 0;
  slow.start = () => {
    starts++;
    return Promise.resolve();
  };
  await manager.registerComponent(slow);
  // Read as the start prepares, before it claims the component.
  Object.defineProperty(slow, 'startupTimeoutMS', {
    get: () => {
      block(testMS(100));
      return 1000;
    },
  });

  try {
    const result = await manager.startAllComponents({ timeoutMS: testMS(50) });
    expect(result.code).toBe('startup_timeout');
    expect(result.timedOut).toBe(true);
    expect(starts).toBe(0);
    expect(manager.isComponentRunning('slow')).toBe(false);
    expect(skipped).toEqual(['slow']);
  } finally {
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a startup whose last member is skipped by a listener that spends the budget answers startup_timeout', async () => {
  const { logger, manager } = setup();
  const base = new Plain(logger, 'base');
  // Optional when it fails, so the startup goes on; required once its dependent is
  // checked, so that dependent is skipped.
  let isBaseOptional = true;
  Object.defineProperty(base, 'optional', { get: () => isBaseOptional });
  base.start = () => Promise.reject(new Error('base failed'));
  const last = new Plain(logger, 'last', ['base']);
  await manager.registerComponent(base);
  await manager.registerComponent(last);
  manager.on('component:start-failed-optional', () => {
    isBaseOptional = false;
  });
  manager.on('component:start-skipped', () => block(testMS(100)));

  try {
    const result = await manager.startAllComponents({ timeoutMS: testMS(50) });
    expect(result.skippedDueToDependency).toEqual(['last']);
    expect(result.code).toBe('startup_timeout');
    expect(result.timedOut).toBe(true);
  } finally {
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a startup whose final reconciliation spends the budget answers startup_timeout', async () => {
  const { logger, manager } = setup();
  const base = new Plain(logger, 'base');
  let isBaseOptional = true;
  Object.defineProperty(base, 'optional', { get: () => isBaseOptional });
  base.start = () => Promise.reject(new Error('base failed'));
  const last = new Plain(logger, 'last', ['base']);
  const flaky = new Plain(logger, 'flaky');
  // Read when the startup reconciles the stop it reports: past the budget by then.
  let isSlowOnce = false;
  Object.defineProperty(flaky, 'optional', {
    get: () => {
      if (isSlowOnce) {
        isSlowOnce = false;
        block(testMS(100));
      }
      return true;
    },
  });
  await manager.registerComponent(flaky);
  await manager.registerComponent(base);
  await manager.registerComponent(last);
  manager.on('component:start-failed-optional', () => {
    isBaseOptional = false;
  });
  // The last member is skipped; its listener reports the optional one down.
  manager.on('component:start-skipped', () => {
    isSlowOnce = true;
    (
      flaky as unknown as { reportUnexpectedStop: () => boolean }
    ).reportUnexpectedStop();
  });

  try {
    const result = await manager.startAllComponents({ timeoutMS: testMS(50) });
    expect(result.skippedDueToDependency).toEqual(['last']);
    expect(result.code).toBe('startup_timeout');
    expect(result.timedOut).toBe(true);
  } finally {
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a startup whose own option reads spend the budget does not call start()', async () => {
  const { logger, manager } = setup();
  const only = new Plain(logger, 'only');
  let starts = 0;
  only.start = () => {
    starts++;
    return Promise.resolve();
  };
  await manager.registerComponent(only);
  // Read as the startup is accepted, before its timer is armed.
  const options = { timeoutMS: testMS(50) };
  Object.defineProperty(options, 'ignoreStalledComponents', {
    enumerable: true,
    get: () => {
      block(testMS(100));
      return false;
    },
  });

  try {
    const result = await manager.startAllComponents(options);
    expect(result.code).toBe('startup_timeout');
    expect(result.timedOut).toBe(true);
    expect(starts).toBe(0);
  } finally {
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a startup whose budget is spent before its order is read reads no dependencies', async () => {
  const { logger, manager } = setup();
  const reads: string[] = [];
  for (const name of ['first', 'second', 'third']) {
    const component = new Plain(logger, name);
    Object.defineProperty(component, 'dependencies', {
      get: () => {
        reads.push(name);
        block(25);
        return [];
      },
    });
    await manager.registerComponent(component);
  }
  reads.length = 0;
  const options = { timeoutMS: testMS(50) };
  Object.defineProperty(options, 'ignoreStalledComponents', {
    enumerable: true,
    get: () => {
      block(testMS(100));
      return false;
    },
  });

  try {
    const result = await manager.startAllComponents(options);
    expect(result.code).toBe('startup_timeout');
    expect(result.startedComponents).toEqual([]);
    expect(reads).toEqual([]);
  } finally {
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a dependency read that spends the budget is the last one the startup makes', async () => {
  const { logger, manager } = setup();
  const reads: string[] = [];
  // Only the startup's own read is slow, not those of registration and cleanup.
  let isSlow = false;
  for (const name of ['first', 'second', 'third']) {
    const component = new Plain(logger, name);
    Object.defineProperty(component, 'dependencies', {
      get: () => {
        reads.push(name);
        if (isSlow && name === 'first') {
          block(testMS(100));
        }
        return [];
      },
    });
    await manager.registerComponent(component);
  }
  reads.length = 0;

  try {
    isSlow = true;
    const result = await manager.startAllComponents({ timeoutMS: testMS(50) });
    isSlow = false;
    expect(result.code).toBe('startup_timeout');
    expect(result.startedComponents).toEqual([]);
    expect(reads).toEqual(['first']);
  } finally {
    isSlow = false;
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a startup whose last dependency read spends the budget answers startup_timeout, not a cycle that read made', async () => {
  const { logger, manager } = setup();
  const first = new Plain(logger, 'first');
  const second = new Plain(logger, 'second');
  await manager.registerComponent(first);
  await manager.registerComponent(second);
  // A cycle the lists form only once the startup reads them, the last read slow.
  Object.defineProperty(first, 'dependencies', { get: () => ['second'] });
  Object.defineProperty(second, 'dependencies', {
    get: () => {
      block(testMS(100));
      return ['first'];
    },
  });

  try {
    const result = await manager.startAllComponents({ timeoutMS: testMS(50) });
    expect(result.code).toBe('startup_timeout');
    expect(result.startedComponents).toEqual([]);
  } finally {
    Object.defineProperty(second, 'dependencies', { get: () => [] });
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a start whose starting listener spends the bulk budget does not call start()', async () => {
  const { logger, manager } = setup();
  const late = new Plain(logger, 'late');
  let starts = 0;
  let stops = 0;
  late.start = () => {
    starts++;
    return Promise.resolve();
  };
  late.stop = () => {
    stops++;
    return Promise.resolve();
  };
  Object.defineProperty(late, 'ownsLateStartCleanup', { value: true });
  await manager.registerComponent(late);
  manager.on('component:starting', () => block(testMS(100)));

  try {
    const result = await manager.startAllComponents({ timeoutMS: testMS(50) });
    expect(result.code).toBe('startup_timeout');
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(starts).toBe(0);
    expect(stops).toBe(0);
    expect(manager.isComponentRunning('late')).toBe(false);
    // Nothing of the attempt is left holding the component.
    expect(manager.getComponentStatus('late')?.state).toBe('registered');
    expect((await manager.startComponent('late')).success).toBe(true);
    expect(starts).toBe(1);
  } finally {
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a start the bulk deadline skips keeps its timed-out state and last error, and announces no timeout', async () => {
  const { logger, manager } = setup();
  const late = new Plain(logger, 'late');
  let starts = 0;
  const start = deferred();
  late.start = () => {
    starts++;
    return start.promise;
  };
  Object.defineProperty(late, 'startupTimeoutMS', {
    configurable: true,
    value: 10,
  });
  await manager.registerComponent(late);
  expect((await manager.startComponent('late')).code).toBe(
    'component_startup_timeout',
  );
  // The start gives up only now that it has timed out, however slow the runner is.
  start.reject(new Error('gave up'));
  await new Promise((resolve) => setTimeout(resolve, testMS(20)));
  expect(manager.getComponentStatus('late')?.state).toBe('starting-timed-out');
  const lastError = manager.getComponentStatus('late')?.lastError;
  expect(lastError).toBeDefined();

  const reported: number[] = [];
  manager.on('component:start-timeout', (event: unknown) => {
    reported.push((event as { timeoutMS: number }).timeoutMS);
  });
  let shouldSpend = true;
  manager.on('component:starting', () => {
    if (shouldSpend) {
      block(testMS(100));
    }
  });
  try {
    const result = await manager.startAllComponents({ timeoutMS: testMS(50) });
    expect(result.code).toBe('startup_timeout');
    expect(starts).toBe(1);
    expect(manager.getComponentStatus('late')?.state).toBe(
      'starting-timed-out',
    );
    expect(manager.getComponentStatus('late')?.lastError).toBe(lastError);
    expect(reported).toEqual([]);
  } finally {
    shouldSpend = false;
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a bulk timeout reports the whole budget, however much of it was left at the claim', async () => {
  const { logger, manager } = setup();
  const first = new Plain(logger, 'first');
  first.start = () => {
    // Part of the budget, with most of it left for `second` to start in.
    block(testMS(10));
    return Promise.resolve();
  };
  const second = new Plain(logger, 'second', ['first']);
  second.start = () => new Promise<void>(() => {});
  Object.defineProperty(second, 'ownsLateStartCleanup', { value: true });
  await manager.registerComponent(first);
  await manager.registerComponent(second);
  const reported: { name: string; timeoutMS: number }[] = [];
  manager.on('component:start-timeout', (event: unknown) => {
    const { name, timeoutMS } = event as { name: string; timeoutMS: number };
    reported.push({ name, timeoutMS });
  });

  try {
    const result = await manager.startAllComponents({ timeoutMS: testMS(100) });
    expect(result.code).toBe('startup_timeout');
    expect(reported).toEqual([{ name: 'second', timeoutMS: testMS(100) }]);
  } finally {
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a start a starting listener skips for the deadline is closed by component:start-skipped', async () => {
  const { logger, manager } = setup();
  const late = new Plain(logger, 'late');
  await manager.registerComponent(late);
  const events: string[] = [];
  for (const event of [
    'component:starting',
    'component:started',
    'component:start-failed',
    'component:start-timeout',
    'component:start-skipped',
  ] as const) {
    manager.on(event, () => {
      events.push(event);
    });
  }
  manager.on('component:starting', () => block(testMS(100)));

  try {
    const result = await manager.startAllComponents({ timeoutMS: testMS(50) });
    expect(result.code).toBe('startup_timeout');
    expect(events).toEqual(['component:starting', 'component:start-skipped']);
  } finally {
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a deferred auto-start a starting listener skips for the deadline is reported as not attempted', async () => {
  const sink = new ArraySink();
  const logger = new Logger({ sinks: [sink], callProcessExit: false });
  const manager = new LifecycleManager({
    logger,
    shutdownWarningTimeoutMS: -1,
  });
  const root = new Plain(logger, 'root');
  const deferredStart = new Plain(logger, 'deferred');
  let starts = 0;
  deferredStart.start = () => {
    starts++;
    return Promise.resolve();
  };
  root.start = async () => {
    expect(
      await manager.registerComponent(deferredStart, { autoStart: true }),
    ).toMatchObject({ autoStartDeferred: true });
  };
  await manager.registerComponent(root);
  manager.on('component:starting', (event: unknown) => {
    if ((event as { name: string }).name === 'deferred') {
      block(testMS(100));
    }
  });

  try {
    const result = await manager.startAllComponents({ timeoutMS: testMS(50) });
    expect(result.code).toBe('startup_timeout');
    expect(starts).toBe(0);
    const warning = sink.logs.find((entry) =>
      entry.message.includes('deferred auto-starts were not attempted'),
    );
    expect(warning?.params).toMatchObject({ components: ['deferred'] });
  } finally {
    await manager.stopAllComponents();
    await logger.close();
  }
});
