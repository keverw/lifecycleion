// Edge cases of restartComponent(): its stop phase, stay-down requests, and starts it meets.
import { describe, test, expect } from 'bun:test';
import { sleep } from '../sleep';
import { Logger } from '../logger';
import { LifecycleManager } from './lifecycle-manager';
import { claimReports, coreOf, deferred, Plain, setup } from './test-helpers';
import type {
  ComponentOperationResult,
  RestartResult,
  ShutdownResult,
  StopComponentOptions,
} from './types';

// A manager whose single sink hands every message to `onLog`, which a test swaps in
// once setup is done.
function setupWithLogHook(): {
  logger: Logger;
  manager: LifecycleManager;
  setOnLog: (onLog: (message: string) => void) => void;
} {
  let onLog: (message: string) => void = () => {};
  const logger = new Logger({
    sinks: [{ write: (entry) => onLog(entry.message) }],
    callProcessExit: false,
  });

  return {
    logger,
    manager: new LifecycleManager({ logger, shutdownWarningTimeoutMS: -1 }),
    setOnLog: (next) => {
      onLog = next;
    },
  };
}

test('a force attempt resuming after a late graceful stop and a restart leaves the restart alone', async () => {
  const { logger, manager } = setup();
  const stopGate = deferred();
  const forceGate = deferred();
  const forceEntered = deferred();
  const a = new Plain(logger, 'a');
  let stopCalls = 0;
  a.stop = async (): Promise<void> => {
    stopCalls++;
    if (stopCalls === 1) {
      await stopGate.promise;
    }
  };
  (a as unknown as { onShutdownForce: () => Promise<void> }).onShutdownForce =
    (): Promise<void> => {
      forceEntered.resolve();
      return forceGate.promise;
    };
  Object.assign(a, { shutdownGracefulTimeoutMS: 10 });
  await manager.registerComponent(a);
  await manager.startComponent('a');

  const restarts: Promise<unknown>[] = [];
  let stoppedEvents = 0;
  manager.on('component:stopped', () => {
    stoppedEvents++;
    if (stoppedEvents === 1) {
      restarts.push(manager.startComponent('a'));
    }
  });

  const stop = manager.stopComponent('a');
  await forceEntered.promise;

  // The graceful stop finishes late; a listener starts the component again.
  stopGate.resolve();
  await sleep(5);
  await Promise.all(restarts);
  await stop;

  expect(manager.getComponentStatus('a')?.state).toBe('running');
  expect(manager.isComponentRunning('a')).toBe(true);
  expect(stoppedEvents).toBe(1);

  forceGate.resolve();
  await manager.stopAllComponents();
});

test('a restart whose stop phase timed out does not report a startup that never ran', async () => {
  const { logger, manager } = setup();
  const stopGate = deferred();
  const a = new Plain(logger, 'a');
  let startCalls = 0;
  a.start = (): Promise<void> => {
    startCalls++;
    return Promise.resolve();
  };
  a.stop = (): Promise<void> => stopGate.promise;
  await manager.registerComponent(a);
  await manager.startAllComponents();

  const restart = await manager.restartAllComponents({
    shutdownTimeoutMS: 20,
  });

  expect(restart.success).toBe(false);
  expect(restart.startupResult.success).toBe(false);
  expect(restart.startupResult.startedComponents).toEqual([]);
  expect(startCalls).toBe(1);

  stopGate.resolve();
  await sleep(10);
});

test('a restart whose stop phase crashed carries the error on its startup result', async () => {
  const { logger, manager } = setup();
  await manager.registerComponent(new Plain(logger, 'a'));
  await manager.startAllComponents();

  (
    coreOf(manager).shutdownPass as unknown as {
      runShutdownWarningPhase: () => Promise<never>;
    }
  ).runShutdownWarningPhase = (): Promise<never> =>
    Promise.reject(new Error('warning phase exploded'));

  const { release } = claimReports();
  let restart;

  try {
    restart = await manager.restartAllComponents();
  } finally {
    release();
  }

  expect(restart.shutdownResult.code).toBe('operation_crashed');
  expect(restart.startupResult.code).toBe('operation_crashed');
  expect(restart.startupResult.error).toBeInstanceOf(Error);
});

