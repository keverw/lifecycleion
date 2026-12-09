import { expect, test } from 'bun:test';
import { deferred, Plain, setup } from './test-helpers';

// One `start()` at a time per instance: while an earlier call is still running - one the
// manager gave up on at its deadline, or one that reported an unexpected stop from
// inside `start()` - starting the component again is refused, and nothing is stopped
// beside it. Once that call settles, the component can be started again.

function hangingStart(logger: ReturnType<typeof setup>['logger']): {
  worker: Plain;
  first: ReturnType<typeof deferred<void>>;
  stops: () => number;
} {
  const worker = new Plain(logger, 'worker');
  const first = deferred();
  let calls = 0;
  let stopCount = 0;
  worker.start = () => {
    calls++;
    return calls === 1 ? first.promise : Promise.resolve();
  };
  worker.stop = () => {
    stopCount++;
    return Promise.resolve();
  };
  Object.defineProperty(worker, 'startupTimeoutMS', { value: 10 });
  return { worker, first, stops: () => stopCount };
}

test('a start is refused while an earlier timed-out start() is still running, and allowed once it rejects', async () => {
  const { logger, manager } = setup();
  const { worker, first, stops } = hangingStart(logger);
  await manager.registerComponent(worker);
  try {
    expect((await manager.startComponent('worker')).code).toBe(
      'component_startup_timeout',
    );
    const retry = await manager.startComponent('worker');
    expect(retry.success).toBe(false);
    expect(retry.code).toBe('component_already_starting');

    first.reject(new Error('gave up'));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect((await manager.startComponent('worker')).success).toBe(true);
    expect(stops()).toBe(0);
  } finally {
    first.resolve();
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('an earlier start that comes up late is stopped once, then the component can start again', async () => {
  const { logger, manager } = setup();
  const { worker, first, stops } = hangingStart(logger);
  await manager.registerComponent(worker);
  try {
    await manager.startComponent('worker');
    expect((await manager.startComponent('worker')).code).toBe(
      'component_already_starting',
    );
    first.resolve();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(stops()).toBe(1);
    expect(manager.getRunningComponentNames()).toEqual([]);
    expect((await manager.startComponent('worker')).success).toBe(true);
  } finally {
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a restart from an unexpected-stop listener is refused while the reporting start() still runs', async () => {
  const { logger, manager } = setup();
  const worker = new Plain(logger, 'worker');
  const gate = deferred();
  let calls = 0;
  worker.start = () => {
    calls++;
    (
      worker as unknown as { reportUnexpectedStop: (error: Error) => boolean }
    ).reportUnexpectedStop(new Error('died'));
    return gate.promise;
  };
  let restart: Promise<{ code?: string }> | undefined;
  manager.once('component:unexpected-stop', () => {
    restart = manager.startComponent('worker');
  });
  await manager.registerComponent(worker);
  try {
    const starting = manager.startComponent('worker');
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect((await restart)?.code).toBe('component_already_starting');
    gate.resolve();
    await starting;
    expect(calls).toBe(1);
  } finally {
    gate.resolve();
    await manager.stopAllComponents();
    await logger.close();
  }
});

test("a shutdown requested by a late cleanup's own stop() does not wait on that cleanup", async () => {
  const { logger, manager } = setup();
  const database = new Plain(logger, 'database');
  const worker = new Plain(logger, 'worker', ['database']);
  const gate = deferred();
  let shutdown: Promise<{ code?: string; timedOut?: boolean }> | undefined;
  worker.start = () => gate.promise;
  worker.stop = async () => {
    shutdown = (
      worker as unknown as {
        lifecycle: {
          stopAllComponents: (options: {
            timeoutMS: number;
          }) => Promise<{ code?: string; timedOut?: boolean }>;
        };
      }
    ).lifecycle.stopAllComponents({ timeoutMS: 1000 });
    await shutdown;
  };
  Object.defineProperty(worker, 'startupTimeoutMS', { value: 10 });
  await manager.registerComponent(database);
  await manager.registerComponent(worker);
  await manager.startComponent('database');
  try {
    expect((await manager.startComponent('worker')).code).toBe(
      'component_startup_timeout',
    );
    gate.resolve();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(shutdown).toBeDefined();
    const result = await shutdown;
    expect(result?.timedOut).not.toBe(true);
  } finally {
    gate.resolve();
    await manager.stopAllComponents();
    await logger.close();
  }
});
