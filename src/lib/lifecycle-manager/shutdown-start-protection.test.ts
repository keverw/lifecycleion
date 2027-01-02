import { expect, test } from 'bun:test';
import { testMS } from '../internal/time-test-utils';
import { deferred, Plain, setup } from './test-helpers';

for (const isDatabaseFirst of [false, true]) {
  test(`unrelated shutdown work precedes startup joins (database first: ${isDatabaseFirst})`, async () => {
    const { logger, manager } = setup();
    const cache = new Plain(logger, 'cache');
    const database = new Plain(logger, 'database');
    const api = new Plain(logger, 'api', ['database']);
    const gate = deferred();
    const stopped: string[] = [];
    api.start = () => gate.promise;
    Object.defineProperty(api, 'startupTimeoutMS', { value: 0 });
    cache.stop = () => {
      stopped.push('cache');
      return Promise.resolve();
    };
    database.stop = () => {
      stopped.push('database');
      return Promise.resolve();
    };
    for (const component of isDatabaseFirst
      ? [database, cache, api]
      : [cache, database, api]) {
      await manager.registerComponent(component);
    }
    await manager.startComponent('cache');
    await manager.startComponent('database');
    const starting = manager.startComponent('api');
    try {
      const result = await manager.stopAllComponents({ timeoutMS: testMS(30) });
      expect(result.code).toBe('shutdown_timeout');
      expect(result.stoppedComponents).toContain('cache');
      expect(stopped).toEqual(['cache']);
      expect(manager.getComponentStatus('database')?.state).toBe('running');
    } finally {
      gate.resolve();
      await starting;
      await manager.stopAllComponents();
      await logger.close();
    }
  });
}

