import { expect, test } from 'bun:test';
import { sleep } from '../sleep';
import type { LifecycleManager } from './lifecycle-manager';
import { deferred, fakeSignals, Plain, setup } from './test-helpers';
import type { LifecycleManagerOptions, StartupOptions } from './types';

// A start the manager gave up on, still pending, may have come up and be using its
// dependencies, and nothing can end it. So `haltOnStall`, the default, keeps them up as it
// does for a stall, until `start()` settles.

async function waitFor(isDone: () => boolean): Promise<void> {
  for (let waited = 0; !isDone() && waited < 2000; waited += 10) {
    await sleep(10);
  }
}

// `app` depends on `db` and hangs in `start()`; `other` is unrelated.
async function register(options: Partial<LifecycleManagerOptions> = {}) {
  const { logger, manager } = setup(options);
  const calls: string[] = [];
  const start = deferred();
  start.promise.catch(() => {});
  const add = async (name: string, dependencies: string[] = []) => {
    const component = new Plain(logger, name, dependencies);
    component.stop = () => {
      calls.push(`${name} stopped`);
      return Promise.resolve();
    };
    component.onShutdownWarning = () => {
      calls.push(`${name} warned`);
    };
    await manager.registerComponent(component);
    return component;
  };
  await add('db');
  await add('other');
  const app = await add('app', ['db']);
  app.start = () => start.promise;
  Object.defineProperty(app, 'startupTimeoutMS', { value: 20 });
  return {
    manager,
    start,
    calls,
    hang: async (): Promise<void> => {
      await manager.startComponent('db');
      await manager.startComponent('other');
      expect((await manager.startComponent('app')).code).toBe(
        'component_startup_timeout',
      );
    },
    end: async (): Promise<void> => {
      start.resolve();
      await waitFor(() => !manager.isComponentRunning('app'));
      await manager.stopAllComponents();
      await logger.close();
    },
  };
}

// `app` comes up and its stop fails; `last` then fails the startup.
async function registerStalling(options: Partial<LifecycleManagerOptions>) {
  const { logger, manager } = setup(options);
  const app = new Plain(logger, 'app', ['db']);
  let isBroken = true;
  const stop = () =>
    isBroken ? Promise.reject(new Error('stop failed')) : Promise.resolve();
  app.stop = stop;
  Object.assign(app, { onShutdownForce: stop });
  const last = new Plain(logger, 'last', ['app']);
  last.start = () => Promise.reject(new Error('bad config'));
  await manager.registerComponent(new Plain(logger, 'db'));
  await manager.registerComponent(app);
  await manager.registerComponent(last);
  return {
    manager,
    end: async (): Promise<void> => {
      isBroken = false;
      await manager.stopAllComponents();
      await logger.close();
    },
  };
}

function running(manager: LifecycleManager): string[] {
  return manager.getRunningComponentNames();
}

for (const outcome of ['resolves', 'rejects'] as const) {
  test(`a shutdown keeps up only what a hung start depends on, and it is stopped once start() ${outcome}`, async () => {
    const { manager, start, calls, hang, end } = await register({
      shutdownWarningTimeoutMS: 100,
    });
    try {
      await hang();
      const result = await manager.stopAllComponents();
      expect(result.code).toBe('cleanup_incomplete');
      expect(running(manager)).toEqual(['db']);
      // Not asked to drain while it has to stay available.
      expect(calls).toEqual(['other warned', 'other stopped']);

      if (outcome === 'resolves') {
        start.resolve();
      } else {
        start.reject(new Error('gave up'));
      }
      await waitFor(() => running(manager).length === 0);
      expect(running(manager)).toEqual([]);
      expect(calls.filter((call) => call.endsWith('stopped'))).toEqual(
        outcome === 'resolves'
          ? ['other stopped', 'app stopped', 'db stopped']
          : ['other stopped', 'db stopped'],
      );
    } finally {
      await end();
    }
  });
}

test('a start that times out while the shutdown waits on it keeps its dependencies up', async () => {
  const { manager, start, end } = await register();
  try {
    await manager.startComponent('db');
    void manager.startComponent('app');
    expect((await manager.stopAllComponents()).code).toBe('cleanup_incomplete');
    expect(running(manager)).toEqual(['db']);
    start.reject(new Error('gave up'));
    await waitFor(() => running(manager).length === 0);
    expect(running(manager)).toEqual([]);
  } finally {
    await end();
  }
});