test('a stop deferred out of shutdown-completed with queueMicrotask still cancels the restart', async () => {
  const { logger, manager } = setup();
  await manager.registerComponent(new Plain(logger, 'a'));
  await manager.startAllComponents();

  const passes: Promise<unknown>[] = [];
  manager.once('lifecycle-manager:shutdown-completed', () => {
    queueMicrotask(() => {
      passes.push(manager.stopAllComponents());
    });
  });

  const restart = await manager.restartAllComponents();
  await Promise.all(passes);

  expect(restart.success).toBe(false);
  expect(restart.startupSkippedByShutdownRequest).toBe(true);
  expect(restart.startupResult.code).toBe('shutdown_requested_during_restart');
  expect(manager.isComponentRunning('a')).toBe(false);
});

test('a throwing options getter still records a stay-down request during a restart', async () => {
  const { logger, manager } = setup();
  const stopGate = deferred();
  const a = new Plain(logger, 'a');
  let startCalls = 0;
  a.start = (): Promise<void> => {
    startCalls++;
    return Promise.resolve();
  };
  a.stop = (): Promise<void> => stopGate.promise;
  await manager.registerComponent(a);
  await manager.startAllComponents();

  const restart = manager.restartAllComponents();
  await sleep(5);

  const stop = await manager.stopAllComponents({
    get timeoutMS(): number {
      throw new Error('options exploded');
    },
  });
  stopGate.resolve();
  const result = await restart;

  expect(stop.code).toBe('already_in_progress');
  expect(result.startupSkippedByShutdownRequest).toBe(true);
  expect(startCalls).toBe(1);
});

test('restart skips startup when its stop phase reaches the deadline', async () => {
  const { logger, manager } = setup({ shutdownWarningTimeoutMS: 1000 });
  const a = new Plain(logger, 'a');
  const warning = deferred();
  a.onShutdownWarning = () => warning.promise;
  let starts = 0;
  a.start = () => {
    starts++;
    return Promise.resolve();
  };
  await manager.registerComponent(a);
  await manager.startComponent('a');
  try {
    const result = await manager.restartAllComponents({
      shutdownTimeoutMS: 10,
    });
    expect(result.shutdownResult.code).toBe('shutdown_timeout');
    expect(result.startupResult.success).toBe(false);
    expect(result.startupResult.reason).toContain('startup skipped');
    expect(starts).toBe(1);
  } finally {
    warning.resolve();
    await manager.stopAllComponents();
  }
});

test('an auto-start whose log line begins a restart is left to that restart', async () => {
  const { logger, manager, setOnLog } = setupWithLogHook();
  await manager.registerComponent(new Plain(logger, 'a'));
  expect((await manager.startAllComponents()).success).toBe(true);

  let restart: Promise<RestartResult> | undefined;
  setOnLog((message) => {
    if (restart === undefined && message.startsWith('AutoStart: starting')) {
      restart = manager.restartAllComponents();
    }
  });
  const b = new Plain(logger, 'b');
  let bStarts = 0;
  b.start = () => {
    bStarts++;
    return Promise.resolve();
  };
  const result = await manager.registerComponent(b, { autoStart: true });

  expect(restart).toBeDefined();
  // Not reported as a failed auto-start (`shutdown_in_progress`) while the restart's
  // startup went on to start it.
  expect(result).toMatchObject({
    success: true,
    autoStartAttempted: false,
    autoStartDeferred: true,
  });
  expect(result.startResult).toBeUndefined();

  const restartResult = await restart;
  expect(restartResult?.success).toBe(true);
  expect(restartResult?.startupResult.startedComponents).toEqual(['a', 'b']);
  expect(bStarts).toBe(1);
  expect(manager.getRunningComponentNames().sort()).toEqual(['a', 'b']);

  await manager.stopAllComponents();
});

