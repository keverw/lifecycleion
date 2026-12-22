import { expect, test } from 'bun:test';
import { Logger } from '../logger';
import { ArraySink } from '../logger/sinks/array';
import { LifecycleManager } from './lifecycle-manager';
import { deferred, Plain, setup } from './test-helpers';

// The stop the manager runs on its own after a start does not take a dependency out
// from under a component that depends on it and is still active.

test('a restart that completes during shutdown is stopped only after its dependent has finished stopping', async () => {
  const { logger, manager } = setup();
  const database = new Plain(logger, 'database');
  const worker = new Plain(logger, 'worker', ['database']);
  await manager.registerComponent(database);
  await manager.registerComponent(worker);
  await manager.startAllComponents();
  const events: string[] = [];
  const restartGate = deferred();
  const workerStopGate = deferred();
  database.start = () => restartGate.promise;
  database.stop = (): Promise<void> => {
    events.push('database stopped');
    return Promise.resolve();
  };
  worker.stop = async (): Promise<void> => {
    events.push('worker stopping');
    await workerStopGate.promise;
    events.push('worker stopped');
  };
  // `database` goes down on its own and is started again; shutdown begins while that
  // start is still running, and drains `worker` first.
  (
    database as unknown as { reportUnexpectedStop: () => void }
  ).reportUnexpectedStop();
  const restarting = manager.startComponent('database');
  const stopping = manager.stopAllComponents({ timeoutMS: 2000 });
  try {
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(events).toEqual(['worker stopping']);
    restartGate.resolve();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(events).toEqual(['worker stopping']);
    workerStopGate.resolve();
    const result = await stopping;
    await restarting;
    expect(events).toEqual([
      'worker stopping',
      'worker stopped',
      'database stopped',
    ]);
    expect(result.success).toBe(true);
    expect(manager.getComponentStatus('database')?.state).toBe('stopped');
  } finally {
    restartGate.resolve();
    workerStopGate.resolve();
    await logger.close();
  }
});

