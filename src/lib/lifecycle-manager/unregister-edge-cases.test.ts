// Edge cases of unregisterComponent(): refusals, its stop, and components started again while it runs.
import { describe, test, expect } from 'bun:test';
import { Logger } from '../logger';
import { ArraySink } from '../logger/sinks/array';
import { sleep } from '../sleep';
import { LifecycleManager } from './lifecycle-manager';
import { claimReports, coreOf, deferred, Plain, setup } from './test-helpers';
import type { ComponentLifecycleRef, ComponentOperationResult } from './types';

function setupWithSink(): {
  logger: Logger;
  manager: LifecycleManager;
  sink: ArraySink;
} {
  const sink = new ArraySink();
  const logger = new Logger({ sinks: [sink], callProcessExit: false });

  return {
    logger,
    manager: new LifecycleManager({ logger, shutdownWarningTimeoutMS: -1 }),
    sink,
  };
}

test('unregister is refused while the component is starting', async () => {
  const { logger, manager } = setup();
  const startGate = deferred();
  const a = new Plain(logger, 'a');
  a.start = (): Promise<void> => startGate.promise;
  await manager.registerComponent(a);

  const start = manager.startComponent('a');
  const unregister = await manager.unregisterComponent('a');

  expect(unregister.success).toBe(false);
  expect(unregister.code).toBe('component_starting');

  startGate.resolve();
  expect((await start).success).toBe(true);
  expect(manager.hasComponent('a')).toBe(true);
  expect((await manager.stopAllComponents()).stoppedComponents).toEqual(['a']);
});

test('an unregister whose _markUnregistered throws can still be registered again', async () => {
  const { logger, manager } = setup();
  const component = new Plain(logger, 'a');
  await manager.registerComponent(component);

  const original = component._markUnregistered.bind(component);
  component._markUnregistered = (): never => {
    throw new Error('hook exploded');
  };

  const { release } = claimReports();

  try {
    expect((await manager.unregisterComponent('a')).success).toBe(true);
  } finally {
    release();
  }

  component._markUnregistered = original;
  const again = await manager.registerComponent(component);
  expect(again.success).toBe(true);
});

test('unregister does not orphan a component a stopped listener starts again', async () => {
  const { logger, manager } = setup();
  const startGate = deferred();
  const db = new Plain(logger, 'db');
  let startCalls = 0;
  db.start = (): Promise<void> => {
    startCalls++;
    return startCalls === 1 ? Promise.resolve() : startGate.promise;
  };
  await manager.registerComponent(db);
  await manager.startComponent('db');

  const restarts: Promise<unknown>[] = [];
  manager.once('component:stopped', () => {
    restarts.push(manager.startComponent('db'));
  });

  const unregister = await manager.unregisterComponent('db');

  // The restart owns the component now; removing it would orphan whatever its
  // `start()` brings up.
  expect(unregister.success).toBe(false);
  expect(unregister.code).toBe('component_starting');
  expect(unregister.wasStopped).toBe(true);

  startGate.resolve();
  await Promise.all(restarts);
  expect(manager.hasComponent('db')).toBe(true);
  expect(manager.isComponentRunning('db')).toBe(true);
  expect(startCalls).toBe(2);
});

test('unregister during a graceful stop is refused as component_stopping', async () => {
  const { logger, manager } = setup();
  const stopGate = deferred();
  const a = new Plain(logger, 'a');
  a.stop = (): Promise<void> => stopGate.promise;
  await manager.registerComponent(a);
  await manager.startComponent('a');

  const stop = manager.stopComponent('a');
  const unregister = await manager.unregisterComponent('a');

  expect(unregister.code).toBe('component_stopping');

  stopGate.resolve();
  await stop;
});

test('unregister does not remove a component a stopped listener already restarted', async () => {
  const { logger, manager } = setup();
  const db = new Plain(logger, 'db');
  let startCalls = 0;
  db.start = (): Promise<void> => {
    startCalls++;
    return Promise.resolve();
  };
  await manager.registerComponent(db);
  await manager.startComponent('db');

  const restarts: Promise<unknown>[] = [];
  manager.once('component:stopped', () => {
    restarts.push(manager.startComponent('db'));
  });

  const unregister = await manager.unregisterComponent('db');
  await Promise.all(restarts);

  expect(startCalls).toBe(2);
  expect(unregister.success).toBe(false);
  expect(unregister.wasStopped).toBe(true);
  expect(manager.hasComponent('db')).toBe(true);
  expect(manager.isComponentRunning('db')).toBe(true);
});