test('restartComponent refuses active dependents before reading its timeouts, as stopComponent does', async () => {
  const { logger, manager } = setup();
  const database = new Plain(logger, 'database');
  await manager.registerComponent(database);
  await manager.registerComponent(new Plain(logger, 'api', ['database']));
  expect((await manager.startAllComponents()).success).toBe(true);

  let timeoutReads = 0;
  Object.defineProperty(database, 'startupTimeoutMS', {
    get: () => {
      timeoutReads++;
      return 'not a number';
    },
  });
  Object.defineProperty(database, 'ownsLateStartCleanup', {
    get: () => {
      timeoutReads++;
      return 'not a boolean';
    },
  });

  const stopResult = await manager.stopComponent('database');
  const restartResult = await manager.restartComponent('database');

  expect(stopResult.code).toBe('has_running_dependents');
  expect(restartResult.code).toBe('has_running_dependents');
  expect(restartResult.reason).toContain('api');
  // Neither getter ran for a restart that was never going to happen.
  expect(timeoutReads).toBe(0);
  expect(manager.getRunningComponentNames().sort()).toEqual([
    'api',
    'database',
  ]);

  // With the override, the invalid timeout is still refused before anything stops.
  const overridden = await manager.restartComponent('database', {
    stopOptions: { allowStopWithRunningDependents: true },
  });
  expect(overridden.code).toBe('invalid_options');
  expect(manager.isComponentRunning('database')).toBe(true);

  await manager.stopAllComponents();
});

test('restartComponent reads allowStopWithRunningDependents once', async () => {
  const { logger, manager } = setup();
  await manager.registerComponent(new Plain(logger, 'database'));
  await manager.registerComponent(new Plain(logger, 'api', ['database']));
  expect((await manager.startAllComponents()).success).toBe(true);

  let reads = 0;
  const stopOptions = {
    get allowStopWithRunningDependents(): boolean {
      reads++;
      return true;
    },
  };
  const result = await manager.restartComponent('database', { stopOptions });

  expect(result.success).toBe(true);
  expect(reads).toBe(1);

  await manager.stopAllComponents();
});

test('a restart that claims a late-start cleanup stop starts the component again', async () => {
  const { logger, manager, setOnLog } = setupWithLogHook();
  const worker = new Plain(logger, 'worker');
  const gate = deferred();
  let starts = 0;
  worker.start = () => {
    starts++;
    return starts === 1 ? gate.promise : Promise.resolve();
  };
  // Synchronous: the restart's stop settles as fast as a stop can.
  (worker as unknown as { stop: () => void }).stop = () => {};
  Object.defineProperty(worker, 'startupTimeoutMS', { value: 10 });
  await manager.registerComponent(worker);
  expect((await manager.startComponent('worker')).code).toBe(
    'component_startup_timeout',
  );

  let restart: Promise<ComponentOperationResult> | undefined;
  setOnLog((message) => {
    if (
      restart === undefined &&
      message.includes('completed startup after timeout')
    ) {
      restart = manager.restartComponent('worker');
    }
  });
  gate.resolve();
  for (let i = 0; i < 100 && restart === undefined; i++) {
    await sleep(1);
  }

  expect((await restart)?.success).toBe(true);
  expect(starts).toBe(2);
  expect(manager.getComponentStatus('worker')?.state).toBe('running');

  await manager.stopAllComponents();
});