test('an abort listener that settles a timed-out startup leaves no incomplete cleanup', async () => {
  const { logger, manager } = setup();
  const database = new Plain(logger, 'database');
  const api = new Plain(logger, 'api', ['database']);
  const gate = deferred();
  api.start = (signal: AbortSignal) => {
    signal.addEventListener('abort', () => {
      gate.reject(new Error('aborted'));
    });
    return gate.promise;
  };
  Object.defineProperty(api, 'startupTimeoutMS', { value: 10 });
  Object.defineProperty(api, 'ownsLateStartCleanup', { value: true });
  await manager.registerComponent(database);
  await manager.registerComponent(api);
  await manager.startComponent('database');
  const starting = manager.startComponent('api');
  try {
    const result = await manager.stopAllComponents({ timeoutMS: 1000 });
    expect((await starting).code).toBe('component_startup_timeout');
    expect(result.success).toBe(true);
    expect(result.stoppedComponents).toContain('database');
    expect(result.code).toBeUndefined();
    expect(manager.getRunningComponentNames()).toEqual([]);
  } finally {
    gate.resolve();
    await starting;
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('the dependencies of a timed-out start are warned once and stopped without keepStuckDependencies', async () => {
  const { logger, manager } = setup({
    shutdownWarningTimeoutMS: testMS(100),
    shutdownOptions: { keepStuckDependencies: false },
  });
  const database = new Plain(logger, 'database');
  const api = new Plain(logger, 'api', ['database']);
  const gate = deferred();
  let warnings = 0;
  database.onShutdownWarning = () => {
    warnings++;
  };
  api.start = () => gate.promise;
  Object.defineProperty(api, 'startupTimeoutMS', { value: 5 });
  await manager.registerComponent(database);
  await manager.registerComponent(api);
  await manager.startComponent('database');
  await manager.startComponent('api');
  try {
    for (let pass = 0; pass < 2; pass++) {
      expect((await manager.stopAllComponents()).code).toBe(
        'cleanup_incomplete',
      );
      expect(warnings).toBe(1);
      expect(manager.getComponentStatus('database')?.state).toBe('stopped');
    }
  } finally {
    gate.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a self-cleaning timed-out start left pending stays reported across shutdown passes, and holds nothing up without keepStuckDependencies', async () => {
  const { logger, manager } = setup({
    shutdownOptions: { keepStuckDependencies: false },
  });
  const database = new Plain(logger, 'database');
  const api = new Plain(logger, 'api', ['database']);
  const gate = deferred();
  api.start = () => gate.promise;
  Object.defineProperty(api, 'startupTimeoutMS', { value: 10 });
  Object.defineProperty(api, 'ownsLateStartCleanup', { value: true });
  await manager.registerComponent(database);
  await manager.registerComponent(api);
  await manager.startComponent('database');
  const starting = manager.startComponent('api');
  try {
    expect((await manager.stopAllComponents()).code).toBe('cleanup_incomplete');
    await starting;
    expect((await manager.stopAllComponents()).code).toBe('cleanup_incomplete');
    expect(manager.getComponentStatus('database')?.state).toBe('stopped');
  } finally {
    gate.reject(new Error('aborted'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect((await manager.stopAllComponents()).success).toBe(true);
    await logger.close();
  }
});

test('a start seen to fulfill before its dependency is stopped is cleaned up first', async () => {
  const outOfOrder: number[] = [];
  let fulfilledFirst = 0;
  // Swept, so the start fulfills at every point around the dependency's stop.
  for (let depth = 0; depth <= 16; depth++) {
    const { logger, manager } = setup();
    const db = new Plain(logger, 'db');
    const worker = new Plain(logger, 'worker', ['db']);
    const gate = deferred();
    const closed = deferred();
    const events: string[] = [];
    Object.defineProperty(worker, 'startupTimeoutMS', { value: 10 });
    worker.start = () => gate.promise;
    worker.stop = async () => {
      await closed.promise;
      events.push('worker');
    };
    db.stop = () => {
      events.push('db');
      return Promise.resolve();
    };
    await manager.registerComponent(db);
    await manager.registerComponent(worker);
    try {
      await manager.startComponent('db');
      await manager.startComponent('worker');
      // Added after the manager's own reaction to the same promise.
      void gate.promise.then(() => events.push('fulfilled'));
      const shutdown = manager.stopAllComponents({ timeoutMS: 1000 });
      for (let i = 0; i < depth; i++) {
        await Promise.resolve();
      }
      gate.resolve();
      for (let i = 0; i < 30; i++) {
        await Promise.resolve();
      }
      closed.resolve();
      await shutdown;
      if (events.indexOf('fulfilled') < events.indexOf('db')) {
        fulfilledFirst++;
        if (events.join() !== 'fulfilled,worker,db') {
          outOfOrder.push(depth);
        }
      }
    } finally {
      gate.resolve();
      closed.resolve();
      await manager.stopAllComponents();
      await logger.close();
    }
  }
  expect(fulfilledFirst).toBeGreaterThan(0);
  expect(outOfOrder).toEqual([]);
});

for (const dbTimeoutMS of [0, 15]) {
  test(`waitForAbandonedStarts keeps a dependency that comes back up during the pass until the start has settled (its startup timeout: ${dbTimeoutMS})`, async () => {
    const { logger, manager } = setup();
    const db = new Plain(logger, 'db');
    const app = new Plain(logger, 'app', ['db']);
    const reconnected = deferred();
    const appStart = deferred();
    const events: string[] = [];
    let starts = 0;
    db.start = () => (starts++ === 0 ? Promise.resolve() : reconnected.promise);
    db.stop = () => {
      events.push('db stopped');
      return Promise.resolve();
    };
    app.start = async () => {
      await appStart.promise;
      events.push('app started');
    };
    app.stop = () => {
      events.push('app stopped');
      return Promise.resolve();
    };
    Object.defineProperty(db, 'startupTimeoutMS', { value: dbTimeoutMS });
    Object.defineProperty(app, 'startupTimeoutMS', { value: 30 });
    await manager.registerComponent(db);
    await manager.registerComponent(app);
    try {
      await manager.startComponent('db');
      const appStarting = manager.startComponent('app');
      (
        db as unknown as { reportUnexpectedStop: () => boolean }
      ).reportUnexpectedStop();
      const dbStarting = manager.startComponent('db');
      expect((await appStarting).code).toBe('component_startup_timeout');
      const shutdown = manager.stopAllComponents({
        waitForAbandonedStarts: true,
        timeoutMS: 2000,
      });
      reconnected.resolve();
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(events).toEqual([]);
      appStart.resolve();
      expect((await shutdown).success).toBe(true);
      await dbStarting;
      expect(events).toEqual(['app started', 'app stopped', 'db stopped']);
    } finally {
      reconnected.resolve();
      appStart.resolve();
      await manager.stopAllComponents();
      await logger.close();
    }
  });
}