for (const shouldHalt of [true, false]) {
  test(`stopComponent() beside a hung start follows shutdownOptions.haltOnStall (${shouldHalt})`, async () => {
    const { manager, hang, end } = await register({
      shutdownOptions: { haltOnStall: shouldHalt },
    });
    try {
      await hang();
      expect((await manager.stopComponent('db')).code).toBe(
        shouldHalt ? 'has_running_dependents' : undefined,
      );
      expect(manager.isComponentRunning('db')).toBe(shouldHalt);
      if (shouldHalt) {
        expect(
          (
            await manager.stopComponent('db', {
              allowStopWithRunningDependents: true,
            })
          ).success,
        ).toBe(true);
      }
    } finally {
      await end();
    }
  });

  test(`a shutdown's own haltOnStall decides over the configured one beside a hung start (${shouldHalt})`, async () => {
    const { manager, hang, end } = await register({
      shutdownOptions: { haltOnStall: !shouldHalt },
      detachSignalsOnStop: true,
    });
    const signals = fakeSignals(manager);
    try {
      manager.attachSignals();
      await hang();
      expect(
        (await manager.stopAllComponents({ haltOnStall: shouldHalt })).code,
      ).toBe('cleanup_incomplete');
      expect(running(manager)).toEqual(shouldHalt ? ['db'] : []);
      expect(signals.isAttached()).toBe(shouldHalt);
    } finally {
      await end();
    }
  });
}

test('allowStopWithPendingStarts releases what a hung start depends on', async () => {
  const { manager, hang, end } = await register();
  try {
    await hang();
    expect(
      (await manager.stopAllComponents({ allowStopWithPendingStarts: true }))
        .code,
    ).toBe('cleanup_incomplete');
    expect(running(manager)).toEqual([]);
  } finally {
    await end();
  }
});

test('unregistering a hung component releases what it depends on', async () => {
  const { manager, hang, end } = await register();
  try {
    await hang();
    await manager.stopAllComponents();
    expect(running(manager)).toEqual(['db']);
    expect((await manager.unregisterComponent('app')).success).toBe(true);
    await waitFor(() => running(manager).length === 0);
    expect(running(manager)).toEqual([]);
  } finally {
    await end();
  }
});

test('waitForAbandonedStarts that runs out of budget leaves up what a hung start depends on', async () => {
  const { manager, start, hang, end } = await register();
  let passes = 0;
  manager.on('lifecycle-manager:shutdown-initiated', () => {
    passes++;
  });
  try {
    await hang();
    expect(
      (
        await manager.stopAllComponents({
          timeoutMS: 40,
          waitForAbandonedStarts: true,
        })
      ).code,
    ).toBe('shutdown_timeout');
    await sleep(60);
    expect(running(manager)).toEqual(['db']);
    // The one that follows at once finds nothing more to do, and is not repeated.
    expect(passes).toBe(2);
    start.reject(new Error('gave up'));
    await waitFor(() => running(manager).length === 0);
    expect(running(manager)).toEqual([]);
  } finally {
    await end();
  }
});

for (const doesOwnCleanup of [false, true]) {
  for (const outcome of ['resolves', 'rejects'] as const) {
    test(`signals stay attached for a hung start with nothing else left, until it ${outcome} (ownsLateStartCleanup: ${doesOwnCleanup})`, async () => {
      const { manager, start, end } = await register({
        detachSignalsOnStop: true,
      });
      const signals = fakeSignals(manager);
      Object.assign(manager.getComponentInstance('app') as Plain, {
        ownsLateStartCleanup: doesOwnCleanup,
      });
      try {
        manager.attachSignals();
        await manager.startComponent('other');
        await manager.startComponent('app', {
          allowNonRunningDependencies: true,
        });
        expect((await manager.stopAllComponents()).code).toBe(
          'cleanup_incomplete',
        );
        expect(running(manager)).toEqual([]);
        expect(signals.isAttached()).toBe(true);
        if (outcome === 'resolves') {
          start.resolve();
        } else {
          start.reject(new Error('gave up'));
        }
        await waitFor(() => !signals.isAttached());
        expect(signals.isAttached()).toBe(false);
        expect(signals.detachCalls()).toBe(1);
      } finally {
        await end();
      }
    });
  }
}