describe('failed restart state', () => {
  test('a failed restart of a stopped component keeps it stopped, not registered', async () => {
    const { logger, manager } = setup();
    const a = new Plain(logger, 'a');
    await manager.registerComponent(a);
    expect((await manager.startComponent('a')).success).toBe(true);
    expect((await manager.stopComponent('a')).success).toBe(true);

    a.start = (): Promise<void> => Promise.reject(new Error('no restart'));
    const result = await manager.startComponent('a');

    expect(result.code).toBe('error');
    const status = manager.getComponentStatus('a');
    expect(status?.state).toBe('stopped');
    expect(status?.startedAt).not.toBeNull();
    expect(status?.stoppedAt).not.toBeNull();
    expect(status?.lastError?.message).toBe('no restart');
  });

  test('a failed first start still answers registered', async () => {
    const { logger, manager } = setup();
    const a = new Plain(logger, 'a');
    a.start = (): Promise<void> => Promise.reject(new Error('no start'));
    await manager.registerComponent(a);

    expect((await manager.startComponent('a')).code).toBe('error');
    expect(manager.getComponentStatus('a')?.state).toBe('registered');
  });
});

describe('restartComponent() asked to stay down before its stop took the component', () => {
  for (const isReplaced of [false, true]) {
    test(`reports the request${isReplaced ? ' for a replaced registration' : ''}, not the stop's refusal`, async () => {
      const { logger } = setup();
      const gate = deferred();
      let isArmed = false;

      class GatedManager extends LifecycleManager {
        public override async stopComponent(
          name: string,
          options?: StopComponentOptions,
        ): Promise<ComponentOperationResult> {
          if (isArmed) {
            isArmed = false;
            await gate.promise;
          }

          return await super.stopComponent(name, options);
        }
      }

      const manager = new GatedManager({
        logger,
        shutdownWarningTimeoutMS: -1,
      });
      await manager.registerComponent(new Plain(logger, 'a'));
      await manager.startComponent('a');
      isArmed = true;

      const restart = manager.restartComponent('a');
      const shutdown: ShutdownResult = await manager.stopAllComponents();
      expect(shutdown.success).toBe(true);
      expect(manager.isComponentRunning('a')).toBe(false);
      if (isReplaced) {
        await manager.unregisterComponent('a');
        await manager.registerComponent(new Plain(logger, 'a'));
      }
      gate.resolve();

      const result = await restart;

      expect(result.success).toBe(false);
      expect(result.code).toBe('shutdown_requested_during_restart');
      expect(result.status === undefined).toBe(isReplaced);
      expect(manager.isComponentRunning('a')).toBe(false);
      await logger.close();
    });
  }
});

describe('start and restart read whether a component runs from internal state', () => {
  // Answers running only for a component marked healthy.
  class HealthGated extends LifecycleManager {
    public readonly healthy = new Set<string>();
    public override isComponentRunning(name: string): boolean {
      return super.isComponentRunning(name) && this.healthy.has(name);
    }
  }

  test('a second start of a running component is refused without calling start() again', async () => {
    const { logger } = setup();
    const manager = new HealthGated({ logger, shutdownWarningTimeoutMS: -1 });
    const a = new Plain(logger, 'a');
    let starts = 0;
    a.start = (): Promise<void> => {
      starts++;
      return Promise.resolve();
    };
    await manager.registerComponent(a);
    try {
      expect((await manager.startComponent('a')).success).toBe(true);
      expect(await manager.startComponent('a')).toMatchObject({
        success: false,
        code: 'component_already_running',
      });
      expect(starts).toBe(1);
    } finally {
      await manager.stopAllComponents();
      await logger.close();
    }
  });

  test('a restart of an idle running component is not refused as already starting', async () => {
    const { logger } = setup();
    const manager = new HealthGated({ logger, shutdownWarningTimeoutMS: -1 });
    const a = new Plain(logger, 'a');
    let starts = 0;
    let stops = 0;
    a.start = (): Promise<void> => {
      starts++;
      return Promise.resolve();
    };
    a.stop = (): Promise<void> => {
      stops++;
      return Promise.resolve();
    };
    await manager.registerComponent(a);
    try {
      await manager.startComponent('a');
      expect((await manager.restartComponent('a')).success).toBe(true);
      expect({ starts, stops }).toEqual({ starts: 2, stops: 1 });
    } finally {
      await manager.stopAllComponents();
      await logger.close();
    }
  });
});
