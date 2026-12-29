import { expect, test } from 'bun:test';
import { testMS } from '../internal/test-time-utils';
import { Logger } from '../logger';
import { ArraySink } from '../logger/sinks/array';
import { LifecycleManager } from './lifecycle-manager';
import { deferred, fakeSignals, Plain, setup } from './test-helpers';

// A timed-out optional start whose late completion lands while a component that needs
// it is still starting: its cleanup leaves it running for that dependent.

function tick(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** An optional component whose `start()` times out at 20 ms and resolves on `gate`. */
function lateOptional(
  logger: Logger,
  name: string,
  dependencies: string[] = [],
): { component: Plain; gate: ReturnType<typeof deferred<void>> } {
  const component = new Plain(logger, name, dependencies);
  Object.defineProperty(component, 'optional', { value: true });
  Object.assign(component, { startupTimeoutMS: 20 });
  const gate = deferred();
  component.start = () => gate.promise;
  return { component, gate };
}

/** A component whose `start()` resolves or rejects on `gate`, announcing its entry. */
function gated(
  logger: Logger,
  name: string,
  dependencies: string[],
): {
  component: Plain;
  gate: ReturnType<typeof deferred<void>>;
  entered: ReturnType<typeof deferred<void>>;
} {
  const component = new Plain(logger, name, dependencies);
  const gate = deferred();
  const entered = deferred();
  component.start = () => {
    entered.resolve();
    return gate.promise;
  };
  return { component, gate, entered };
}

/** `setup()` with its log sink, under `attachSignalsOnStart`. */
function setupWithSink(): {
  sink: ArraySink;
  logger: Logger;
  manager: LifecycleManager;
} {
  const sink = new ArraySink();
  const logger = new Logger({ sinks: [sink], callProcessExit: false });
  const manager = new LifecycleManager({
    logger,
    shutdownWarningTimeoutMS: -1,
    attachSignalsOnStart: true,
  });
  return { sink, logger, manager };
}

/** Whether `sink` logged the failed signal attach whose error says `message`. */
function hasLoggedAttachFailure(sink: ArraySink, message: string): boolean {
  return sink.logs.some(
    (entry) =>
      entry.type === 'error' &&
      entry.message.startsWith('Could not attach process signals') &&
      entry.message.includes(message),
  );
}

async function cleanUp(manager: LifecycleManager, logger: Logger) {
  await manager.stopAllComponents();
  await logger.close();
}

test('a startup rolled back for a required failure stops a late optional start it kept up, in dependency order', async () => {
  const { logger, manager } = setup();
  const database = new Plain(logger, 'database');
  const optional = lateOptional(logger, 'optional', ['database']);
  const worker = gated(logger, 'worker', ['optional']);
  await manager.registerComponent(database);
  await manager.registerComponent(optional.component);
  await manager.registerComponent(worker.component);

  try {
    const startup = manager.startAllComponents();
    await worker.entered.promise;
    optional.gate.resolve();
    await tick(20);
    worker.gate.reject(new Error('worker failed'));
    const result = await startup;
    expect(result.code).toBe('required_component_failed');
    expect(manager.isComponentRunning('optional')).toBe(false);
    expect(manager.isComponentRunning('database')).toBe(false);
    // Nothing left running, so the next startup is not refused as `partial_state`.
    expect((await manager.startAllComponents()).code).not.toBe('partial_state');
  } finally {
    await cleanUp(manager, logger);
  }
});

test('a rollback stops a late start kept up for its dependent though that start is outside the startup order', async () => {
  const { logger, manager } = setup();
  const first = gated(logger, 'first', []);
  await manager.registerComponent(first.component);

  try {
    const startup = manager.startAllComponents();
    await first.entered.promise;
    // Registered and started on its own while the startup runs, so it is not in the
    // startup's order, and its start times out.
    const late = lateOptional(logger, 'late');
    await manager.registerComponent(late.component);
    const lateResult = await manager.startComponent('late', {
      allowDuringBulkStartup: true,
    });
    expect(lateResult.code).toBe('component_startup_timeout');
    // Left to the startup's next batch, which starts `dependent` and then fails.
    const dependent = gated(logger, 'dependent', ['late']);
    const failing = new Plain(logger, 'failing', ['dependent']);
    failing.start = () => {
      throw new Error('failing failed');
    };
    await manager.registerComponent(dependent.component, { autoStart: true });
    await manager.registerComponent(failing, { autoStart: true });
    first.gate.resolve();
    await dependent.entered.promise;
    // Comes up while `dependent` is starting, so its cleanup keeps it up for it.
    late.gate.resolve();
    await tick(20);
    expect(manager.isComponentRunning('late')).toBe(true);
    dependent.gate.resolve();
    const result = await startup;
    expect(result.code).toBe('required_component_failed');
    expect(manager.isComponentRunning('dependent')).toBe(false);
    expect(manager.isComponentRunning('late')).toBe(false);
    expect(result.startedComponents).not.toContain('late');
  } finally {
    first.gate.resolve();
    await cleanUp(manager, logger);
  }
});

test('a rollback stops a late start kept up for a dependent whose stalled stop finishes during a later stop', async () => {
  const { logger, manager } = setup();
  const first = gated(logger, 'first', []);
  // Its rollback stop lets `dependent`'s stalled stop finish, then fails.
  const dependentStopGate = deferred();
  first.component.stop = async (): Promise<void> => {
    dependentStopGate.resolve();
    await tick(30);
    throw new Error('first stop failed');
  };
  first.component.onShutdownForce = (): void => {
    throw new Error('first force failed');
  };
  await manager.registerComponent(first.component);

  try {
    const startup = manager.startAllComponents();
    await first.entered.promise;
    const late = lateOptional(logger, 'late');
    await manager.registerComponent(late.component);
    await manager.startComponent('late', { allowDuringBulkStartup: true });
    const dependent = gated(logger, 'dependent', ['late']);
    // Stalls on its rollback stop: no force handler, and a 20 ms graceful timeout.
    Object.assign(dependent.component, { shutdownGracefulTimeoutMS: 20 });
    Object.defineProperty(dependent.component, 'onShutdownForce', {
      value: undefined,
    });
    dependent.component.stop = () => dependentStopGate.promise;
    const failing = new Plain(logger, 'failing', ['dependent']);
    failing.start = () => {
      throw new Error('failing failed');
    };
    await manager.registerComponent(dependent.component, { autoStart: true });
    await manager.registerComponent(failing, { autoStart: true });
    first.gate.resolve();
    await dependent.entered.promise;
    late.gate.resolve();
    await tick(20);
    dependent.gate.resolve();
    const result = await startup;
    expect(result.code).toBe('required_component_failed');
    expect(manager.isComponentRunning('dependent')).toBe(false);
    expect(manager.isComponentRunning('late')).toBe(false);
  } finally {
    first.gate.resolve();
    dependentStopGate.resolve();
    first.component.onShutdownForce = (): void => {};
    await manager.stopAllComponents({ retryStalled: true });
    await cleanUp(manager, logger);
  }
});

test('a rollback retries a refused stop when a dependent that stalled in an earlier round finishes stopping', async () => {
  const sink = new ArraySink();
  let rollbackNotices = 0;
  const workerStopGate = deferred();
  // The third notice is the second round's retry of `db`: the stalled `worker`'s stop
  // finishes while that retry is still refused for it.
  const releaseSink = {
    write(entry: { message: string }): void {
      if (
        entry.message === 'Rolling back component' &&
        ++rollbackNotices === 3
      ) {
        workerStopGate.resolve();
      }
    },
    close(): void {},
  } as unknown as ArraySink;
  const logger = new Logger({
    sinks: [sink, releaseSink],
    callProcessExit: false,
  });
  const manager = new LifecycleManager({
    logger,
    shutdownWarningTimeoutMS: -1,
  });
  const db = new Plain(logger, 'db');
  const worker = new Plain(logger, 'worker', ['db']);
  const failing = new Plain(logger, 'failing', ['worker']);
  // Stalls on its rollback stop: no force handler, and a 20 ms graceful timeout.
  Object.assign(worker, { shutdownGracefulTimeoutMS: 20 });
  Object.defineProperty(worker, 'onShutdownForce', { value: undefined });
  worker.stop = () => workerStopGate.promise;
  failing.start = () => {
    throw new Error('failing failed');
  };
  await manager.registerComponent(db);
  await manager.registerComponent(worker);
  await manager.registerComponent(failing);

  try {
    const result = await manager.startAllComponents();
    expect(result.code).toBe('required_component_failed');
    expect(manager.isComponentRunning('worker')).toBe(false);
    expect(manager.isComponentRunning('db')).toBe(false);
    expect(result.startedComponents).toEqual([]);
  } finally {
    workerStopGate.resolve();
    await cleanUp(manager, logger);
  }
});

test('a rollback retries a refused stop when a timed-out dependent start settles during it', async () => {
  const { logger, manager } = setup();
  const db = new Plain(logger, 'db');
  const worker = new Plain(logger, 'worker', ['db']);
  Object.assign(worker, { startupTimeoutMS: 20 });
  // Gives up when its start is aborted at the timeout, as ordinary cancellation does.
  worker.start = async (signal?: AbortSignal): Promise<void> => {
    await new Promise((resolve) => {
      signal?.addEventListener('abort', resolve, { once: true });
    });
    signal?.throwIfAborted();
  };
  await manager.registerComponent(db);
  await manager.registerComponent(worker);

  try {
    const result = await manager.startAllComponents();
    expect(result.code).toBe('required_component_failed');
    expect(manager.isComponentRunning('db')).toBe(false);
    expect(result.startedComponents).toEqual([]);
  } finally {
    await cleanUp(manager, logger);
  }
});

test('a late optional start kept up while the rollback stops its dependent is stopped too', async () => {
  const { logger, manager } = setup();
  const optional = lateOptional(logger, 'optional');
  const dependent = new Plain(logger, 'dependent', ['optional']);
  const failing = gated(logger, 'failing', ['dependent']);
  const dependentStopEntered = deferred();
  const dependentStopGate = deferred();
  dependent.stop = () => {
    dependentStopEntered.resolve();
    return dependentStopGate.promise;
  };
  await manager.registerComponent(optional.component);
  await manager.registerComponent(dependent);
  await manager.registerComponent(failing.component);

  try {
    const startup = manager.startAllComponents();
    await failing.entered.promise;
    failing.gate.reject(new Error('failing failed'));
    await dependentStopEntered.promise;
    // Comes up while the rollback's stop of `dependent` is still running.
    optional.gate.resolve();
    await tick(20);
    dependentStopGate.resolve();
    const result = await startup;
    expect(result.code).toBe('required_component_failed');
    expect(manager.isComponentRunning('optional')).toBe(false);
  } finally {
    dependentStopGate.resolve();
    await cleanUp(manager, logger);
  }
});

test('a rolled-back startup reports a late optional start it could not stop as still started', async () => {
  const { logger, manager } = setup();
  const optional = lateOptional(logger, 'optional');
  const dependent = new Plain(logger, 'dependent', ['optional']);
  const failing = gated(logger, 'failing', ['dependent']);
  Object.assign(dependent, { shutdownGracefulTimeoutMS: 20 });
  let isDependentStuck = true;
  dependent.stop = () =>
    isDependentStuck ? new Promise<void>(() => {}) : Promise.resolve();
  Object.defineProperty(dependent, 'onShutdownForce', { value: undefined });
  await manager.registerComponent(optional.component);
  await manager.registerComponent(dependent);
  await manager.registerComponent(failing.component);

  try {
    const startup = manager.startAllComponents();
    await failing.entered.promise;
    optional.gate.resolve();
    await tick(20);
    failing.gate.reject(new Error('failing failed'));
    const result = await startup;
    expect(result.code).toBe('required_component_failed');
    // `dependent` stalled, so `optional` stays up for it and is reported.
    expect(manager.isComponentRunning('optional')).toBe(true);
    expect(result.startedComponents).toContain('optional');
  } finally {
    isDependentStuck = false;
    await manager.stopAllComponents({ retryStalled: true });
    await logger.close();
  }
});

test.each([
  ['before its dependent comes up', 'before'],
  ['in the same turn as its dependent', 'same-turn'],
  ['after its dependent comes up', 'after'],
] as const)(
  'a late optional start kept up for its dependent leaves signals attached under attachSignalsOnStart (resolved %s)',
  async (_label, timing) => {
    const { logger, manager } = setup({ attachSignalsOnStart: true });
    const signals = fakeSignals(manager);
    const optional = lateOptional(logger, 'optional');
    const dependent = gated(logger, 'dependent', ['optional']);
    await manager.registerComponent(optional.component);
    await manager.registerComponent(dependent.component);

    try {
      const startup = manager.startAllComponents();
      await dependent.entered.promise;
      await tick(30);
      if (timing === 'after') {
        dependent.gate.resolve();
        await tick(20);
      }
      optional.gate.resolve();
      if (timing === 'before') {
        await tick(20);
      }
      dependent.gate.resolve();
      const result = await startup;
      await tick(20);
      expect(result.success).toBe(true);
      expect(manager.isComponentRunning('optional')).toBe(true);
      expect(manager.isComponentRunning('dependent')).toBe(true);
      expect(signals.isAttached()).toBe(true);
    } finally {
      await cleanUp(manager, logger);
    }
  },
);

test('two late optional starts resolving in the same turn leave signals attached under attachSignalsOnStart', async () => {
  const { logger, manager } = setup({ attachSignalsOnStart: true });
  const signals = fakeSignals(manager);
  const first = lateOptional(logger, 'first');
  const second = lateOptional(logger, 'second');
  const consumer = gated(logger, 'consumer', ['first', 'second']);
  await manager.registerComponent(first.component);
  await manager.registerComponent(second.component);
  await manager.registerComponent(consumer.component);

  try {
    const startup = manager.startAllComponents();
    await consumer.entered.promise;
    first.gate.resolve();
    second.gate.resolve();
    await tick(20);
    consumer.gate.resolve();
    expect((await startup).success).toBe(true);
    expect(signals.isAttached()).toBe(true);
  } finally {
    await cleanUp(manager, logger);
  }
});

test('a signal attach that fails for a late optional start kept up fails the startup', async () => {
  const { logger, manager } = setup({ attachSignalsOnStart: true });
  manager.attachSignals = (): never => {
    throw new Error('attach exploded');
  };
  const optional = lateOptional(logger, 'optional');
  const dependent = gated(logger, 'dependent', ['optional']);
  await manager.registerComponent(optional.component);
  await manager.registerComponent(dependent.component);

  try {
    const startup = manager.startAllComponents();
    await dependent.entered.promise;
    optional.gate.resolve();
    await tick(20);
    dependent.gate.resolve();
    const result = await startup;
    expect(result.success).toBe(false);
    expect(result.code).toBe('signal_attach_failed');
    expect(manager.isComponentRunning('dependent')).toBe(false);
    expect(manager.isComponentRunning('optional')).toBe(false);
  } finally {
    await cleanUp(manager, logger);
  }
});

test('a startup rolled back in a follow-up batch stops a late optional start it kept up after its dependent', async () => {
  const { logger, manager } = setup();
  const blocker = gated(logger, 'blocker', []);
  await manager.registerComponent(blocker.component);
  const optional = lateOptional(logger, 'optional');
  const dependent = gated(logger, 'dependent', ['optional']);
  const failing = gated(logger, 'failing', ['dependent']);

  try {
    const startup = manager.startAllComponents();
    await blocker.entered.promise;
    // Registered while the initial batch runs: started by a follow-up batch.
    const registrations = Promise.all([
      manager.registerComponent(optional.component, { autoStart: true }),
      manager.registerComponent(dependent.component, { autoStart: true }),
      manager.registerComponent(failing.component, { autoStart: true }),
    ]);
    blocker.gate.resolve();
    await dependent.entered.promise;
    optional.gate.resolve();
    await tick(20);
    dependent.gate.resolve();
    await failing.entered.promise;
    failing.gate.reject(new Error('failing failed'));
    const result = await startup;
    await registrations;
    expect(result.code).toBe('required_component_failed');
    expect(manager.isComponentRunning('dependent')).toBe(false);
    expect(manager.isComponentRunning('optional')).toBe(false);
  } finally {
    await cleanUp(manager, logger);
  }
});

test('a startup that times out lists a late optional start it kept up as started', async () => {
  const { logger, manager } = setup();
  const optional = lateOptional(logger, 'optional');
  const dependent = gated(logger, 'dependent', ['optional']);
  await manager.registerComponent(optional.component);
  await manager.registerComponent(dependent.component);

  try {
    const startup = manager.startAllComponents({ timeoutMS: testMS(80) });
    await dependent.entered.promise;
    optional.gate.resolve();
    const result = await startup;
    expect(result.code).toBe('startup_timeout');
    expect(manager.isComponentRunning('optional')).toBe(true);
    expect(result.startedComponents).toContain('optional');
  } finally {
    dependent.gate.resolve();
    await cleanUp(manager, logger);
  }
});

test('a dependent failing after a late optional start failed to attach signals is the answer, and the attach failure is logged', async () => {
  const { sink, logger, manager } = setupWithSink();
  manager.attachSignals = (): never => {
    throw new Error('attach exploded');
  };
  const optional = lateOptional(logger, 'optional');
  const dependent = gated(logger, 'dependent', ['optional']);
  await manager.registerComponent(optional.component);
  await manager.registerComponent(dependent.component);

  try {
    const startup = manager.startAllComponents();
    await dependent.entered.promise;
    optional.gate.resolve();
    await tick(20);
    dependent.gate.reject(new Error('dependent failed'));
    const result = await startup;
    expect(result.code).toBe('required_component_failed');
    expect(result.error?.message).toBe('dependent failed');
    expect(hasLoggedAttachFailure(sink, 'attach exploded')).toBe(true);
    expect(manager.isComponentRunning('optional')).toBe(false);
  } finally {
    await cleanUp(manager, logger);
  }
});

test('an optional dependent that fails after a late start failed to attach signals is still recorded as a failed optional start', async () => {
  const { logger, manager } = setup({ attachSignalsOnStart: true });
  manager.attachSignals = (): never => {
    throw new Error('attach exploded');
  };
  const optional = lateOptional(logger, 'optional');
  const dependent = gated(logger, 'dependent', ['optional']);
  Object.defineProperty(dependent.component, 'optional', { value: true });
  await manager.registerComponent(optional.component);
  await manager.registerComponent(dependent.component);
  const optionalFailures: string[] = [];
  manager.on('component:start-failed-optional', (event) => {
    optionalFailures.push((event as { name: string }).name);
  });

  try {
    const startup = manager.startAllComponents();
    await dependent.entered.promise;
    optional.gate.resolve();
    await tick(20);
    dependent.gate.reject(new Error('dependent failed'));
    const result = await startup;
    expect(result.code).toBe('signal_attach_failed');
    expect(
      result.failedOptionalComponents.map((entry) => entry.name),
    ).toContain('dependent');
    expect(optionalFailures).toContain('dependent');
    expect(manager.getComponentStatus('dependent')?.state).toBe('failed');
  } finally {
    await cleanUp(manager, logger);
  }
});

test('a component whose own signal attach failed keeps that failure as the answer when a late start fails to attach during its rollback', async () => {
  const { logger, manager } = setup({ attachSignalsOnStart: true });
  let attachCalls = 0;
  manager.attachSignals = (): never => {
    attachCalls++;
    throw new Error(`attach ${attachCalls} exploded`);
  };
  const optional = lateOptional(logger, 'optional');
  const dependent = gated(logger, 'dependent', ['optional']);
  const stopEntered = deferred<void>();
  const stopGate = deferred<void>();
  let isStopFailing = true;
  dependent.component.stop = async () => {
    if (!isStopFailing) {
      return;
    }
    stopEntered.resolve();
    await stopGate.promise;
    throw new Error('stop failed');
  };
  Object.defineProperty(dependent.component, 'onShutdownForce', {
    value: undefined,
  });
  await manager.registerComponent(optional.component);
  await manager.registerComponent(dependent.component);

  try {
    const startup = manager.startAllComponents();
    await dependent.entered.promise;
    await tick(30);
    dependent.gate.resolve();
    await stopEntered.promise;
    // Comes up while the dependent's own attach rollback is stopping it.
    optional.gate.resolve();
    await tick(20);
    stopGate.resolve();
    const result = await startup;
    expect(result.code).toBe('signal_attach_failed');
    expect(result.error?.message).toBe('attach 1 exploded');
    expect(result.reason).toContain(
      'stopping it again also failed: stop failed',
    );
    expect(manager.getComponentStatus('dependent')?.state).toBe('stalled');
  } finally {
    isStopFailing = false;
    stopGate.resolve();
    await manager.stopAllComponents({ retryStalled: true });
    await logger.close();
  }
});

test('a required failure that happens before a late start fails to attach signals stays the answer when both land in the same turn', async () => {
  const { logger, manager } = setup({ attachSignalsOnStart: true });
  manager.attachSignals = (): never => {
    throw new Error('attach exploded');
  };
  const optional = lateOptional(logger, 'optional');
  const dependent = gated(logger, 'dependent', ['optional']);
  await manager.registerComponent(optional.component);
  await manager.registerComponent(dependent.component);

  try {
    const startup = manager.startAllComponents();
    await dependent.entered.promise;
    await tick(30);
    dependent.gate.reject(new Error('dependent failed'));
    optional.gate.resolve();
    const result = await startup;
    expect(result.code).toBe('required_component_failed');
    expect(result.error?.message).toBe('dependent failed');
  } finally {
    await cleanUp(manager, logger);
  }
});

test('a dependent whose own signal attach fails is the answer over a late start that failed to attach first', async () => {
  const { sink, logger, manager } = setupWithSink();
  let attachCalls = 0;
  manager.attachSignals = (): never => {
    attachCalls++;
    throw new Error(`attach ${attachCalls} exploded`);
  };
  const optional = lateOptional(logger, 'optional');
  const dependent = gated(logger, 'dependent', ['optional']);
  await manager.registerComponent(optional.component);
  await manager.registerComponent(dependent.component);

  try {
    const startup = manager.startAllComponents();
    await dependent.entered.promise;
    optional.gate.resolve();
    await tick(20);
    expect(attachCalls).toBe(1);
    // The late start goes down again before its dependent comes up, so the
    // dependent's start attaches signals for itself, and fails too.
    (
      optional.component as unknown as {
        reportUnexpectedStop: (error?: Error) => boolean;
      }
    ).reportUnexpectedStop(new Error('optional lost'));
    dependent.gate.resolve();
    const result = await startup;
    expect(attachCalls).toBe(2);
    expect(result.code).toBe('signal_attach_failed');
    expect(result.error?.message).toBe('attach 2 exploded');
    expect(hasLoggedAttachFailure(sink, 'attach 1 exploded')).toBe(true);
  } finally {
    await cleanUp(manager, logger);
  }
});

test('a startup that times out after a late optional start failed to attach signals answers startup_timeout with the attach error, and the attach failure is logged', async () => {
  const { sink, logger, manager } = setupWithSink();
  manager.attachSignals = (): never => {
    throw new Error('attach exploded');
  };
  const optional = lateOptional(logger, 'optional');
  const dependent = gated(logger, 'dependent', ['optional']);
  // Only the bulk budget bounds the dependent's start.
  Object.assign(dependent.component, { startupTimeoutMS: 0 });
  await manager.registerComponent(optional.component);
  await manager.registerComponent(dependent.component);

  try {
    const startup = manager.startAllComponents({ timeoutMS: testMS(150) });
    await dependent.entered.promise;
    optional.gate.resolve();
    await tick(20);
    expect(hasLoggedAttachFailure(sink, 'attach exploded')).toBe(true);
    const result = await startup;
    expect(result.code).toBe('startup_timeout');
    expect(result.timedOut).toBe(true);
    expect(result.error?.message).toBe('attach exploded');
    // Its dependent's start is still pending, so the rollback leaves it up.
    expect(result.startedComponents).toContain('optional');
  } finally {
    dependent.gate.resolve();
    await cleanUp(manager, logger);
  }
});

test('a startup whose deadline a listener passes after a late optional start failed to attach signals rolls back and answers startup_timeout', async () => {
  const { logger, manager } = setupWithSink();
  manager.attachSignals = (): never => {
    throw new Error('attach exploded');
  };
  const optional = lateOptional(logger, 'optional');
  const dependent = gated(logger, 'dependent', ['optional']);
  await manager.registerComponent(optional.component);
  await manager.registerComponent(dependent.component);
  manager.on('component:started', ({ name }: { name: string }) => {
    if (name === 'dependent') {
      // Spends the rest of the budget before the startup's timer can fire.
      const until = Date.now() + testMS(150);
      while (Date.now() < until) {
        // busy
      }
    }
  });

  try {
    const startup = manager.startAllComponents({ timeoutMS: testMS(100) });
    await dependent.entered.promise;
    optional.gate.resolve();
    await tick(20);
    dependent.gate.resolve();
    const result = await startup;
    expect(result.code).toBe('startup_timeout');
    expect(result.timedOut).toBe(true);
    expect(result.error?.message).toBe('attach exploded');
    expect(manager.isComponentRunning('optional')).toBe(false);
    expect(manager.isComponentRunning('dependent')).toBe(false);
    expect(result.startedComponents).toEqual([]);
  } finally {
    await cleanUp(manager, logger);
  }
});

test('a late optional start whose cleanup stop is refused stays in a rolled-back startup and attaches signals', async () => {
  const { logger, manager } = setupWithSink();
  let attachCalls = 0;
  manager.attachSignals = (): void => {
    attachCalls++;
  };
  const optional = lateOptional(logger, 'optional');
  const other = gated(logger, 'other', []);
  await manager.registerComponent(optional.component);
  await manager.registerComponent(other.component);

  try {
    const startup = manager.startAllComponents();
    await other.entered.promise;
    // Its stop is refused as invalid configuration, so cleanup leaves it running.
    Object.defineProperty(optional.component, 'shutdownGracefulTimeoutMS', {
      value: NaN,
      configurable: true,
    });
    optional.gate.resolve();
    await tick(20);
    expect(manager.isComponentRunning('optional')).toBe(true);
    expect(attachCalls).toBe(1);
    other.gate.reject(new Error('other failed'));
    const result = await startup;
    expect(result.code).toBe('required_component_failed');
    // The rollback's stop is refused too, so the result lists it as still up.
    expect(result.startedComponents).toEqual(['optional']);
  } finally {
    other.gate.resolve();
    Object.defineProperty(optional.component, 'shutdownGracefulTimeoutMS', {
      value: 1000,
    });
    await cleanUp(manager, logger);
  }
});

test('a late optional start whose cleanup stop leaves it stalled attaches signals', async () => {
  const { logger, manager } = setupWithSink();
  let attachCalls = 0;
  manager.attachSignals = (): void => {
    attachCalls++;
  };
  const optional = lateOptional(logger, 'optional');
  Object.assign(optional.component, {
    stop: () => Promise.reject(new Error('stop exploded')),
    onShutdownForce: undefined,
  });
  const other = gated(logger, 'other', []);
  await manager.registerComponent(optional.component);
  await manager.registerComponent(other.component);

  try {
    const startup = manager.startAllComponents();
    await other.entered.promise;
    optional.gate.resolve();
    await tick(20);
    expect(manager.getStalledComponents().map(({ name }) => name)).toEqual([
      'optional',
    ]);
    expect(attachCalls).toBe(1);
    other.gate.resolve();
    await startup;
  } finally {
    other.gate.resolve();
    await logger.close();
  }
});

test('a required stop reported by the timeout log after a late start failed to attach signals is the answer', async () => {
  const reported: { component?: Plain } = {};
  // Reports the dependent down from the startup's own timeout log.
  class ReportingSink extends ArraySink {
    public override write(entry: Parameters<ArraySink['write']>[0]): void {
      if (entry.message.startsWith('Startup timeout exceeded')) {
        (
          reported.component as unknown as {
            reportUnexpectedStop: (error?: Error) => boolean;
          }
        ).reportUnexpectedStop(new Error('dependent went down'));
      }
      super.write(entry);
    }
  }
  const logger = new Logger({
    sinks: [new ReportingSink()],
    callProcessExit: false,
  });
  const manager = new LifecycleManager({
    logger,
    shutdownWarningTimeoutMS: -1,
    attachSignalsOnStart: true,
  });
  manager.attachSignals = (): never => {
    throw new Error('attach exploded');
  };
  const optional = lateOptional(logger, 'optional');
  const dependent = gated(logger, 'dependent', ['optional']);
  reported.component = dependent.component;
  await manager.registerComponent(optional.component);
  await manager.registerComponent(dependent.component);
  manager.on('component:started', ({ name }: { name: string }) => {
    if (name === 'dependent') {
      // Spends the rest of the budget before the startup's timer can fire.
      const until = Date.now() + testMS(150);
      while (Date.now() < until) {
        // busy
      }
    }
  });

  try {
    const startup = manager.startAllComponents({ timeoutMS: testMS(100) });
    await dependent.entered.promise;
    optional.gate.resolve();
    await tick(20);
    dependent.gate.resolve();
    const result = await startup;
    expect(result.code).toBe('component_unexpected_stop');
    expect(result.error?.message).toBe('dependent went down');
  } finally {
    await cleanUp(manager, logger);
  }
});

test('a startup whose reconciliation spends the budget after a late start failed to attach signals answers startup_timeout', async () => {
  const { logger, manager } = setupWithSink();
  // Only the late start's attach fails: the first start's attaches fine.
  let attachCalls = 0;
  manager.attachSignals = (): void => {
    attachCalls++;
    if (attachCalls === 2) {
      throw new Error('attach exploded');
    }
  };
  const flaky = new Plain(logger, 'flaky');
  // Read when the startup reconciles the stop it reports: past the budget by then.
  let isSlowOnce = false;
  Object.defineProperty(flaky, 'optional', {
    get: () => {
      if (isSlowOnce) {
        isSlowOnce = false;
        const until = Date.now() + testMS(150);
        while (Date.now() < until) {
          // busy
        }
      }
      return true;
    },
  });
  const optional = lateOptional(logger, 'optional');
  const dependent = gated(logger, 'dependent', ['optional']);
  await manager.registerComponent(flaky);
  await manager.registerComponent(optional.component);
  await manager.registerComponent(dependent.component);

  try {
    const startup = manager.startAllComponents({ timeoutMS: testMS(100) });
    await dependent.entered.promise;
    // Down before the late start comes up, so that start is the first one up again.
    isSlowOnce = true;
    (
      flaky as unknown as { reportUnexpectedStop: () => boolean }
    ).reportUnexpectedStop();
    optional.gate.resolve();
    await tick(20);
    dependent.gate.resolve();
    const result = await startup;
    expect(result.code).toBe('startup_timeout');
    expect(result.timedOut).toBe(true);
    expect(result.error?.message).toBe('attach exploded');
  } finally {
    await cleanUp(manager, logger);
  }
});

test('a partial_state startup names a late start failed signal attach in its answer', async () => {
  const { logger, manager } = setupWithSink();
  // Only the late start's attach fails: the first start's attaches fine.
  let attachCalls = 0;
  manager.attachSignals = (): void => {
    attachCalls++;
    if (attachCalls === 2) {
      throw new Error('attach exploded');
    }
  };
  const base = new Plain(logger, 'base');
  const restartGate = deferred();
  let baseStarts = 0;
  base.start = async (): Promise<void> => {
    baseStarts++;
    if (baseStarts > 1) {
      await restartGate.promise;
    }
  };
  const optional = lateOptional(logger, 'optional');
  const dependent = gated(logger, 'dependent', ['optional']);
  await manager.registerComponent(base);
  await manager.registerComponent(optional.component);
  await manager.registerComponent(dependent.component);
  let restart: Promise<unknown> | undefined;
  manager.on('component:unexpected-stop', ({ name }: { name: string }) => {
    if (name === 'base') {
      restart = manager.startComponent('base', {
        allowDuringBulkStartup: true,
      });
    }
  });

  try {
    const startup = manager.startAllComponents();
    await dependent.entered.promise;
    // Down and restarting independently, so the late start is the first one up.
    (
      base as unknown as { reportUnexpectedStop: () => boolean }
    ).reportUnexpectedStop();
    optional.gate.resolve();
    await tick(20);
    dependent.gate.resolve();
    const result = await startup;
    expect(result.code).toBe('partial_state');
    expect(result.reason).toContain(
      'could not attach process signals: attach exploded',
    );
    expect(result.error?.message).toBe('attach exploded');
  } finally {
    restartGate.resolve();
    await restart;
    await cleanUp(manager, logger);
  }
});