test('a start that completes after shutdown answered is left up beside a dependent its started listener started', async () => {
  const { logger, manager } = setup();
  const database = new Plain(logger, 'database');
  const worker = new Plain(logger, 'worker', ['database']);
  await manager.registerComponent(database);
  await manager.registerComponent(worker);
  const gate = deferred();
  database.start = () => gate.promise;
  let workerStart: Promise<unknown> | undefined;
  manager.on('component:started', ({ name }: { name: string }) => {
    if (name === 'database') {
      // Refused without the option: `database` is about to be stopped.
      workerStart ??= manager.startComponent('worker', {
        allowNonRunningDependencies: true,
      });
    }
  });
  const starting = manager.startComponent('database');
  try {
    const result = await manager.stopAllComponents({
      allowStopWithPendingStarts: true,
    });
    expect(result.code).toBe('cleanup_incomplete');
    gate.resolve();
    const startResult = await starting;
    await workerStart;
    expect(startResult.success).toBe(false);
    expect(startResult.reason).toBe(
      'Shutdown triggered during component startup; left running until its active dependents are stopped',
    );
    // The dependent the listener started is running, so its dependency stays up.
    expect(manager.isComponentRunning('worker')).toBe(true);
    expect(manager.isComponentRunning('database')).toBe(true);
  } finally {
    gate.resolve();
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a timed-out restart that completes late is left up while a dependent is still running', async () => {
  const { logger, manager } = setup();
  const database = new Plain(logger, 'database');
  const worker = new Plain(logger, 'worker', ['database']);
  await manager.registerComponent(database);
  await manager.registerComponent(worker);
  await manager.startAllComponents();
  const gate = deferred();
  let databaseStops = 0;
  database.start = () => gate.promise;
  database.stop = (): Promise<void> => {
    databaseStops++;
    return Promise.resolve();
  };
  Object.defineProperty(database, 'startupTimeoutMS', { value: 10 });
  (
    database as unknown as { reportUnexpectedStop: () => void }
  ).reportUnexpectedStop();
  try {
    expect((await manager.startComponent('database')).code).toBe(
      'component_startup_timeout',
    );
    gate.resolve();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(databaseStops).toBe(0);
    expect(manager.isComponentRunning('worker')).toBe(true);
    expect(manager.isComponentRunning('database')).toBe(true);

    // A shutdown then stops both, the dependent first.
    const result = await manager.stopAllComponents();
    expect(result.success).toBe(true);
    expect(databaseStops).toBe(1);
  } finally {
    gate.resolve();
    await logger.close();
  }
});

test('a timed-out restart left up for its dependent can still report that it went down', async () => {
  const sink = new ArraySink();
  const logger = new Logger({ sinks: [sink], callProcessExit: false });
  const manager = new LifecycleManager({
    logger,
    shutdownWarningTimeoutMS: -1,
  });
  const database = new Plain(logger, 'database');
  const worker = new Plain(logger, 'worker', ['database']);
  await manager.registerComponent(database);
  await manager.registerComponent(worker);
  await manager.startAllComponents();
  const gate = deferred();
  let captured: ((error?: Error) => boolean) | undefined;
  const internals = database as unknown as {
    reportUnexpectedStop: () => boolean;
    getUnexpectedStopReporter: () => (error?: Error) => boolean;
  };
  database.start = () => {
    captured = internals.getUnexpectedStopReporter();
    return gate.promise;
  };
  Object.defineProperty(database, 'startupTimeoutMS', { value: 10 });
  internals.reportUnexpectedStop();
  try {
    expect((await manager.startComponent('database')).code).toBe(
      'component_startup_timeout',
    );
    gate.resolve();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(manager.isComponentRunning('database')).toBe(true);
    // Logged as kept up for its dependent, not as a failed stop.
    const messages = sink.logs.map((entry) => entry.message);
    expect(messages).toContain(
      'Late start left running until its active dependents are stopped',
    );
    expect(messages).not.toContain(
      'Automatic stop after startup timeout failed',
    );

    expect(captured?.()).toBe(true);
    expect(manager.isComponentRunning('database')).toBe(false);
  } finally {
    gate.resolve();
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a timed-out restart left up for its dependent reports through reportUnexpectedStop()', async () => {
  const { logger, manager } = setup();
  const database = new Plain(logger, 'database');
  const worker = new Plain(logger, 'worker', ['database']);
  await manager.registerComponent(database);
  await manager.registerComponent(worker);
  await manager.startAllComponents();
  const gate = deferred();
  const internals = database as unknown as {
    reportUnexpectedStop: () => boolean;
  };
  database.start = () => gate.promise;
  Object.defineProperty(database, 'startupTimeoutMS', { value: 10 });
  internals.reportUnexpectedStop();
  try {
    await manager.startComponent('database');
    gate.resolve();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(internals.reportUnexpectedStop()).toBe(true);
    expect(manager.isComponentRunning('database')).toBe(false);
  } finally {
    gate.resolve();
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a start left up for a dependent whose stop then stalls is reported as not attempted', async () => {
  const { logger, manager } = setup();
  const database = new Plain(logger, 'database');
  const worker = new Plain(logger, 'worker', ['database']);
  await manager.registerComponent(database);
  await manager.registerComponent(worker);
  await manager.startAllComponents();
  const restartGate = deferred();
  const workerStopGate = deferred();
  let databaseStops = 0;
  database.start = () => restartGate.promise;
  database.stop = (): Promise<void> => {
    databaseStops++;
    return Promise.resolve();
  };
  worker.stop = async (): Promise<void> => {
    await workerStopGate.promise;
    throw new Error('stuck');
  };
  Object.assign(worker, {
    onShutdownForce: (): Promise<void> => Promise.reject(new Error('stuck')),
  });
  (
    database as unknown as { reportUnexpectedStop: () => void }
  ).reportUnexpectedStop();
  const restarting = manager.startComponent('database');
  const stopping = manager.stopAllComponents({ timeoutMS: 2000 });
  try {
    await new Promise((resolve) => setTimeout(resolve, 10));
    restartGate.resolve();
    await new Promise((resolve) => setTimeout(resolve, 10));
    workerStopGate.resolve();
    const result = await stopping;
    await restarting;
    expect(databaseStops).toBe(0);
    expect(result.reason).toContain('Not attempted: database');
    expect(result.reason).not.toContain('Failed to stop: database');
  } finally {
    restartGate.resolve();
    workerStopGate.resolve();
    await logger.close();
  }
});

// Adoption succeeds; the raw-start observer after it fails, so the start answers an
// observation failure and its late fulfillment goes to late cleanup.
function failSecondConstructorRead(promise: Promise<void>): Promise<void> {
  let reads = 0;
  void Object.defineProperty(promise, 'constructor', {
    get(): PromiseConstructor {
      if (++reads === 2) {
        throw new Error('observation failed');
      }
      return Promise;
    },
  });
  return promise;
}

test('a restart whose observation failed, left up late for its dependent, can still report that it went down', async () => {
  const { logger, manager } = setup();
  const database = new Plain(logger, 'database');
  const worker = new Plain(logger, 'worker', ['database']);
  await manager.registerComponent(database);
  await manager.registerComponent(worker);
  await manager.startAllComponents();
  const gate = deferred();
  let captured: ((error?: Error) => boolean) | undefined;
  const internals = database as unknown as {
    reportUnexpectedStop: () => boolean;
    getUnexpectedStopReporter: () => (error?: Error) => boolean;
  };
  database.start = () => {
    captured = internals.getUnexpectedStopReporter();
    return failSecondConstructorRead(gate.promise);
  };
  internals.reportUnexpectedStop();
  try {
    const result = await manager.startComponent('database');
    expect(result.success).toBe(false);
    gate.resolve();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(manager.isComponentRunning('database')).toBe(true);
    expect(captured?.()).toBe(true);
    expect(manager.isComponentRunning('database')).toBe(false);
  } finally {
    gate.resolve();
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a late start reports going down while its cleanup is still deciding whether to stop it', async () => {
  const { logger, manager } = setup();
  const database = new Plain(logger, 'database');
  const worker = new Plain(logger, 'worker', ['database']);
  await manager.registerComponent(database);
  await manager.registerComponent(worker);
  await manager.startAllComponents();
  const gate = deferred();
  const internals = database as unknown as {
    reportUnexpectedStop: () => boolean;
  };
  database.start = () => failSecondConstructorRead(gate.promise);
  internals.reportUnexpectedStop();
  let wasReportedDuringCleanup: boolean | undefined;
  try {
    await manager.startComponent('database');
    // The cleanup's dependents check reads `worker`'s dependencies, after the
    // manager has marked `database` running again.
    const original = worker.getDependencies.bind(worker);
    worker.getDependencies = () => {
      if (
        wasReportedDuringCleanup === undefined &&
        manager.isComponentRunning('database')
      ) {
        wasReportedDuringCleanup = internals.reportUnexpectedStop();
      }
      return original();
    };
    gate.resolve();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(wasReportedDuringCleanup).toBe(true);
    expect(manager.isComponentRunning('database')).toBe(false);
  } finally {
    gate.resolve();
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a late start that reports going down once its stop is refused is not logged as left running', async () => {
  const sink = new ArraySink();
  let report: (() => boolean) | undefined;
  const write = sink.write.bind(sink);
  sink.write = (entry) => {
    write(entry);
    // The refusal's own warning: logged before the cleanup resumes.
    if (entry.message === 'Cannot stop component with active dependents') {
      report?.();
      report = undefined;
    }
  };
  const logger = new Logger({ sinks: [sink], callProcessExit: false });
  const manager = new LifecycleManager({
    logger,
    shutdownWarningTimeoutMS: -1,
  });
  const database = new Plain(logger, 'database');
  const worker = new Plain(logger, 'worker', ['database']);
  await manager.registerComponent(database);
  await manager.registerComponent(worker);
  await manager.startAllComponents();
  const gate = deferred();
  const internals = database as unknown as {
    reportUnexpectedStop: () => boolean;
    getUnexpectedStopReporter: () => (error?: Error) => boolean;
  };
  database.start = () => {
    report = internals.getUnexpectedStopReporter();
    return gate.promise;
  };
  Object.defineProperty(database, 'startupTimeoutMS', { value: 10 });
  internals.reportUnexpectedStop();
  try {
    await manager.startComponent('database');
    gate.resolve();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(report).toBeUndefined();
    expect(manager.getComponentStatus('database')?.state).toBe('stopped');
    expect(sink.logs.map((entry) => entry.message)).not.toContain(
      'Late start left running until its active dependents are stopped',
    );
  } finally {
    gate.resolve();
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a bulk startup a shutdown interrupts lists a member its automatic stop left running', async () => {
  const { logger, manager } = setup();
  const database = new Plain(logger, 'database');
  await manager.registerComponent(database);
  const gate = deferred();
  database.start = () => gate.promise;
  const startup = manager.startAllComponents();
  await new Promise((resolve) => setTimeout(resolve, 5));
  // The automatic stop refuses an invalid timeout, so the component stays up.
  Object.defineProperty(database, 'shutdownGracefulTimeoutMS', {
    configurable: true,
    get: () => -5,
  });
  const shutdown = manager.stopAllComponents({ timeoutMS: 200 });
  try {
    gate.resolve();
    const result = await startup;
    await shutdown;
    expect(manager.isComponentRunning('database')).toBe(true);
    expect(result.startedComponents).toContain('database');
  } finally {
    gate.resolve();
    Object.defineProperty(database, 'shutdownGracefulTimeoutMS', {
      configurable: true,
      value: 1000,
    });
    await manager.stopAllComponents();
    await logger.close();
  }
});
