import { expect, test } from 'bun:test';
import { sleep } from '../sleep';
import type { LifecycleManager } from './lifecycle-manager';
import { deferred, fakeSignals, Plain, setup } from './test-helpers';
import type { LifecycleManagerOptions } from './types';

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
  test(`the rollback of a startup that a hung start failed follows shutdownOptions.haltOnStall (${shouldHalt})`, async () => {
    const { manager, start, end } = await register({
      shutdownOptions: { haltOnStall: shouldHalt },
    });
    try {
      expect((await manager.startAllComponents()).code).toBe(
        'required_component_failed',
      );
      expect(running(manager)).toEqual(shouldHalt ? ['db'] : []);
      start.reject(new Error('gave up'));
      await waitFor(() => running(manager).length === 0);
      expect(running(manager)).toEqual([]);
    } finally {
      await end();
    }
  });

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