test('a crashed unregister reports wasRegistered as of the call, without public lookups', async () => {
  const { logger, manager } = setup();
  await manager.registerComponent(new Plain(logger, 'a'));

  (
    coreOf(manager).unregistration as unknown as {
      refuseUnregisterWhileInFlight: () => never;
    }
  ).refuseUnregisterWhileInFlight = (): never => {
    throw new Error('crash mid-unregister');
  };
  (manager as unknown as { hasComponent: () => never }).hasComponent =
    (): never => {
      throw new Error('hasComponent exploded');
    };

  const { release } = claimReports();
  let result;

  try {
    result = await manager.unregisterComponent('a');
  } finally {
    release();
  }

  expect(result.code).toBe('operation_crashed');
  expect(result.wasRegistered).toBe(true);
});

test('an unregister refused for a bulk operation does not call hasComponent()', async () => {
  const { logger, manager } = setup();
  const stopGate = deferred();
  const a = new Plain(logger, 'a');
  a.stop = (): Promise<void> => stopGate.promise;
  await manager.registerComponent(a);
  await manager.startAllComponents();

  const pass = manager.stopAllComponents();
  (manager as unknown as { hasComponent: () => never }).hasComponent =
    (): never => {
      throw new Error('hasComponent exploded');
    };

  const { release } = claimReports();

  try {
    const unregister = await manager.unregisterComponent('a');
    expect(unregister.code).toBe('bulk_operation_in_progress');
    expect(unregister.wasRegistered).toBe(true);
  } finally {
    stopGate.resolve();
    await pass;
    release();
  }
});

test('a component unregistered from inside a dependency read is not in the order', async () => {
  const { logger, manager } = setup();
  const a = new Plain(logger, 'a');
  await manager.registerComponent(a);
  await manager.registerComponent(new Plain(logger, 'b'));
  let removal: Promise<unknown> | undefined;
  a.getDependencies = (): string[] => {
    removal ??= manager.unregisterComponent('b');
    return [];
  };

  const order = manager.getStartupOrder();
  await removal;

  expect(manager.getComponentNames()).toEqual(['a']);
  expect(order.success).toBe(true);
  expect(order.startupOrder).toEqual(['a']);
});

test('an insert whose target is unregistered by a dependency read is refused', async () => {
  const { logger, manager } = setup();
  const a = new Plain(logger, 'a');
  await manager.registerComponent(a);
  await manager.registerComponent(new Plain(logger, 'b'));
  let hasReentered = false;
  a.getDependencies = (): string[] => {
    if (!hasReentered) {
      hasReentered = true;
      void manager.unregisterComponent('b');
    }

    return [];
  };

  const result = await manager.insertComponentAt(
    new Plain(logger, 'c'),
    'before',
    'b',
  );

  expect(result.code).toBe('target_not_found');
  expect(manager.getComponentNames()).toEqual(['a']);
});

test('unregister answers a stop refused for an invalid timeout with invalid_options', async () => {
  const { logger, manager } = setup();
  const a = new Plain(logger, 'a');
  await manager.registerComponent(a);
  await manager.startComponent('a');
  Object.defineProperty(a, 'shutdownGracefulTimeoutMS', {
    value: Number.NaN,
    configurable: true,
  });

  const result = await manager.unregisterComponent('a');
  expect(result.success).toBe(false);
  expect(result.code).toBe('invalid_options');
  expect(result.stopFailureReason).toBeUndefined();
  expect(result.error).toBeInstanceOf(Error);
  expect(manager.isComponentRunning('a')).toBe(true);

  Object.defineProperty(a, 'shutdownGracefulTimeoutMS', { value: 1000 });
  await manager.stopAllComponents();
  await logger.close();
});

test('unregister cancels an auto-start reserved in the restart gap', async () => {
  const { logger, manager } = setup();
  const first = new Plain(logger, 'first');
  await manager.registerComponent(first);
  await manager.startComponent('first');
  let registration: ReturnType<typeof manager.registerComponent> | undefined;
  let removal: ReturnType<typeof manager.unregisterComponent> | undefined;
  manager.once('lifecycle-manager:shutdown-completed', () => {
    queueMicrotask(() => {
      registration = manager.registerComponent(new Plain(logger, 'late'), {
        autoStart: true,
      });
      removal = manager.unregisterComponent('late');
    });
  });
  const reports = claimReports();
  try {
    const result = await manager.restartAllComponents();
    expect((await registration)?.autoStartDeferred).toBe(true);
    expect((await removal)?.success).toBe(true);
    expect(result.success).toBe(true);
    expect(manager.getRunningComponentNames()).toEqual(['first']);
    expect(reports.reports).toEqual([]);
  } finally {
    reports.release();
    await manager.stopAllComponents();
  }
});

test('unregistering a running component logs that it is stopped first', async () => {
  const { logger, manager, sink } = setupWithSink();
  await manager.registerComponent(new Plain(logger, 'a'));
  await manager.startComponent('a');

  const result = await manager.unregisterComponent('a');

  expect(result.success).toBe(true);
  expect(
    sink.logs.some(
      (entry) =>
        entry.entityName === 'a' &&
        entry.message === 'Unregistering running component; stopping it first',
    ),
  ).toBe(true);
});

