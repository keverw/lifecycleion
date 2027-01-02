import { expect, test } from 'bun:test';
import { testMS } from '../internal/time-test-utils';
import { Logger } from '../logger';
import { sleep } from '../sleep';
import { LifecycleManager } from './lifecycle-manager';
import {
  claimReports,
  deferred,
  fakeSignals,
  Plain,
  setup,
  Stalls,
  waitFor,
} from './test-helpers';
import type { LifecycleManagerOptions, StartupOptions } from './types';

// A start the manager gave up on, still pending, may have come up and be using its
// dependencies, and nothing can end it. So `keepStuckDependencies`, the default, keeps them up as it
// does for a stall, until `start()` settles.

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
      shutdownWarningTimeoutMS: testMS(100),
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

for (const shouldKeep of [true, false]) {
  test(`stopComponent() beside a hung start follows startupOptions.keepStuckDependencies (${shouldKeep})`, async () => {
    const { manager, hang, end } = await register({
      startupOptions: { keepStuckDependencies: shouldKeep },
    });
    try {
      await hang();
      expect((await manager.stopComponent('db')).code).toBe(
        shouldKeep ? 'has_running_dependents' : undefined,
      );
      expect(manager.isComponentRunning('db')).toBe(shouldKeep);
      if (shouldKeep) {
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

  test(`a shutdown's own keepStuckDependencies decides over the configured one beside a hung start (${shouldKeep})`, async () => {
    const { manager, hang, end } = await register({
      shutdownOptions: { keepStuckDependencies: !shouldKeep },
      detachSignalsOnStop: true,
    });
    const signals = fakeSignals(manager);
    try {
      manager.attachSignals();
      await hang();
      expect(
        (await manager.stopAllComponents({ keepStuckDependencies: shouldKeep }))
          .code,
      ).toBe('cleanup_incomplete');
      expect(running(manager)).toEqual(shouldKeep ? ['db'] : []);
      expect(signals.isAttached()).toBe(shouldKeep);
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
  doesRollbackKeep: boolean;
  doesShutdownKeep: boolean;
}[] = [
  { options: {}, doesRollbackKeep: true, doesShutdownKeep: true },
  {
    options: { keepStuckDependencies: false },
    doesRollbackKeep: false,
    doesShutdownKeep: false,
  },
  {
    options: { startupOptions: { keepStuckDependencies: false } },
    doesRollbackKeep: false,
    doesShutdownKeep: true,
  },
  {
    options: { shutdownOptions: { keepStuckDependencies: false } },
    doesRollbackKeep: true,
    doesShutdownKeep: false,
  },
  {
    options: {
      keepStuckDependencies: false,
      startupOptions: { keepStuckDependencies: true },
    },
    doesRollbackKeep: true,
    doesShutdownKeep: false,
  },
  {
    options: {
      keepStuckDependencies: false,
      shutdownOptions: { keepStuckDependencies: true },
    },
    doesRollbackKeep: false,
    doesShutdownKeep: true,
  },
  {
    options: {
      keepStuckDependencies: false,
      startupOptions: { keepStuckDependencies: null },
    },
    doesRollbackKeep: false,
    doesShutdownKeep: false,
  },
  {
    options: { startupOptions: { keepStuckDependencies: true } },
    call: { keepStuckDependencies: false },
    doesRollbackKeep: false,
    doesShutdownKeep: true,
  },
  {
    options: { startupOptions: { keepStuckDependencies: false } },
    call: { keepStuckDependencies: true },
    doesRollbackKeep: true,
    doesShutdownKeep: true,
  },
];

for (const { options, call, doesRollbackKeep, doesShutdownKeep } of settings) {
  const label = JSON.stringify({ ...options, ...(call && { call }) });

  test(`a failed startup keeps up what a hung start depends on by its own keepStuckDependencies: ${label}`, async () => {
    const { manager, start, end } = await register(options);
    try {
      expect((await manager.startAllComponents(call)).code).toBe(
        'required_component_failed',
      );
      expect(running(manager)).toEqual(doesRollbackKeep ? ['db'] : []);
      start.reject(new Error('gave up'));
      await waitFor(() => running(manager).length === 0);
      expect(running(manager)).toEqual([]);
    } finally {
      await end();
    }
  });

  test(`a failed startup keeps up what a component that stalled in its rollback depends on by the shutdown setting: ${label}`, async () => {
    const { manager, end } = await registerStalling(options);
    try {
      expect((await manager.startAllComponents(call)).code).toBe(
        'required_component_failed',
      );
      expect(manager.getStalledComponentNames()).toEqual(['app']);
      expect(running(manager)).toEqual(doesShutdownKeep ? ['db'] : []);
    } finally {
      await end();
    }
  });

  if (call === undefined) {
    test(`a shutdown, and stopComponent() after it, do not follow startupOptions beside a hung start: ${label}`, async () => {
      const { manager, hang, end } = await register(options);
      try {
        await hang();
        await manager.stopAllComponents();
        expect(running(manager)).toEqual(doesShutdownKeep ? ['db'] : []);
        await manager.startComponent('db');
        expect((await manager.stopComponent('db')).success).toBe(
          !doesShutdownKeep,
        );
      } finally {
        await end();
      }
    });
  }
}

test("a restart's startup takes keepStuckDependencies from its startupOptions", async () => {
  const { manager, end } = await register();
  try {
    const { startupResult } = await manager.restartAllComponents({
      startupOptions: { keepStuckDependencies: false },
    });
    expect(startupResult.code).toBe('required_component_failed');
    expect(running(manager)).toEqual([]);
  } finally {
    await end();
  }
});

for (const shouldKeep of [true, false]) {
  test(`what a rollback leaves up for a start that hangs later follows startupOptions.keepStuckDependencies (${shouldKeep})`, async () => {
    const { manager, start, end } = await register({
      detachSignalsOnStop: true,
      attachSignalsOnStart: true,
      startupOptions: { keepStuckDependencies: shouldKeep },
      shutdownOptions: { keepStuckDependencies: !shouldKeep },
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
      expect(running(manager)).toEqual(shouldKeep ? ['db'] : []);
      expect(signals.isAttached()).toBe(shouldKeep);
      start.reject(new Error('gave up'));
      await waitFor(() => !signals.isAttached());
      expect(running(manager)).toEqual([]);
      expect(signals.isAttached()).toBe(false);
    } finally {
      await end();
    }
  });
}

test('what a rollback kept up for a start already hung stays up when only shutdowns stop such dependencies', async () => {
  const { manager, start, end } = await register({
    startupOptions: { keepStuckDependencies: true },
    shutdownOptions: { keepStuckDependencies: false },
  });
  try {
    expect((await manager.startAllComponents()).success).toBe(false);
    expect(manager.getComponentStatus('app')?.state).toBe('starting-timed-out');
    await sleep(30);
    expect(running(manager)).toEqual(['db']);
    start.reject(new Error('gave up'));
    await waitFor(() => running(manager).length === 0);
    expect(running(manager)).toEqual([]);
  } finally {
    await end();
  }
});

for (const shouldKeep of [true, false]) {
  for (const hasOther of [true, false]) {
    test(`signals beside a start hung in a failed startup follow that startup's keepStuckDependencies (${shouldKeep}, something to roll back: ${hasOther})`, async () => {
      const { logger, manager } = setup({
        attachSignalsBeforeStartup: true,
        detachSignalsOnStop: true,
        startupOptions: { keepStuckDependencies: shouldKeep },
        shutdownOptions: { keepStuckDependencies: !shouldKeep },
      });
      const signals = fakeSignals(manager);
      const start = deferred();
      const app = new Plain(logger, 'app');
      app.start = () => start.promise;
      Object.defineProperty(app, 'startupTimeoutMS', { value: 20 });
      if (hasOther) {
        await manager.registerComponent(new Plain(logger, 'other'));
      }
      await manager.registerComponent(app);
      try {
        expect((await manager.startAllComponents()).success).toBe(false);
        expect(running(manager)).toEqual([]);
        await sleep(20);
        expect(signals.isAttached()).toBe(shouldKeep);
        start.reject(new Error('gave up'));
        await waitFor(() => !signals.isAttached());
        expect(signals.isAttached()).toBe(false);
      } finally {
        start.resolve();
        await manager.stopAllComponents();
        await logger.close();
      }
    });
  }
}

test('signals come off when a start hangs after a startup without keepStuckDependencies rolled back, with nothing left up for it', async () => {
  const { manager, end } = await register({
    detachSignalsOnStop: true,
    attachSignalsOnStart: true,
    keepStuckDependencies: false,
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

test('signals come off after a failed startup without keepStuckDependencies, and return if the start comes up', async () => {
  const { manager, start, calls, end } = await register({
    detachSignalsOnStop: true,
    attachSignalsOnStart: true,
    keepStuckDependencies: false,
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

for (const [isConfigured, isCalled] of [
  [false, true],
  [true, false],
] as const) {
  test(`a late start left up for a start that hangs follows the last shutdown's own keepStuckDependencies after it ends (${isCalled})`, async () => {
    const { logger, manager } = setup({ keepStuckDependencies: isConfigured });
    const opening = deferred();
    const using = deferred();
    const db = new Plain(logger, 'db');
    db.start = () => opening.promise;
    Object.defineProperty(db, 'startupTimeoutMS', { value: 20 });
    const app = new Plain(logger, 'app', ['db']);
    app.start = () => using.promise;
    Object.defineProperty(app, 'startupTimeoutMS', { value: 150 });
    await manager.registerComponent(db);
    await manager.registerComponent(app);
    try {
      await manager.startComponent('db');
      const starting = manager.startComponent('app', {
        allowNonRunningDependencies: true,
      });
      opening.resolve();
      await waitFor(() => manager.isComponentRunning('db'));
      const result = await manager.stopAllComponents({
        keepStuckDependencies: isCalled,
      });
      expect(result.code).toBe('cleanup_incomplete');
      expect((await starting).code).toBe('component_startup_timeout');
      await sleep(40);
      expect(running(manager)).toEqual(isCalled ? ['db'] : []);
      using.reject(new Error('gave up'));
      await waitFor(() => running(manager).length === 0);
      expect(running(manager)).toEqual([]);
    } finally {
      using.promise.catch(() => {});
      using.resolve();
      await manager.stopAllComponents();
      await logger.close();
    }
  });
}

test("a shutdown's own keepStuckDependencies holds up a hung dependency that comes up after it, with nothing left running as it ended", async () => {
  const { logger, manager } = setup({ keepStuckDependencies: false });
  const opening = deferred();
  const using = deferred();
  const db = new Plain(logger, 'db');
  db.start = () => opening.promise;
  const app = new Plain(logger, 'app', ['db']);
  app.start = () => using.promise;
  for (const component of [db, app]) {
    Object.defineProperty(component, 'startupTimeoutMS', { value: 20 });
    await manager.registerComponent(component);
  }
  try {
    await manager.startComponent('db');
    await manager.startComponent('app', { allowNonRunningDependencies: true });
    await manager.stopAllComponents({ keepStuckDependencies: true });
    opening.resolve();
    await sleep(40);
    expect(running(manager)).toEqual(['db']);
    using.resolve();
    await waitFor(() => running(manager).length === 0);
    expect(running(manager)).toEqual([]);
  } finally {
    opening.resolve();
    using.resolve();
    await manager.stopAllComponents();
    await logger.close();
  }
});

for (const stuck of ['hangs', 'stalls'] as const) {
  test(`a shutdown's own keepStuckDependencies outlasts it for a late start left up for a component that ${stuck}`, async () => {
    const { logger, manager } = setup({
      keepStuckDependencies: false,
    });
    const opening = deferred();
    const using = deferred();
    const failing = deferred();
    const db = new Plain(logger, 'db');
    db.start = () => opening.promise;
    db.isOptional = () => true;
    Object.defineProperty(db, 'startupTimeoutMS', { value: 20 });
    const broken = new Plain(logger, 'broken');
    let hasEntered = false;
    broken.start = () => {
      hasEntered = true;
      return failing.promise;
    };
    const app = new Plain(logger, 'app', ['db']);
    app.start = () => using.promise;
    let isBroken = stuck === 'stalls';
    const stop = () =>
      isBroken ? Promise.reject(new Error('stop failed')) : Promise.resolve();
    app.stop = stop;
    Object.assign(app, { onShutdownForce: stop });
    Object.defineProperty(app, 'startupTimeoutMS', { value: 200 });
    for (const component of [db, broken, app]) {
      await manager.registerComponent(component);
    }
    try {
      const bulk = manager.startAllComponents({ keepStuckDependencies: false });
      await waitFor(() => hasEntered);
      const starting = manager.startComponent('app', {
        allowDuringBulkStartup: true,
        allowNonRunningDependencies: true,
      });
      opening.resolve();
      await waitFor(() => manager.isComponentRunning('db'));
      failing.reject(new Error('bad config'));
      expect((await bulk).code).toBe('required_component_failed');
      expect(running(manager)).toEqual(['db']);

      const stopping = manager.stopAllComponents({
        keepStuckDependencies: true,
      });
      if (stuck === 'stalls') {
        using.resolve();
      }
      await stopping;
      await starting;
      await sleep(40);
      expect(running(manager)).toEqual(['db']);
      if (stuck === 'stalls') {
        expect(manager.getStalledComponentNames()).toEqual(['app']);
      }
    } finally {
      isBroken = false;
      using.resolve();
      await manager.stopAllComponents({ keepStuckDependencies: false });
      await logger.close();
    }
  });
}

test('signals come off for a start that hangs after a shutdown whose own keepStuckDependencies was false ran out of budget', async () => {
  const { manager, end } = await register({
    detachSignalsOnStop: true,
    attachSignalsOnStart: true,
  });
  const signals = fakeSignals(manager);
  const app = manager.getComponentInstance('app') as Plain;
  app.getDependencies = () => [];
  Object.defineProperty(app, 'startupTimeoutMS', { value: testMS(120) });
  try {
    await manager.startComponent('other');
    const starting = manager.startComponent('app');
    const result = await manager.stopAllComponents({
      keepStuckDependencies: false,
      timeoutMS: testMS(30),
    });
    expect(result.code).toBe('shutdown_timeout');
    expect(signals.isAttached()).toBe(true);
    await starting;
    await waitFor(() => !signals.isAttached());
    expect(signals.isAttached()).toBe(false);
  } finally {
    await end();
  }
});

test("signals come off again once a late start is cleaned up beside another a shutdown's own keepStuckDependencies let go of", async () => {
  const { manager, start, hang, end } = await register({
    detachSignalsOnStop: true,
    attachSignalsOnStart: true,
  });
  const signals = fakeSignals(manager);
  const other = manager.getComponentInstance('other') as Plain;
  const hung = deferred();
  other.start = () => hung.promise;
  Object.defineProperty(other, 'startupTimeoutMS', { value: 20 });
  const app = manager.getComponentInstance('app') as Plain;
  let wasAttachedInStop: boolean | undefined;
  app.stop = () => {
    wasAttachedInStop = signals.isAttached();
    return Promise.resolve();
  };
  try {
    await hang();
    await manager.stopAllComponents({ keepStuckDependencies: false });
    expect(signals.isAttached()).toBe(false);
    start.resolve();
    await waitFor(() => wasAttachedInStop !== undefined);
    await waitFor(() => !signals.isAttached());
    expect(wasAttachedInStop).toBe(true);
    expect(signals.isAttached()).toBe(false);
  } finally {
    hung.resolve();
    await end();
  }
});

for (const doesRestart of [false, true]) {
  test(`a late start whose cleanup stalls ${doesRestart ? 'attaches signals if it began after' : 'leaves signals off after'} the caller detached them`, async () => {
    const { manager, start, hang, end } = await register({
      keepStuckDependencies: false,
      detachSignalsOnStop: true,
      attachSignalsOnStart: true,
    });
    const app = manager.getComponentInstance('app') as Plain;
    let isBroken = true;
    const stop = () =>
      isBroken ? Promise.reject(new Error('stop failed')) : Promise.resolve();
    app.stop = stop;
    Object.assign(app, { onShutdownForce: stop });
    try {
      if (doesRestart) {
        manager.detachSignals();
        await manager.startComponent('app', {
          allowNonRunningDependencies: true,
        });
      } else {
        await hang();
        await manager.stopAllComponents();
        manager.detachSignals();
      }
      start.resolve();
      await waitFor(() => manager.getStalledComponentNames().length > 0);
      await sleep(10);
      expect(manager.getStalledComponentNames()).toEqual(['app']);
      expect(manager.getSignalStatus().isAttached).toBe(doesRestart);
    } finally {
      isBroken = false;
      await end();
      manager.detachSignals();
    }
  });
}

for (const stuck of ['stalls', 'has its stop refused'] as const) {
  for (const shouldKeep of [true, false]) {
    // A component still running, not stalled, holds what it uses either way.
    const doesKeep = shouldKeep || stuck !== 'stalls';
    test(`a shutdown stops what is unrelated to a component that ${stuck}, and ${doesKeep ? 'keeps up' : 'stops'} what it depends on (keepStuckDependencies: ${shouldKeep})`, async () => {
      const { logger, manager } = setup({
        shutdownOptions: { keepStuckDependencies: shouldKeep },
      });
      const app = new Plain(logger, 'app', ['db']);
      const fail = () => Promise.reject(new Error('stop failed'));
      Object.assign(app, { stop: fail, onShutdownForce: fail });
      for (const component of [
        new Plain(logger, 'cache'),
        new Plain(logger, 'config'),
        new Plain(logger, 'db', ['config']),
        app,
        new Plain(logger, 'metrics'),
      ]) {
        await manager.registerComponent(component);
      }
      await manager.startAllComponents();
      if (stuck !== 'stalls') {
        Object.defineProperty(app, 'shutdownGracefulTimeoutMS', {
          configurable: true,
          value: Number.NaN,
        });
      }
      try {
        const result = await manager.stopAllComponents();
        expect(result.success).toBe(false);
        expect(result.stoppedComponents).toEqual(
          doesKeep
            ? ['metrics', 'cache']
            : ['metrics', 'db', 'config', 'cache'],
        );
        const keptUp = doesKeep ? ['config', 'db'] : [];
        expect(running(manager).sort()).toEqual(
          stuck === 'stalls' ? keptUp : ['app', ...keptUp],
        );
      } finally {
        Object.assign(app, {
          stop: () => Promise.resolve(),
          onShutdownForce: () => Promise.resolve(),
        });
        Object.defineProperty(app, 'shutdownGracefulTimeoutMS', {
          value: 1000,
        });
        await manager.stopAllComponents();
        await logger.close();
      }
    });
  }
}

for (const stuck of ['hangs', 'stalls'] as const) {
  test(`a rollback without keepStuckDependencies does not decide for a component started after it that ${stuck}`, async () => {
    const { logger, manager } = setup();
    const opening = deferred();
    const first = deferred();
    const failing = deferred();
    const using = deferred();
    const db = new Plain(logger, 'db');
    db.start = () => opening.promise;
    db.isOptional = () => true;
    Object.defineProperty(db, 'startupTimeoutMS', { value: 20 });
    const broken = new Plain(logger, 'broken');
    let hasEntered = false;
    broken.start = () => {
      hasEntered = true;
      return failing.promise;
    };
    const holder = new Plain(logger, 'holder', ['db']);
    holder.start = () => first.promise;
    const next = new Plain(logger, 'next', ['db']);
    Object.defineProperty(next, 'startupTimeoutMS', { value: 20 });
    const fail = () => Promise.reject(new Error('stop failed'));
    if (stuck === 'hangs') {
      next.start = () => using.promise;
    } else {
      Object.assign(next, { stop: fail, onShutdownForce: fail });
    }
    for (const component of [db, broken, holder, next]) {
      await manager.registerComponent(component);
    }
    try {
      const bulk = manager.startAllComponents({ keepStuckDependencies: false });
      await waitFor(() => hasEntered);
      const starting = manager.startComponent('holder', {
        allowDuringBulkStartup: true,
        allowNonRunningDependencies: true,
      });
      opening.resolve();
      await waitFor(() => manager.isComponentRunning('db'));
      failing.reject(new Error('bad config'));
      await bulk;
      expect(running(manager)).toEqual(['db']);

      await manager.startComponent('next');
      if (stuck === 'stalls') {
        await manager.stopComponent('next');
      }
      first.reject(new Error('gave up'));
      await starting;
      await sleep(40);
      expect(running(manager)).toEqual(['db']);
    } finally {
      Object.assign(next, {
        stop: () => Promise.resolve(),
        onShutdownForce: () => Promise.resolve(),
      });
      // Whatever a failed check left held, so the cleanup does not wait on it.
      opening.resolve();
      failing.resolve();
      first.resolve();
      using.resolve();
      await manager.stopAllComponents({ keepStuckDependencies: false });
      await logger.close();
    }
  });
}

for (const shouldKeep of [true, false]) {
  test(`what a rollback leaves up for a component that stalls later follows shutdownOptions.keepStuckDependencies (${shouldKeep})`, async () => {
    const { manager, start, end } = await register({
      startupOptions: { keepStuckDependencies: !shouldKeep },
      shutdownOptions: { keepStuckDependencies: shouldKeep },
    });
    const app = manager.getComponentInstance('app') as Plain;
    Object.defineProperty(app, 'startupTimeoutMS', { value: 0 });
    const fail = () => Promise.reject(new Error('stop failed'));
    Object.assign(app, { stop: fail, onShutdownForce: fail });
    const other = manager.getComponentInstance('other') as Plain;
    other.start = () => {
      void manager.startComponent('app', { allowDuringBulkStartup: true });
      return Promise.reject(new Error('bad config'));
    };
    try {
      await manager.startAllComponents();
      expect(running(manager)).toEqual(['db']);
      start.resolve();
      await waitFor(() => manager.isComponentRunning('app'));
      await manager.stopComponent('app');
      expect(manager.getStalledComponentNames()).toEqual(['app']);
      await sleep(30);
      expect(running(manager)).toEqual(shouldKeep ? ['db'] : []);
    } finally {
      Object.assign(app, {
        stop: () => Promise.resolve(),
        onShutdownForce: () => Promise.resolve(),
      });
      await end();
    }
  });
}

test("a shutdown's own keepStuckDependencies still counts once a start it left hung comes up and stalls", async () => {
  const { logger, manager } = setup({ keepStuckDependencies: false });
  const opening = deferred();
  const using = deferred();
  const db = new Plain(logger, 'db');
  db.start = () => opening.promise;
  Object.defineProperty(db, 'startupTimeoutMS', { value: 20 });
  const app = new Plain(logger, 'app', ['db']);
  app.start = () => using.promise;
  Object.defineProperty(app, 'startupTimeoutMS', { value: testMS(100) });
  const fail = () => Promise.reject(new Error('stop failed'));
  Object.assign(app, { stop: fail, onShutdownForce: fail });
  for (const component of [db, app, new Plain(logger, 'other')]) {
    await manager.registerComponent(component);
  }
  try {
    await manager.startComponent('db');
    const starting = manager.startComponent('app', {
      allowNonRunningDependencies: true,
    });
    opening.resolve();
    await waitFor(() => manager.isComponentRunning('db'));
    await manager.stopAllComponents({ keepStuckDependencies: true });
    await starting;
    // Cancels the follow-up shutdown, which would carry the call's options.
    await manager.startComponent('other');
    using.resolve();
    await waitFor(() => manager.getStalledComponentNames().length > 0);
    await sleep(30);
    expect(manager.getStalledComponentNames()).toEqual(['app']);
    expect(running(manager).sort()).toEqual(['db', 'other']);
  } finally {
    using.resolve();
    Object.assign(app, {
      stop: () => Promise.resolve(),
      onShutdownForce: () => Promise.resolve(),
    });
    await manager.stopAllComponents();
    await logger.close();
  }
});

for (const ending of ['runs out of budget', 'crashes'] as const) {
  test(`a shutdown's own keepStuckDependencies outlasts it for a component that stalls after the shutdown ${ending}`, async () => {
    const { logger, manager } = setup({ keepStuckDependencies: false });
    const opening = deferred();
    const using = deferred();
    const stopping = deferred();
    const db = new Plain(logger, 'db');
    db.start = () => opening.promise;
    Object.defineProperty(db, 'startupTimeoutMS', { value: 20 });
    const app = new Plain(logger, 'app', ['db']);
    app.start = () => using.promise;
    app.stop = () => stopping.promise;
    const fail = () => Promise.reject(new Error('force failed'));
    Object.assign(app, { onShutdownForce: fail });
    for (const component of [db, app, new Plain(logger, 'other')]) {
      await manager.registerComponent(component);
    }
    const isComponentRunning = manager.isComponentRunning.bind(manager);
    const { release } = claimReports();
    try {
      await manager.startComponent('db');
      const starting = manager.startComponent('app', {
        allowNonRunningDependencies: true,
      });
      opening.resolve();
      await waitFor(() => manager.isComponentRunning('db'));
      using.resolve();
      await starting;
      expect(running(manager)).toEqual(['db', 'app']);
      // The shutdown that crashes reaches nothing, so this stop is under way before it.
      const stopped =
        ending === 'crashes' ? manager.stopComponent('app') : undefined;
      if (ending === 'crashes') {
        manager.isComponentRunning = () => {
          throw new Error('override exploded');
        };
      }
      const result = await manager.stopAllComponents({
        keepStuckDependencies: true,
        timeoutMS: testMS(30),
      });
      manager.isComponentRunning = isComponentRunning;
      expect(result.code).toBe(
        ending === 'crashes' ? 'operation_crashed' : 'shutdown_timeout',
      );
      // Cancels the follow-up shutdown, which would carry the call's options.
      await manager.startComponent('other');
      stopping.reject(new Error('stop failed'));
      await stopped;
      await waitFor(() => manager.getStalledComponentNames().length > 0);
      await sleep(30);
      expect(manager.getStalledComponentNames()).toEqual(['app']);
      expect(manager.isComponentRunning('db')).toBe(true);
    } finally {
      manager.isComponentRunning = isComponentRunning;
      release();
      stopping.promise.catch(() => {});
      Object.assign(app, {
        stop: () => Promise.resolve(),
        onShutdownForce: () => Promise.resolve(),
      });
      await manager.stopAllComponents();
      await logger.close();
    }
  });
}

test('a non-boolean keepStuckDependencies, or a startupOptions that is not an object, is refused', async () => {
  const isInvalid = 'no' as unknown as boolean;
  expect(() => setup({ keepStuckDependencies: isInvalid })).toThrow(
    'keepStuckDependencies must be a boolean',
  );
  expect(() =>
    setup({ startupOptions: { keepStuckDependencies: isInvalid } }),
  ).toThrow('startupOptions.keepStuckDependencies must be a boolean');
  expect(() => setup({ startupOptions: isInvalid as unknown as null })).toThrow(
    'startupOptions must be an options object',
  );
  const { manager, end } = await register();
  try {
    expect(
      (await manager.startAllComponents({ keepStuckDependencies: isInvalid }))
        .code,
    ).toBe('invalid_options');
  } finally {
    await end();
  }
});

test('a component unregistered after its hung start rejects is not kept by an earlier automatic detach', async () => {
  const { logger, manager } = setup({
    keepStuckDependencies: false,
    detachSignalsOnStop: true,
    attachSignalsOnStart: true,
  });
  const hangAndUnregister = async (): Promise<WeakRef<Plain>> => {
    const start = deferred();
    const app = new Plain(logger, 'app');
    app.start = () => start.promise;
    Object.defineProperty(app, 'startupTimeoutMS', { value: 20 });
    await manager.registerComponent(app);
    await manager.startComponent('db');
    await manager.startComponent('app');
    await manager.stopAllComponents();
    expect(manager.getSignalStatus().isAttached).toBe(false);
    start.reject(new Error('gave up'));
    await sleep(10);
    expect((await manager.unregisterComponent('app')).success).toBe(true);
    return new WeakRef(app);
  };
  try {
    await manager.registerComponent(new Plain(logger, 'db'));
    const ref = await hangAndUnregister();
    for (let i = 0; i < 50 && ref.deref() !== undefined; i++) {
      await sleep(5);
      Bun.gc(true);
    }
    expect(ref.deref()).toBeUndefined();
  } finally {
    manager.detachSignals();
    await logger.close();
  }
});

// `db` times out starting and comes up when `opening` resolves; `app` hangs in `start()`.
function registerLateDatabase(options: Partial<LifecycleManagerOptions>) {
  const { logger, manager } = setup(options);
  const opening = deferred();
  const using = deferred();
  using.promise.catch(() => {});
  const db = new Plain(logger, 'db');
  db.isOptional = () => true;
  db.start = () => opening.promise;
  const app = new Plain(logger, 'app', ['db']);
  app.start = () => using.promise;
  for (const component of [db, app]) {
    Object.defineProperty(component, 'startupTimeoutMS', { value: 20 });
  }
  return {
    logger,
    manager,
    db,
    app,
    opening,
    using,
    end: async (): Promise<void> => {
      Object.assign(app, {
        stop: () => Promise.resolve(),
        onShutdownForce: () => Promise.resolve(),
      });
      opening.resolve();
      using.resolve();
      await sleep(20);
      await manager.stopAllComponents({ keepStuckDependencies: false });
      await logger.close();
    },
  };
}

for (const shouldKeep of [true, false]) {
  test(`a dependency that comes up while the rollback runs follows the startup's own setting for a hung start (${shouldKeep})`, async () => {
    const { logger, manager, db, app, opening, end } = registerLateDatabase({
      keepStuckDependencies: !shouldKeep,
    });
    const isStopping = deferred();
    const release = deferred();
    const gate = new Plain(logger, 'gate');
    gate.stop = () => {
      isStopping.resolve();
      return release.promise;
    };
    for (const component of [db, gate, app]) {
      await manager.registerComponent(component);
    }
    try {
      const starting = manager.startAllComponents({
        keepStuckDependencies: shouldKeep,
      });
      await isStopping.promise;
      opening.resolve();
      await sleep(40);
      expect(manager.isComponentRunning('db')).toBe(shouldKeep);
      release.resolve();
      expect((await starting).code).toBe('required_component_failed');
      await sleep(20);
      expect(manager.isComponentRunning('db')).toBe(shouldKeep);
    } finally {
      release.resolve();
      await end();
    }
  });

  test(`a later failed startup does not change the setting of a start still hung (${shouldKeep})`, async () => {
    const { logger, manager } = setup({
      startupOptions: { keepStuckDependencies: shouldKeep },
      // So that only the hung start can hold db, not the stall it was forced over.
      shutdownOptions: { keepStuckDependencies: false },
    });
    const using = deferred();
    using.promise.catch(() => {});
    const app = new Stalls(logger, 'app', ['db']);
    let starts = 0;
    app.start = () => (++starts > 1 ? using.promise : Promise.resolve());
    Object.defineProperty(app, 'startupTimeoutMS', { value: 20 });
    const bad = new Plain(logger, 'bad', ['db']);
    bad.start = () => Promise.reject(new Error('bad config'));
    for (const component of [new Plain(logger, 'db'), app, bad]) {
      await manager.registerComponent(component);
    }
    try {
      await manager.startComponent('app', {
        allowNonRunningDependencies: true,
      });
      await manager.stopComponent('app');
      expect(manager.getStalledComponentNames()).toEqual(['app']);
      const hung = await manager.startComponent('app', {
        allowNonRunningDependencies: true,
        forceStalled: true,
      });
      expect(hung.code).toBe('component_startup_timeout');
      const startup = await manager.startAllComponents({
        ignoreStalledComponents: true,
        keepStuckDependencies: !shouldKeep,
      });
      expect(startup.code).toBe('required_component_failed');
      await sleep(20);
      expect(running(manager)).toEqual(shouldKeep ? ['db'] : []);
      using.reject(new Error('gave up'));
      await waitFor(() => running(manager).length === 0);
      expect(running(manager)).toEqual([]);
    } finally {
      using.resolve();
      await manager.stopAllComponents();
      await logger.close();
    }
  });

  for (const began of [
    'from a component',
    'from its first log line',
  ] as const) {
    test(`a start begun ${began} during startAllComponents() keeps that call's setting when it hangs (${shouldKeep})`, async () => {
      let onLog = (): void => {};
      const logger = new Logger({
        sinks: [
          {
            write: (entry) => {
              if (entry.message === 'Starting all components') {
                onLog();
              }
            },
          },
        ],
        callProcessExit: false,
      });
      const manager = new LifecycleManager({
        logger,
        startupOptions: { keepStuckDependencies: !shouldKeep },
      });
      const using = deferred();
      const app = new Plain(logger, 'app', ['db']);
      app.start = () => using.promise;
      Object.defineProperty(app, 'startupTimeoutMS', { value: 30 });
      const begin = (): void => {
        void manager.startComponent('app', {
          allowDuringBulkStartup: true,
          allowNonRunningDependencies: true,
        });
      };
      const other = new Plain(logger, 'other');
      other.start = () => {
        if (began === 'from a component') {
          begin();
        }
        return Promise.reject(new Error('bad config'));
      };
      for (const component of [new Plain(logger, 'db'), other, app]) {
        await manager.registerComponent(component);
      }
      if (began === 'from its first log line') {
        onLog = begin;
      }
      try {
        const startup = await manager.startAllComponents({
          keepStuckDependencies: shouldKeep,
        });
        expect(startup.code).toBe('required_component_failed');
        expect(manager.getComponentStatus('app')?.state).toBe('starting');
        expect(running(manager)).toEqual(['db']);
        await waitFor(
          () =>
            manager.getComponentStatus('app')?.state === 'starting-timed-out',
        );
        await sleep(30);
        expect(running(manager)).toEqual(shouldKeep ? ['db'] : []);
      } finally {
        using.resolve();
        await sleep(20);
        await manager.stopAllComponents({ keepStuckDependencies: false });
        await logger.close();
      }
    });
  }

  for (const isTakenOver of [false, true]) {
    test(`a stop that fails long after a shutdown, of a component back in use, follows the configured setting (${shouldKeep}, ${isTakenOver ? 'late start taken over' : 'never reached'})`, async () => {
      const { logger, manager } = setup({
        shutdownOptions: { keepStuckDependencies: shouldKeep },
      });
      const release = deferred();
      const opening = deferred();
      const appStart = deferred();
      const db = new Plain(logger, 'db');
      let dbStarts = 0;
      db.start = () => (++dbStarts > 1 ? opening.promise : Promise.resolve());
      Object.defineProperty(db, 'startupTimeoutMS', { value: 20 });
      const app = new Stalls(logger, 'app', ['db']);
      // Something of the caller's that keeps a late app up, as its automatic stop is refused.
      const user = new Plain(logger, 'user', ['app']);
      const other = new Plain(logger, 'other');
      other.stop = () => release.promise;
      for (const component of [db, app, user, other]) {
        await manager.registerComponent(component);
      }
      try {
        await manager.startComponent('db');
        await manager.startComponent('other');
        if (isTakenOver) {
          app.start = () => appStart.promise;
          Object.defineProperty(app, 'startupTimeoutMS', { value: 20 });
          await manager.startComponent('app');
        } else {
          await manager.startComponent('app');
        }
        const shutdown = await manager.stopAllComponents({
          timeoutMS: 20,
          keepStuckDependencies: !shouldKeep,
        });
        expect(shutdown.success).toBe(false);
        if (isTakenOver) {
          await manager.startComponent('user', {
            allowNonRunningDependencies: true,
          });
          appStart.resolve();
          await waitFor(() => manager.isComponentRunning('app'));
        }
        expect(manager.isComponentRunning('app')).toBe(true);
        // Either cancels the follow-up shutdown. Only asking for `app` takes it over.
        expect(
          (await manager.startComponent(isTakenOver ? 'app' : 'db')).code,
        ).toBe('component_already_running');
        release.resolve();
        await sleep(20);
        expect(manager.isComponentRunning('app')).toBe(true);
        if (isTakenOver) {
          await manager.stopComponent('user');
        }
        await manager.stopComponent('app');
        expect(manager.getStalledComponentNames()).toEqual(['app']);
        await manager.stopComponent('db', {
          allowStopWithRunningDependents: true,
        });
        expect((await manager.startComponent('db')).success).toBe(false);
        opening.resolve();
        await sleep(40);
        expect(dbStarts).toBe(2);
        expect(manager.isComponentRunning('db')).toBe(shouldKeep);
      } finally {
        release.resolve();
        await manager.stopAllComponents({ keepStuckDependencies: false });
        await logger.close();
      }
    });
  }

  for (const isHeldUp of [false, true]) {
    test(`a late start the manager gave up stopping after a shutdown follows the configured setting when a later stop of it fails (${shouldKeep}, ${isHeldUp ? 'once its dependent stopped' : 'at once'})`, async () => {
      const { logger, manager } = setup({
        shutdownOptions: { keepStuckDependencies: shouldKeep },
      });
      const release = deferred();
      const opening = deferred();
      const appStart = deferred();
      const db = new Plain(logger, 'db');
      db.start = () => opening.promise;
      Object.defineProperty(db, 'startupTimeoutMS', { value: 20 });
      const app = new Stalls(logger, 'app', ['db']);
      app.start = () => appStart.promise;
      Object.defineProperty(app, 'startupTimeoutMS', { value: 20 });
      // Refuses every stop that is given no timeout of its own, as the manager's are not.
      Object.defineProperty(app, 'shutdownGracefulTimeoutMS', { value: NaN });
      const user = new Plain(logger, 'user', ['app']);
      const other = new Plain(logger, 'other');
      other.stop = () => release.promise;
      for (const component of [db, app, user, other]) {
        await manager.registerComponent(component);
      }
      try {
        await manager.startComponent('other');
        await manager.startComponent('app', {
          allowNonRunningDependencies: true,
        });
        await manager.stopAllComponents({
          timeoutMS: 20,
          keepStuckDependencies: !shouldKeep,
        });
        // Starting anything cancels the follow-up shutdown.
        await manager.startComponent('user', {
          allowNonRunningDependencies: true,
        });
        if (!isHeldUp) {
          await manager.stopComponent('user');
        }
        appStart.resolve();
        await waitFor(() => manager.isComponentRunning('app'));
        release.resolve();
        await sleep(20);
        if (isHeldUp) {
          await manager.stopComponent('user');
          await sleep(20);
        }
        expect(manager.isComponentRunning('app')).toBe(true);
        await manager.stopComponent('app', { timeout: 100 });
        expect(manager.getStalledComponentNames()).toEqual(['app']);
        expect((await manager.startComponent('db')).code).toBe(
          'component_startup_timeout',
        );
        opening.resolve();
        await sleep(40);
        expect(manager.isComponentRunning('db')).toBe(shouldKeep);
      } finally {
        release.resolve();
        await manager.stopAllComponents({ keepStuckDependencies: false });
        await logger.close();
      }
    });
  }

  test(`a hung start that comes up late and cannot be stopped follows the shutdown setting from then on (${shouldKeep})`, async () => {
    const { manager, db, app, opening, using, end } = registerLateDatabase({
      startupOptions: { keepStuckDependencies: !shouldKeep },
      shutdownOptions: { keepStuckDependencies: shouldKeep },
    });
    const fail = () => Promise.reject(new Error('stop failed'));
    Object.assign(app, { stop: fail, onShutdownForce: fail });
    for (const component of [db, app]) {
      await manager.registerComponent(component);
    }
    try {
      expect((await manager.startAllComponents()).success).toBe(false);
      using.resolve();
      await waitFor(() => manager.getStalledComponentNames().length > 0);
      expect(manager.getStalledComponentNames()).toEqual(['app']);
      opening.resolve();
      await sleep(40);
      expect(running(manager)).toEqual(shouldKeep ? ['db'] : []);
    } finally {
      await end();
    }
  });
}

for (const shouldKeep of [true, false]) {
  for (const timing of ['during', 'after'] as const) {
    test(`a late start that came up ${timing} a shutdown and was left up for its dependent keeps that shutdown's setting when its stop fails (${shouldKeep})`, async () => {
      const { logger, manager } = setup({ keepStuckDependencies: !shouldKeep });
      const dbStart = deferred();
      const appStart = deferred();
      const userStop = deferred();
      const db = new Plain(logger, 'db');
      db.start = () => dbStart.promise;
      const app = new Stalls(logger, 'app', ['db']);
      app.start = () => appStart.promise;
      for (const component of [db, app]) {
        Object.defineProperty(component, 'startupTimeoutMS', { value: 20 });
      }
      const user = new Plain(logger, 'user', ['app']);
      user.stop = () => userStop.promise;
      // Its own limit is off, so it cannot end the stop before the shutdown does.
      Object.defineProperty(user, 'shutdownGracefulTimeoutMS', { value: 0 });
      for (const component of [db, app, user, new Plain(logger, 'other')]) {
        await manager.registerComponent(component);
      }
      const comeUp = async (): Promise<void> => {
        appStart.resolve();
        dbStart.resolve();
        await waitFor(
          () =>
            manager.isComponentRunning('app') &&
            manager.isComponentRunning('db'),
        );
        expect(manager.isComponentRunning('app')).toBe(true);
        expect(manager.isComponentRunning('db')).toBe(true);
      };
      try {
        await manager.startComponent('db');
        for (const name of ['app', 'user']) {
          await manager.startComponent(name, {
            allowNonRunningDependencies: true,
          });
        }
        const stopping = manager.stopAllComponents({
          keepStuckDependencies: shouldKeep,
          timeoutMS: testMS(70),
        });
        if (timing === 'during') {
          await comeUp();
        }
        expect((await stopping).code).toBe('shutdown_timeout');
        // Cancels the follow-up shutdown, which would carry the call's options.
        await manager.startComponent('other');
        if (timing === 'after') {
          await comeUp();
        }
        userStop.resolve();
        await waitFor(() => manager.getStalledComponentNames().length > 0);
        await sleep(40);
        expect(manager.getStalledComponentNames()).toEqual(['app']);
        expect(manager.isComponentRunning('db')).toBe(shouldKeep);
      } finally {
        userStop.resolve();
        await manager.stopAllComponents({ keepStuckDependencies: false });
        await logger.close();
      }
    });
  }
}