test('a shutdown that ran out of budget beside a hung start is followed at once for what it did not reach', async () => {
  const { manager, hang, end } = await register({
    shutdownWarningTimeoutMS: 60,
  });
  try {
    // Outlasts the budget, so the shutdown ends before it stops anything.
    const other = manager.getComponentInstance('other') as Plain;
    Object.assign(other, { onShutdownWarning: () => new Promise(() => {}) });
    await hang();
    expect((await manager.stopAllComponents({ timeoutMS: 10 })).code).toBe(
      'shutdown_timeout',
    );
    expect(running(manager)).toEqual(['db', 'other']);
    await waitFor(() => !manager.isComponentRunning('other'));
    expect(running(manager)).toEqual(['db']);
  } finally {
    await end();
  }
});

// Which setting a failed startup's rollback, a shutdown and stopComponent() each follow.
const settings: {
  options: Partial<LifecycleManagerOptions>;
  call?: StartupOptions;
  doesRollbackHalt: boolean;
  doesShutdownHalt: boolean;
}[] = [
  { options: {}, doesRollbackHalt: true, doesShutdownHalt: true },
  {
    options: { haltOnStall: false },
    doesRollbackHalt: false,
    doesShutdownHalt: false,
  },
  {
    options: { startupOptions: { haltOnStall: false } },
    doesRollbackHalt: false,
    doesShutdownHalt: true,
  },
  {
    options: { shutdownOptions: { haltOnStall: false } },
    doesRollbackHalt: true,
    doesShutdownHalt: false,
  },
  {
    options: { haltOnStall: false, startupOptions: { haltOnStall: true } },
    doesRollbackHalt: true,
    doesShutdownHalt: false,
  },
  {
    options: { haltOnStall: false, shutdownOptions: { haltOnStall: true } },
    doesRollbackHalt: false,
    doesShutdownHalt: true,
  },
  {
    options: { haltOnStall: false, startupOptions: { haltOnStall: null } },
    doesRollbackHalt: false,
    doesShutdownHalt: false,
  },
  {
    options: { startupOptions: { haltOnStall: true } },
    call: { haltOnStall: false },
    doesRollbackHalt: false,
    doesShutdownHalt: true,
  },
  {
    options: { startupOptions: { haltOnStall: false } },
    call: { haltOnStall: true },
    doesRollbackHalt: true,
    doesShutdownHalt: true,
  },
];

for (const { options, call, doesRollbackHalt, doesShutdownHalt } of settings) {
  const label = JSON.stringify({ ...options, ...(call && { call }) });

  test(`a failed startup keeps up what a hung start depends on by its own haltOnStall: ${label}`, async () => {
    const { manager, start, end } = await register(options);
    try {
      expect((await manager.startAllComponents(call)).code).toBe(
        'required_component_failed',
      );
      expect(running(manager)).toEqual(doesRollbackHalt ? ['db'] : []);
      start.reject(new Error('gave up'));
      await waitFor(() => running(manager).length === 0);
      expect(running(manager)).toEqual([]);
    } finally {
      await end();
    }
  });

  test(`a failed startup keeps up what a component that stalled in its rollback depends on by its own haltOnStall: ${label}`, async () => {
    const { manager, end } = await registerStalling(options);
    try {
      expect((await manager.startAllComponents(call)).code).toBe(
        'required_component_failed',
      );
      expect(manager.getStalledComponentNames()).toEqual(['app']);
      expect(running(manager)).toEqual(doesRollbackHalt ? ['db'] : []);
    } finally {
      await end();
    }
  });

  if (call === undefined) {
    test(`a shutdown and stopComponent() do not follow startupOptions beside a hung start: ${label}`, async () => {
      const { manager, hang, end } = await register(options);
      try {
        await hang();
        await manager.stopAllComponents();
        expect(running(manager)).toEqual(doesShutdownHalt ? ['db'] : []);
        await manager.startComponent('db');
        expect((await manager.stopComponent('db')).success).toBe(
          !doesShutdownHalt,
        );
      } finally {
        await end();
      }
    });
  }
}