describe('unregister ownership', () => {
  test('an unregister does not remove the same instance registered again during its stop', async () => {
    const { logger, manager } = setup();
    const a = new Plain(logger, 'a');
    await manager.registerComponent(a);
    await manager.startComponent('a');
    let inner: Promise<unknown[]> | undefined;
    manager.once('component:stopped', () => {
      inner = Promise.all([
        manager.unregisterComponent('a', { stopIfRunning: false }),
        manager.registerComponent(a),
      ]);
    });

    const outer = await manager.unregisterComponent('a');
    const [innerUnregister, innerRegister] = (await inner) as [
      { success: boolean },
      { success: boolean },
    ];

    expect(innerUnregister.success).toBe(true);
    expect(innerRegister.success).toBe(true);
    // The registration made during the stop is a new one: not this call's to remove.
    expect(outer.success).toBe(false);
    expect(outer.code).toBe('component_not_found');
    expect(manager.getComponentInstance('a')).toBe(a);
    expect(manager.getComponentStatus('a')?.state).toBe('registered');
  });
});

describe('unregisterComponent() whose stop refused before running stop()', () => {
  test('running dependents answer component_running, not a failed stop', async () => {
    const { logger, manager } = setup();
    let stops = 0;
    const a = new Plain(logger, 'a');
    a.stop = (): Promise<void> => {
      stops++;
      return Promise.resolve();
    };
    await manager.registerComponent(a);
    await manager.registerComponent(new Plain(logger, 'b', ['a']));
    await manager.startAllComponents();

    const result = await manager.unregisterComponent('a');

    expect(result.success).toBe(false);
    expect(result.code).toBe('component_running');
    expect(result.stopFailureReason).toBeUndefined();
    expect(result.wasStopped).toBe(false);
    expect(result.wasRegistered).toBe(true);
    expect(stops).toBe(0);
    expect(manager.hasComponent('a')).toBe(true);
    expect(manager.isComponentRunning('a')).toBe(true);
    await manager.stopAllComponents();
    await logger.close();
  });
});

describe('unregisterComponent() with stopIfRunning: false', () => {
  test('a replacement registered by an isComponentRunning() override is not answered for', async () => {
    const { logger } = setup();
    let isArmed = false;

    class ReplacingManager extends LifecycleManager {
      public override isComponentRunning(name: string): boolean {
        if (isArmed) {
          isArmed = false;
          void this.unregisterComponent(name, { stopIfRunning: false });
          void this.registerComponent(new Plain(logger, name));
          return true;
        }

        return super.isComponentRunning(name);
      }
    }

    const manager = new ReplacingManager({
      logger,
      shutdownWarningTimeoutMS: -1,
    });
    const original = new Plain(logger, 'a');
    await manager.registerComponent(original);
    isArmed = true;

    const result = await manager.unregisterComponent('a', {
      stopIfRunning: false,
    });

    expect(result.success).toBe(false);
    expect(result.code).toBe('component_not_found');
    expect(result.wasRegistered).toBe(true);
    expect(manager.getComponentInstance('a')).not.toBe(original);
    expect(manager.hasComponent('a')).toBe(true);
    await logger.close();
  });
});