test("a restart's startup takes haltOnStall from its startupOptions", async () => {
  const { manager, end } = await register();
  try {
    const { startupResult } = await manager.restartAllComponents({
      startupOptions: { haltOnStall: false },
    });
    expect(startupResult.code).toBe('required_component_failed');
    expect(running(manager)).toEqual([]);
  } finally {
    await end();
  }
});

for (const shouldHalt of [true, false]) {
  test(`what a rollback leaves up for a start that hangs later follows that startup's haltOnStall (${shouldHalt})`, async () => {
    const { manager, start, end } = await register({
      detachSignalsOnStop: true,
      attachSignalsOnStart: true,
      startupOptions: { haltOnStall: shouldHalt },
    });
    const signals = fakeSignals(manager);
    // Fails the startup with app's own start still within its timeout.
    const other = manager.getComponentInstance('other') as Plain;
    other.start = () => {
      void manager.startComponent('app', { allowDuringBulkStartup: true });
      return Promise.reject(new Error('bad config'));
    };
    try {
      expect((await manager.startAllComponents()).code).toBe(
        'required_component_failed',
      );
      expect(running(manager)).toEqual(['db']);
      await waitFor(
        () => manager.getComponentStatus('app')?.state === 'starting-timed-out',
      );
      await sleep(30);
      expect(running(manager)).toEqual(shouldHalt ? ['db'] : []);
      expect(signals.isAttached()).toBe(shouldHalt);
      start.reject(new Error('gave up'));
      await waitFor(() => !signals.isAttached());
      expect(running(manager)).toEqual([]);
      expect(signals.isAttached()).toBe(false);
    } finally {
      await end();
    }
  });
}

test('signals come off when a start hangs after a startup without haltOnStall rolled back, with nothing left up for it', async () => {
  const { manager, end } = await register({
    detachSignalsOnStop: true,
    attachSignalsOnStart: true,
    startupOptions: { haltOnStall: false },
  });
  const signals = fakeSignals(manager);
  const app = manager.getComponentInstance('app') as Plain;
  app.getDependencies = () => [];
  const other = manager.getComponentInstance('other') as Plain;
  other.start = () => {
    void manager.startComponent('app', { allowDuringBulkStartup: true });
    return Promise.reject(new Error('bad config'));
  };
  try {
    expect((await manager.startAllComponents()).code).toBe(
      'required_component_failed',
    );
    expect(manager.getComponentStatus('app')?.state).toBe('starting');
    expect(running(manager)).toEqual([]);
    expect(signals.isAttached()).toBe(true);
    await waitFor(() => !signals.isAttached());
    expect(signals.isAttached()).toBe(false);
  } finally {
    await end();
  }
});

test('signals come off after a failed startup without haltOnStall, though a shutdown would keep them, and return if the start comes up', async () => {
  const { manager, start, calls, end } = await register({
    detachSignalsOnStop: true,
    attachSignalsOnStart: true,
    startupOptions: { haltOnStall: false },
  });
  const signals = fakeSignals(manager);
  const app = manager.getComponentInstance('app') as Plain;
  let wasAttachedInStop: boolean | undefined;
  app.stop = () => {
    wasAttachedInStop = signals.isAttached();
    calls.push('app stopped');
    return Promise.resolve();
  };
  try {
    await manager.startAllComponents();
    expect(running(manager)).toEqual([]);
    expect(signals.isAttached()).toBe(false);
    start.resolve();
    await waitFor(() => calls.includes('app stopped'));
    await waitFor(() => !signals.isAttached());
    expect(wasAttachedInStop).toBe(true);
    expect(signals.isAttached()).toBe(false);
  } finally {
    await end();
  }
});

test('a non-boolean haltOnStall, or a startupOptions that is not an object, is refused', async () => {
  const isInvalid = 'no' as unknown as boolean;
  expect(() => setup({ haltOnStall: isInvalid })).toThrow(
    'haltOnStall must be a boolean',
  );
  expect(() => setup({ startupOptions: { haltOnStall: isInvalid } })).toThrow(
    'startupOptions.haltOnStall must be a boolean',
  );
  expect(() => setup({ startupOptions: isInvalid as unknown as null })).toThrow(
    'startupOptions must be an options object',
  );
  const { manager, end } = await register();
  try {
    expect(
      (await manager.startAllComponents({ haltOnStall: isInvalid })).code,
    ).toBe('invalid_options');
  } finally {
    await end();
  }
});