describe('unregister', () => {
  test('a start an isComponentRunning() override begins on a stopped component is refused', async () => {
    const logger = new Logger({ sinks: [], callProcessExit: false });
    let isArmed = false;
    let starting: Promise<ComponentOperationResult> | undefined;
    class Manager extends LifecycleManager {
      public override isComponentRunning(name: string): boolean {
        if (isArmed) {
          isArmed = false;
          starting = this.startComponent(name);
        }
        return super.isComponentRunning(name);
      }
    }
    const manager = new Manager({ logger, shutdownWarningTimeoutMS: -1 });
    const gate = deferred();
    const component = new Plain(logger, 'a');
    component.start = (): Promise<void> => gate.promise;
    await manager.registerComponent(component);

    isArmed = true;
    const result = await manager.unregisterComponent('a');

    expect(result.success).toBe(false);
    expect(result.code).toBe('component_starting');
    expect(manager.hasComponent('a')).toBe(true);

    gate.resolve();
    expect((await starting)?.success).toBe(true);
    expect((await manager.stopComponent('a')).success).toBe(true);
  });

  test("a stopComponent() override's answer is read once, and a non-object is a failed stop", async () => {
    const { logger, manager } = setup();
    let answer: unknown;
    manager.stopComponent = (): Promise<ComponentOperationResult> =>
      Promise.resolve(answer as ComponentOperationResult);
    await manager.registerComponent(new Plain(logger, 'a'));
    await manager.startComponent('a');

    answer = undefined;
    const nonObject = await manager.unregisterComponent('a');
    expect(nonObject).toMatchObject({
      success: false,
      code: 'stop_failed',
      stopFailureReason: 'error',
      reason: 'Failed to stop component',
      wasStopped: false,
      wasRegistered: true,
    });

    const reads: Record<string, number> = {};
    const counted = (field: string, value: unknown) => ({
      get: () => {
        reads[field] = (reads[field] ?? 0) + 1;
        return value;
      },
      enumerable: true,
    });
    answer = Object.defineProperties(
      {},
      {
        success: counted('success', false),
        code: counted('code', 'component_shutdown_timeout'),
        reason: counted('reason', 'too slow'),
        error: counted('error', undefined),
      },
    );
    const counting = await manager.unregisterComponent('a');
    expect(counting).toMatchObject({
      success: false,
      code: 'stop_failed',
      stopFailureReason: 'timeout',
      reason: 'too slow',
    });
    expect(reads).toEqual({ success: 1, code: 1, reason: 1, error: 1 });
    expect(manager.hasComponent('a')).toBe(true);
  });

  test('a throwing _markUnregistered() that registered the instance again keeps that registration', async () => {
    const { logger, manager } = setup();
    const other: ComponentLifecycleRef = {} as ComponentLifecycleRef;
    class Reregisters extends Plain {
      public override _markUnregistered(): void {
        (this as unknown as { lifecycle: ComponentLifecycleRef }).lifecycle =
          other;
        throw new Error('unmark failed');
      }
    }
    const component = new Reregisters(logger, 'a');
    await manager.registerComponent(component);
    const { reports, release } = claimReports();

    try {
      const result = await manager.unregisterComponent('a');

      expect(result.success).toBe(true);
      expect(manager.hasComponent('a')).toBe(false);
      expect(
        (component as unknown as { lifecycle: ComponentLifecycleRef })
          .lifecycle,
      ).toBe(other);
      expect(component._isRegisteredWithManager()).toBe(true);
      expect(reports.length).toBeGreaterThan(0);
    } finally {
      release();
    }
  });

  test('a throwing _markUnregistered() that did not register again is still cleared', async () => {
    const { logger, manager } = setup();
    class Throws extends Plain {
      public override _markUnregistered(): void {
        throw new Error('unmark failed');
      }
    }
    const component = new Throws(logger, 'a');
    await manager.registerComponent(component);
    const { release } = claimReports();

    try {
      expect((await manager.unregisterComponent('a')).success).toBe(true);
      expect(component._isRegisteredWithManager()).toBe(false);
      expect(
        (component as unknown as { lifecycle?: ComponentLifecycleRef })
          .lifecycle,
      ).toBeUndefined();
    } finally {
      release();
    }
  });
});

test('an unregister whose stop failed does not report a replacement as stopped', async () => {
  const { logger, manager } = setup();
  const original = new Plain(logger, 'a');
  original.stop = (): Promise<void> => Promise.reject(new Error('stop failed'));
  Object.defineProperty(original, 'onShutdownForce', { value: undefined });
  await manager.registerComponent(original);
  await manager.startComponent('a');

  // `unregisterComponent()` stops through the public method, which is the caller's to
  // override: this one replaces the component, and leaves the replacement stopped.
  const stopComponent = manager.stopComponent.bind(manager);
  manager.stopComponent = async (name, options) => {
    const stopResult = await stopComponent(name, options);
    await manager.unregisterComponent('a', { stopIfRunning: false });
    await manager.registerComponent(new Plain(logger, 'a'));
    await manager.startComponent('a');
    await stopComponent('a');
    return stopResult;
  };

  const result = await manager.unregisterComponent('a');

  expect(manager.getComponentStatus('a')?.state).toBe('stopped');
  expect(result.success).toBe(false);
  expect(result.code).toBe('component_not_found');
  expect(result.wasStopped).toBe(false);
});

test('a shutdown that begins during an unregister stop leaves the component stopped and still registered', async () => {
  const { logger, manager } = setup();
  const a = new Plain(logger, 'a');
  const stopGate = deferred();
  a.stop = () => stopGate.promise;
  await manager.registerComponent(a);
  await manager.registerComponent(new Plain(logger, 'b'));
  await manager.startAllComponents();
  try {
    const unregistering = manager.unregisterComponent('a', {
      stopIfRunning: true,
    });
    await sleep(5);
    const stopping = manager.stopAllComponents();
    await sleep(5);
    stopGate.resolve();
    const result = await unregistering;
    expect(result.code).toBe('bulk_operation_in_progress');
    expect(result.wasStopped).toBe(true);
    expect(result.wasRegistered).toBe(true);
    expect(manager.getComponentStatus('a')?.state).toBe('stopped');
    await stopping;
  } finally {
    stopGate.resolve();
    await logger.close();
  }
});
