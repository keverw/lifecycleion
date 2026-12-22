// Edge cases of stopComponent() and the shutdown pass: force phases, stalls, haltOnStall, and starts the pass meets.
import { describe, test, expect } from 'bun:test';
import { sleep } from '../sleep';
import { Logger } from '../logger';
import { ArraySink } from '../logger/sinks/array';
import { LifecycleManager } from './lifecycle-manager';
import {
  claimReports,
  coreOf,
  deferred,
  hasReport,
  Plain,
  sendSignal,
  seedRegistry,
  setup,
  Stalls,
  failStatusReadOnce,
} from './test-helpers';
import { waitFor } from './test-components';
import type {
  ComponentStatus,
  StopAllOptions,
  ComponentStallInfo,
} from './types';
import { LIFECYCLE_MANAGER_MESSAGE_FORCE_SHUTDOWN_TIMED_OUT } from './constants';
import { BaseComponent } from './base-component';
import { ForceShutdownSupersededError } from './errors';

// A stop that settles only when the test says so, and a force handler that never does,
// both past short deadlines - so every stop of it stalls until the original stop ends.
class SlowStop extends BaseComponent {
  public readonly stopGate = deferred();
  public forceCalls = 0;

  constructor(logger: Logger) {
    super(logger, { name: 'slow' });
    Object.defineProperty(this, 'shutdownGracefulTimeoutMS', { value: 20 });
    Object.defineProperty(this, 'shutdownForceTimeoutMS', { value: 20 });
  }

  public async start(): Promise<void> {}

  public stop(): Promise<void> {
    return this.stopGate.promise;
  }

  public onShutdownForce(): Promise<void> {
    this.forceCalls++;
    return new Promise(() => {});
  }
}

// Makes the first status read of a component already recorded as stopped throw, as an
// overridden `getComponentStatus()` might. Returns the original, for the test's own reads.
function failFirstStoppedStatusRead(
  manager: LifecycleManager,
  failure: Error,
): (name: string) => ReturnType<LifecycleManager['getComponentStatus']> {
  const status = manager.getComponentStatus.bind(manager);
  let hasThrown = false;
  manager.getComponentStatus = (name) => {
    if (!hasThrown && status(name)?.state === 'stopped') {
      hasThrown = true;
      throw failure;
    }
    return status(name);
  };
  return status;
}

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

class Counted extends Plain {
  public starts = 0;
  public stops = 0;
  public override start(): Promise<void> {
    this.starts++;
    return Promise.resolve();
  }
  public override stop(): Promise<void> {
    this.stops++;
    return Promise.resolve();
  }
}

// A stall the pass leaves as it found it - no force handler to retry, or not retried -
// keeps its dependencies up under `haltOnStall`, while unrelated components are stopped.
async function setupHeldStall(): Promise<
  ReturnType<typeof setup> & { cleanup: () => Promise<void> }
> {
  const context = setup();
  const { logger, manager } = context;
  const db = new Plain(logger, 'db');
  const unrelated = new Plain(logger, 'unrelated');
  const x = new Plain(logger, 'x', ['db']);
  x.stop = () => Promise.reject(new Error('stop failed'));
  Object.defineProperty(x, 'onShutdownForce', {
    value: undefined,
    writable: true,
  });
  await manager.registerComponent(db);
  await manager.registerComponent(unrelated);
  await manager.registerComponent(x);
  await manager.startAllComponents();
  await manager.stopComponent('x');
  expect(manager.getComponentStatus('x')?.state).toBe('stalled');
  return {
    ...context,
    cleanup: async () => {
      await manager.unregisterComponent('x', { forceStop: true });
      await manager.stopAllComponents();
      await logger.close();
    },
  };
}

test('a component a late-startup cleanup stopped mid-pass does not halt the pass', async () => {
  const { logger, manager } = setup({ shutdownWarningTimeoutMS: 500 });
  const stopGate = deferred();
  const d = new Plain(logger, 'd');
  let dStopCalls = 0;
  d.stop = (): Promise<void> => {
    dStopCalls++;
    return Promise.resolve();
  };
  (
    d as unknown as { onShutdownWarning: () => Promise<void> }
  ).onShutdownWarning = async (): Promise<void> => {
    stopGate.resolve();
    await sleep(10);
  };
  const x = new Plain(logger, 'x', ['d']);
  Object.assign(x, { optional: true, startupTimeoutMS: 20 });
  x.start = (): Promise<void> => sleep(40);
  x.stop = (): Promise<void> => stopGate.promise;
  await manager.registerComponent(d);
  await manager.registerComponent(x);

  const startup = await manager.startAllComponents();
  expect(startup.success).toBe(true);

  // `x` finishes starting late and its cleanup stop is in flight.
  await sleep(40);
  expect(manager.getComponentStatus('x')?.state).toBe('stopping');

  const result = await manager.stopAllComponents();

  expect(dStopCalls).toBe(1);
  expect(result.success).toBe(true);
});

test('a stop released by its own abort listener succeeds rather than stalling', async () => {
  const { logger, manager } = setup();
  const stopGate = deferred();
  const a = new Plain(logger, 'a');
  a.stop = async (signal?: AbortSignal): Promise<void> => {
    signal?.addEventListener('abort', () => {
      stopGate.resolve();
    });
    await stopGate.promise;
  };
  (a as unknown as { onShutdownForce: undefined }).onShutdownForce = undefined;
  await manager.registerComponent(a);
  await manager.startComponent('a');

  const result = await manager.stopComponent('a', { timeout: 10 });

  // `stop()` did finish, as the timeout fired: a stop that succeeded, not a stall.
  expect(result.success).toBe(true);
  await sleep(10);

  expect(manager.getStalledComponentNames()).toEqual([]);
  expect(manager.getComponentStatus('a')?.state).toBe('stopped');
});

test('a force retry still running is not started again by the next pass', async () => {
  const { logger, manager } = setup();
  const forceGate = deferred();
  const a = new Stalls(logger, 'a');
  (a as unknown as { onShutdownForce: () => Promise<void> }).onShutdownForce =
    (): Promise<void> => {
      a.forceCalls++;
      if (a.forceCalls === 1) {
        return Promise.reject(new Error('force failed'));
      }
      return forceGate.promise;
    };
  await manager.registerComponent(a);
  await manager.startComponent('a');

  const { release } = claimReports();

  try {
    await manager.stopComponent('a');
    expect(manager.getComponentStatus('a')?.state).toBe('stalled');

    // The retry's `onShutdownForce()` hangs past the pass timeout.
    const first = await manager.stopAllComponents({ timeoutMS: 20 });
    expect(first.timedOut).toBe(true);

    await manager.stopAllComponents({ timeoutMS: 20 });
    expect(a.forceCalls).toBe(2);
  } finally {
    forceGate.resolve();
    await sleep(10);
    release();
  }
});

test('a haltOnStall break names the stalled component as well as the ones it skipped', async () => {
  const { logger, manager } = setup();
  await manager.registerComponent(new Plain(logger, 'db'));
  await manager.registerComponent(new Stalls(logger, 'api', ['db']));
  await manager.startAllComponents();

  const { release } = claimReports();
  let result;

  try {
    result = await manager.stopAllComponents();
  } finally {
    release();
  }

  expect(result.success).toBe(false);
  expect(result.reason).toBe('Stalled: api; Not attempted: db');
});

test('a shutdown started from a component:starting listener stops the component once it is up', async () => {
  const { logger, manager } = setup();
  const a = new Plain(logger, 'a');
  // Still starting when the pass - with nothing running to stop - has ended.
  a.start = (): Promise<void> => sleep(20);
  await manager.registerComponent(a);

  const passes: Promise<unknown>[] = [];
  manager.once('component:starting', () => {
    passes.push(manager.stopAllComponents());
  });

  await manager.startComponent('a');
  await Promise.all(passes);
  await sleep(10);

  expect(manager.isComponentRunning('a')).toBe(false);
});

test('force getters are not read for a component without a force handler', async () => {
  const { logger, manager } = setup();
  const a = new Plain(logger, 'a');
  a.stop = (): Promise<void> => Promise.reject(new Error('stop failed'));
  (a as unknown as { onShutdownForce: undefined }).onShutdownForce = undefined;
  Object.defineProperty(a, 'shutdownForceTimeoutMS', {
    get: (): never => {
      throw new Error('getter exploded');
    },
  });
  await manager.registerComponent(a);
  await manager.startComponent('a');

  let forceEvents = 0;
  manager.on('component:shutdown-force', () => {
    forceEvents++;
  });

  const { release } = claimReports();
  let result;

  try {
    result = await manager.stopComponent('a');
  } finally {
    release();
  }

  expect(result.success).toBe(false);
  expect(result.reason).toBe('stop failed');
  expect(forceEvents).toBe(1);
  expect(manager.getComponentStatus('a')?.state).toBe('stalled');
});

test('a throwing onShutdownWarning getter does not abort the shutdown pass', async () => {
  const { logger, manager } = setup({ shutdownWarningTimeoutMS: 50 });
  const hostile = new Plain(logger, 'hostile');
  Object.defineProperty(hostile, 'onShutdownWarning', {
    get: (): never => {
      throw new Error('getter exploded');
    },
  });
  await manager.registerComponent(new Plain(logger, 'a'));
  await manager.registerComponent(hostile);
  await manager.startAllComponents();

  const { reports, release } = claimReports();
  let result;

  try {
    result = await manager.stopAllComponents();
  } finally {
    release();
  }

  expect(result.success).toBe(true);
  expect(manager.getRunningComponentNames()).toEqual([]);
  expect(reports).toHaveLength(1);
});

test('an onShutdownForce rejection carrying the timeout text is not a timeout', async () => {
  const { logger, manager } = setup();
  const a = new Plain(logger, 'a');
  a.stop = (): Promise<void> => Promise.reject(new Error('stop failed'));
  (a as unknown as { onShutdownForce: () => Promise<void> }).onShutdownForce =
    (): Promise<void> =>
      Promise.reject(
        new Error(LIFECYCLE_MANAGER_MESSAGE_FORCE_SHUTDOWN_TIMED_OUT),
      );
  await manager.registerComponent(a);
  await manager.startComponent('a');

  let forceTimeoutEvents = 0;
  manager.on('component:shutdown-force-timeout', () => {
    forceTimeoutEvents++;
  });

  const { release } = claimReports();
  let result;

  try {
    result = await manager.stopComponent('a');
  } finally {
    release();
  }

  expect(result.code).toBe('error');
  expect(manager.getStalledComponents()[0]?.reason).toBe('error');
  expect(forceTimeoutEvents).toBe(0);
});

test('a start or stop releases its claim once it settles, crash paths included', async () => {
  const { logger, manager } = setup();
  await manager.registerComponent(new Plain(logger, 'a'));
  const internals = manager as unknown as {
    state: { componentClaims: Map<string, unknown> };
  };
  const componentStop = coreOf(manager).componentStop as unknown as {
    issueStopAttemptToken: () => string;
  };

  await manager.startComponent('a');
  expect(internals.state.componentClaims.size).toBe(0);

  // A step that runs once the stop has claimed the component.
  componentStop.issueStopAttemptToken = (): never => {
    throw new Error('step exploded');
  };

  const { release } = claimReports();

  try {
    const stop = await manager.stopComponent('a');
    expect(stop.code).toBe('operation_crashed');
  } finally {
    release();
  }

  expect(internals.state.componentClaims.size).toBe(0);
});

test('a getDependencies() that throws while protecting a component in flight does not abort the pass', async () => {
  const { logger, manager } = setup({ shutdownWarningTimeoutMS: 50 });
  let isBroken = false;
  const db = new Plain(logger, 'db');
  // Ordering is done by the time the warning phase runs; break the read after it.
  (db as unknown as { onShutdownWarning: () => void }).onShutdownWarning =
    (): void => {
      isBroken = true;
    };
  const stopGate = deferred();
  const api = new Plain(logger, 'api', ['db']);
  api.stop = (): Promise<void> => stopGate.promise;
  const realGetDependencies = api.getDependencies.bind(api);
  api.getDependencies = (): string[] => {
    if (isBroken) {
      throw new Error('getDependencies exploded');
    }
    return realGetDependencies();
  };
  await manager.registerComponent(db);
  await manager.registerComponent(api);
  await manager.startAllComponents();

  // A concurrent stop owns `api`, so the pass protects its dependencies: it reads them
  // when it reaches `db`, which the default `haltOnStall` break would never get to.
  const apiStop = manager.stopComponent('api');

  const { reports, release } = claimReports();
  let result;

  // The pass waits for that stop, so it is let go once the loop has read them.
  const shutdown = manager.stopAllComponents({ haltOnStall: false });
  try {
    await waitFor(() => hasReport(reports, 'shutdown dependencies of api'));
    stopGate.resolve();
    result = await shutdown;
  } finally {
    stopGate.resolve();
    await apiStop;
    release();
  }

  expect(result.code).not.toBe('operation_crashed');
  expect(hasReport(reports, 'shutdown dependencies of api')).toBe(true);
});

test('a stop that settles right as it stalls does not halt the pass', async () => {
  const { logger, manager } = setup();
  const x = new Plain(logger, 'x');
  const stopGate = deferred();
  x.stop = async (signal?: AbortSignal): Promise<void> => {
    signal?.addEventListener('abort', () => {
      stopGate.resolve();
    });
    await stopGate.promise;
  };
  (x as unknown as { onShutdownForce: undefined }).onShutdownForce = undefined;
  Object.assign(x, { shutdownGracefulTimeoutMS: 10 });
  const a = new Plain(logger, 'a');
  let aStopCalls = 0;
  a.stop = (): Promise<void> => {
    aStopCalls++;
    return Promise.resolve();
  };
  await manager.registerComponent(a);
  await manager.registerComponent(new Plain(logger, 'x-dependent-free'));
  await manager.registerComponent(x);
  await manager.startAllComponents();

  const result = await manager.stopAllComponents();

  expect(aStopCalls).toBe(1);
  expect(result.success).toBe(true);
  expect(manager.getComponentStatus('x')?.state).toBe('stopped');
});

test('a graceful stop released by its abort listener skips a hanging force phase', async () => {
  const { logger, manager } = setup();
  const stopGate = deferred();
  const a = new Plain(logger, 'a');
  a.stop = async (signal?: AbortSignal): Promise<void> => {
    signal?.addEventListener('abort', () => {
      stopGate.resolve();
    });
    await stopGate.promise;
  };
  (a as unknown as { onShutdownForce: () => Promise<void> }).onShutdownForce =
    (): Promise<void> => new Promise<void>(() => {});
  await manager.registerComponent(a);
  await manager.startComponent('a');

  const startedAt = Date.now();
  const result = await manager.stopComponent('a', { timeout: 10 });

  expect(result.success).toBe(true);
  expect(Date.now() - startedAt).toBeLessThan(500);
});

test('a force handler is called as read, not read a second time', async () => {
  const { logger, manager } = setup();
  const a = new Plain(logger, 'a');
  a.stop = (): Promise<void> => Promise.reject(new Error('stop failed'));
  let reads = 0;
  let forceCalls = 0;
  Object.defineProperty(a, 'onShutdownForce', {
    get: (): (() => void) | undefined => {
      reads++;
      return reads === 1
        ? (): void => {
            forceCalls++;
          }
        : undefined;
    },
  });
  await manager.registerComponent(a);
  await manager.startComponent('a');

  const { release } = claimReports();

  try {
    const result = await manager.stopComponent('a');
    expect(result.success).toBe(true);
  } finally {
    release();
  }

  expect(forceCalls).toBe(1);
});

test('a settlement left from an earlier stop does not end a later stall as stopped', async () => {
  const { logger, manager } = setup();
  const a = new Plain(logger, 'a');
  let stopCalls = 0;
  let release: (() => void) | null = null;
  a.stop = async (signal?: AbortSignal): Promise<void> => {
    stopCalls++;
    signal?.addEventListener('abort', () => {
      release?.();
    });
    await new Promise<void>((resolve) => {
      release = resolve;
    });
  };
  (a as unknown as { onShutdownForce: undefined }).onShutdownForce = undefined;
  await manager.registerComponent(a);
  await manager.startComponent('a');

  // Settled by its own abort listener: succeeds, leaving nothing behind.
  expect((await manager.stopComponent('a', { timeout: 10 })).success).toBe(
    true,
  );

  await manager.startComponent('a');

  // No force handler, so an immediate force stalls - `stop()` never runs.
  const { release: releaseReports } = claimReports();

  try {
    const forced = await manager.stopComponent('a', { forceImmediate: true });
    expect(forced.success).toBe(false);
  } finally {
    releaseReports();
  }

  expect(stopCalls).toBe(1);
  expect(manager.getComponentStatus('a')?.state).toBe('stalled');
});

test('a force retry released by its own abort listener stops rather than staying stalled', async () => {
  const { logger, manager } = setup();
  const a = new Plain(logger, 'a');
  a.stop = (): Promise<void> => Promise.reject(new Error('stop failed'));
  let forceCalls = 0;
  let releaseForce: (() => void) | null = null;
  (
    a as unknown as {
      onShutdownForce: (signal: AbortSignal) => Promise<void>;
    }
  ).onShutdownForce = async (signal: AbortSignal): Promise<void> => {
    forceCalls++;
    if (forceCalls === 1) {
      throw new Error('force failed');
    }
    signal.addEventListener('abort', () => {
      releaseForce?.();
    });
    await new Promise<void>((resolve) => {
      releaseForce = resolve;
    });
  };
  Object.assign(a, { shutdownForceTimeoutMS: 10 });
  await manager.registerComponent(a);
  await manager.startComponent('a');

  const { release } = claimReports();

  try {
    await manager.stopComponent('a');
    expect(manager.getComponentStatus('a')?.state).toBe('stalled');

    await manager.stopAllComponents();
    await sleep(10);
  } finally {
    release();
  }

  expect(forceCalls).toBe(2);
  expect(manager.getComponentStatus('a')?.state).toBe('stopped');
  expect(manager.getStalledComponentNames()).toEqual([]);
});

test('a start that lands mid-pass and stalls stopping fails the pass', async () => {
  const { logger, manager } = setup();
  const aStopGate = deferred();
  const a = new Plain(logger, 'a');
  a.stop = (): Promise<void> => aStopGate.promise;
  const x = new Plain(logger, 'x');
  x.start = (): Promise<void> => sleep(5);
  x.stop = (): Promise<void> => Promise.reject(new Error('stop failed'));
  (x as unknown as { onShutdownForce: undefined }).onShutdownForce = undefined;
  await manager.registerComponent(a);
  await manager.registerComponent(x);
  await manager.startComponent('a');

  const { release } = claimReports();
  let result;

  try {
    const xStart = manager.startComponent('x');
    const pass = manager.stopAllComponents();
    await sleep(20);
    aStopGate.resolve();
    result = await pass;
    await xStart;
  } finally {
    release();
  }

  expect(manager.getStalledComponentNames()).toEqual(['x']);
  expect(result.success).toBe(false);
  expect(result.stalledComponents.map((stall) => stall.name)).toEqual(['x']);
});

test('a force retry is not run over an in-flight forceStalled start', async () => {
  const { logger, manager } = setup();
  const x = new Stalls(logger, 'x');
  await manager.registerComponent(x);
  await manager.startComponent('x');

  const { release } = claimReports();

  try {
    await manager.stopComponent('x');
    expect(manager.getComponentStatus('x')?.state).toBe('stalled');
    const forceCallsAfterStall = x.forceCalls;

    // A forced restart whose `start()` is slow.
    let stopCalls = 0;
    x.start = (): Promise<void> => sleep(20);
    x.stop = (): Promise<void> => {
      stopCalls++;
      return Promise.resolve();
    };
    const forcedStart = manager.startComponent('x', { forceStalled: true });
    await sleep(1);

    await manager.stopAllComponents();
    await forcedStart;
    await sleep(10);

    // The pass did not force it mid-start; the start path stopped it once it was up.
    expect(x.forceCalls).toBe(forceCallsAfterStall);
    expect(stopCalls).toBe(1);
    expect(manager.isComponentRunning('x')).toBe(false);
  } finally {
    release();
  }
});

test('a stall that clears mid-pass does not halt the loop', async () => {
  const { logger, manager } = setup({
    shutdownOptions: { retryStalled: true },
  });
  const oldStop = deferred();
  const a = new Plain(logger, 'a');
  let aStopCalls = 0;
  a.stop = (): Promise<void> => {
    aStopCalls++;
    return Promise.resolve();
  };
  const x = new Plain(logger, 'x');
  x.stop = (): Promise<void> => oldStop.promise;
  (x as unknown as { onShutdownForce: undefined }).onShutdownForce = undefined;
  const b = new Plain(logger, 'b');
  // `x`'s old stop settles while the pass is stopping `b`.
  b.stop = async (): Promise<void> => {
    oldStop.resolve();
    await sleep(5);
  };
  await manager.registerComponent(a);
  await manager.registerComponent(x);
  await manager.registerComponent(b);
  await manager.startAllComponents();

  const { release } = claimReports();
  let result;

  try {
    await manager.stopComponent('x', { timeout: 10 });
    x.start = (): Promise<void> => Promise.reject(new Error('no'));
    await manager.startComponent('x', { forceStalled: true });
    expect(manager.getStalledComponentNames()).toEqual(['x']);

    result = await manager.stopAllComponents();
  } finally {
    release();
  }

  expect(aStopCalls).toBe(1);
  expect(result.success).toBe(true);
});

test('a forceImmediate stop whose force getter throws keeps the unexpected-stop handler', async () => {
  const { logger, manager } = setup();

  class Reporter extends Plain {
    public crash(): boolean {
      return this.reportUnexpectedStop(new Error('crashed'));
    }
  }

  const a = new Reporter(logger, 'a');
  Object.defineProperty(a, 'shutdownForceTimeoutMS', {
    get: (): never => {
      throw new Error('getter exploded');
    },
  });
  await manager.registerComponent(a);
  await manager.startComponent('a');

  const { release } = claimReports();

  try {
    const stop = await manager.stopComponent('a', { forceImmediate: true });
    expect(stop.code).toBe('operation_crashed');
  } finally {
    release();
  }

  expect(manager.getComponentStatus('a')?.state).toBe('running');
  expect(a.crash()).toBe(true);
  expect(manager.isComponentRunning('a')).toBe(false);
});

test('a component another stop owned that ended outside stopped still settles the pass', async () => {
  const { logger, manager } = setup({
    shutdownOptions: { haltOnStall: false },
  });
  const xStopGate = deferred();
  const x = new Plain(logger, 'x');
  Object.assign(x, { optional: true, startupTimeoutMS: 20 });
  x.start = (): Promise<void> => sleep(40);
  x.stop = (): Promise<void> => xStopGate.promise;
  const slow = new Plain(logger, 'slow');
  // `x`'s cleanup stop finishes while the pass is stopping `slow`.
  slow.stop = async (): Promise<void> => {
    xStopGate.resolve();
    await sleep(20);
  };
  await manager.registerComponent(slow);
  await manager.registerComponent(x);
  await manager.startAllComponents();

  await sleep(40);
  expect(manager.getComponentStatus('x')?.state).toBe('stopping');

  const result = await manager.stopAllComponents();

  // Back to `failed` - what the timed-out optional start left - not `stopped`.
  expect(manager.getComponentStatus('x')?.state).toBe('failed');
  expect(result.success).toBe(true);
});

test('a stop that settles just after its timeout is recorded as a late stop, not a permanent stall', async () => {
  const { logger, manager } = setup();
  const a = new Plain(logger, 'a');
  let release: (() => void) | null = null;
  a.stop = (signal?: AbortSignal): Promise<void> => {
    // Released on a later timer than the timeout's own rejection.
    signal?.addEventListener('abort', () => {
      setTimeout(() => release?.(), 1);
    });
    return new Promise<void>((resolve) => {
      release = resolve;
    });
  };
  (a as unknown as { onShutdownForce: undefined }).onShutdownForce = undefined;
  await manager.registerComponent(a);
  await manager.startComponent('a');

  await manager.stopComponent('a', { timeout: 10 });
  await sleep(20);

  expect(manager.getStalledComponentNames()).toEqual([]);
  expect(manager.getComponentStatus('a')?.state).toBe('stopped');
});

test('a stalled retry decides its token bump from the same read it calls', async () => {
  const { logger, manager } = setup();
  const a = new Plain(logger, 'a');
  const stopGate = deferred();
  a.stop = (): Promise<void> => stopGate.promise;
  (a as unknown as { onShutdownForce: undefined }).onShutdownForce = undefined;
  await manager.registerComponent(a);
  await manager.startComponent('a');

  const { release } = claimReports();

  try {
    await manager.stopComponent('a', { timeout: 10 });
    expect(manager.getComponentStatus('a')?.state).toBe('stalled');

    // A truthy non-function: no handler will run, so the retry must not bump the
    // token and orphan the floating `stop()`.
    (a as unknown as { onShutdownForce: unknown }).onShutdownForce = 'yes';
    await manager.stopAllComponents();

    stopGate.resolve();
    await sleep(10);
  } finally {
    release();
  }

  // The floating stop still cleared the stall.
  expect(manager.getStalledComponentNames()).toEqual([]);
  expect(manager.getComponentStatus('a')?.state).toBe('stopped');
});

test('a throwing _clearUnexpectedStopHandler does not derail a stop', async () => {
  const { logger, manager } = setup();
  const a = new Plain(logger, 'a');
  await manager.registerComponent(a);
  await manager.startComponent('a');
  a._clearUnexpectedStopHandler = (): never => {
    throw new Error('hook exploded');
  };

  const { release } = claimReports();
  let stop;

  try {
    stop = await manager.stopComponent('a');
  } finally {
    release();
  }

  expect(stop.success).toBe(true);
  expect(manager.getComponentStatus('a')?.state).toBe('stopped');
});

test('an unexpected stop during a forced start keeps the old stall retryable', async () => {
  const { logger, manager } = setup();
  const oldStop = deferred();
  const startGate = deferred();
  const a = new Plain(logger, 'a');
  let stops = 0;
  a.stop = (): Promise<void> => {
    stops++;
    return stops === 1 ? oldStop.promise : Promise.resolve();
  };
  (a as unknown as { onShutdownForce: undefined }).onShutdownForce = undefined;
  await manager.registerComponent(a);
  await manager.startComponent('a');
  await manager.stopComponent('a', { timeout: 5 });
  expect(manager.getComponentStatus('a')?.state).toBe('stalled');

  a.start = (): Promise<void> => startGate.promise;
  const forced = manager.startComponent('a', { forceStalled: true });
  await sleep(1);
  (
    a as unknown as { reportUnexpectedStop: () => boolean }
  ).reportUnexpectedStop();
  startGate.resolve();

  const result = await forced;
  expect(result.code).toBe('component_unexpected_stop');
  expect(manager.getComponentStatus('a')?.state).toBe('stalled');
  expect(manager.getStalledComponentNames()).toEqual(['a']);

  // The old stop finishing still resolves the stall as a late completion.
  const resolved: string[] = [];
  manager.on('component:stalled-resolved', (data: { name: string }) => {
    resolved.push(data.name);
  });
  oldStop.resolve();
  await sleep(5);
  expect(resolved).toEqual(['a']);
  expect(manager.getComponentStatus('a')?.state).toBe('stopped');
  expect(manager.getStalledComponentNames()).toEqual([]);
  await logger.close();
});

test('a forced start that reports an unexpected stop and then times out is left to late cleanup', async () => {
  const { logger, manager } = setup();
  const oldStop = deferred();
  const startGate = deferred();
  const a = new Plain(logger, 'a');
  let stops = 0;
  a.stop = (): Promise<void> => {
    stops++;
    return stops === 1 ? oldStop.promise : Promise.resolve();
  };
  (a as unknown as { onShutdownForce: undefined }).onShutdownForce = undefined;
  await manager.registerComponent(a);
  await manager.startComponent('a');
  await manager.stopComponent('a', { timeout: 5 });

  a.start = (): Promise<void> => startGate.promise;
  (a as unknown as { startupTimeoutMS: number }).startupTimeoutMS = 30;
  const forced = manager.startComponent('a', { forceStalled: true });
  await sleep(1);
  (
    a as unknown as { reportUnexpectedStop: () => boolean }
  ).reportUnexpectedStop();
  expect((await forced).code).toBe('component_unexpected_stop');

  startGate.resolve();
  await sleep(20);
  expect(manager.getComponentStatus('a')?.state).toBe('stopped');
  expect(manager.getStartTimedOutComponentNames()).toEqual([]);
  expect(manager.getStalledComponentNames()).toEqual([]);
  oldStop.resolve();
  await logger.close();
});

test('a forced start that reports an unexpected stop and times out while owning its late cleanup keeps its stall', async () => {
  const { logger, manager } = setup();
  const oldStop = deferred();
  const startGate = deferred();
  const a = new Plain(logger, 'a');
  let stops = 0;
  a.stop = (): Promise<void> => {
    stops++;
    return stops === 1 ? oldStop.promise : Promise.resolve();
  };
  (a as unknown as { onShutdownForce: undefined }).onShutdownForce = undefined;
  await manager.registerComponent(a);
  await manager.startComponent('a');
  await manager.stopComponent('a', { timeout: 5 });

  // No late cleanup: outside a bulk deadline, the component owns its late start.
  a.start = (): Promise<void> => startGate.promise;
  Object.defineProperty(a, 'ownsLateStartCleanup', { value: true });
  (a as unknown as { startupTimeoutMS: number }).startupTimeoutMS = 30;
  const forced = manager.startComponent('a', { forceStalled: true });
  await sleep(1);
  (
    a as unknown as { reportUnexpectedStop: () => boolean }
  ).reportUnexpectedStop();
  expect((await forced).code).toBe('component_unexpected_stop');
  startGate.resolve();
  await sleep(5);
  expect(manager.getComponentStatus('a')?.state).toBe('stalled');
  expect(manager.getStalledComponentNames()).toEqual(['a']);

  const resolved: string[] = [];
  manager.on('component:stalled-resolved', (data: { name: string }) => {
    resolved.push(data.name);
  });
  oldStop.resolve();
  await sleep(5);
  expect(resolved).toEqual(['a']);
  expect(manager.getComponentStatus('a')?.state).toBe('stopped');
  expect(manager.getStalledComponentNames()).toEqual([]);
  await logger.close();
});

test('a forced start that reports an unexpected stop and then rejects after its deadline keeps its stall', async () => {
  const { logger, manager } = setup();
  const oldStop = deferred();
  const startGate = deferred();
  const a = new Plain(logger, 'a');
  let stops = 0;
  a.stop = (): Promise<void> => {
    stops++;
    return stops === 1 ? oldStop.promise : Promise.resolve();
  };
  (a as unknown as { onShutdownForce: undefined }).onShutdownForce = undefined;
  await manager.registerComponent(a);
  await manager.startComponent('a');
  await manager.stopComponent('a', { timeout: 5 });

  a.start = (): Promise<void> => startGate.promise;
  (a as unknown as { startupTimeoutMS: number }).startupTimeoutMS = 30;
  const forced = manager.startComponent('a', { forceStalled: true });
  await sleep(1);
  (
    a as unknown as { reportUnexpectedStop: () => boolean }
  ).reportUnexpectedStop();
  expect((await forced).code).toBe('component_unexpected_stop');
  startGate.reject(new Error('late'));
  await sleep(5);
  expect(manager.getComponentStatus('a')?.state).toBe('stalled');
  expect(manager.getStalledComponentNames()).toEqual(['a']);
  oldStop.resolve();
  await sleep(5);
  expect(manager.getComponentStatus('a')?.state).toBe('stopped');
  await logger.close();
});

test('a component in both stop lists is named once in the shutdown reason', async () => {
  const { logger, manager } = setup();
  const a = new Plain(logger, 'a');
  Object.defineProperty(a, 'shutdownGracefulTimeoutMS', {
    value: Number.NaN,
  });
  await manager.registerComponent(a);

  let shutdown: ReturnType<LifecycleManager['stopAllComponents']> | undefined;
  manager.on('component:started', () => {
    shutdown ??= manager.stopAllComponents();
  });
  const { release } = claimReports();

  try {
    await manager.startComponent('a');
    const result = await shutdown;
    expect(result?.success).toBe(false);
    expect(result?.reason).toContain('Failed to stop: a;');
    expect(result?.reason).not.toContain('a, a');
  } finally {
    release();
    await logger.close();
  }
});

test('a shutdown a timeout sink starts does not re-label the timed-out start as interrupted', async () => {
  // eslint-disable-next-line prefer-const -- assigned after the sink that reads it
  let manager!: LifecycleManager;
  let shutdown: ReturnType<LifecycleManager['stopAllComponents']> | undefined;
  const logger = new Logger({
    sinks: [
      {
        write: (entry): void => {
          if (
            entry.message ===
            'Startup timed out, stopping component if startup completes later'
          ) {
            shutdown ??= manager.stopAllComponents({
              abortPendingStarts: true,
              timeoutMS: 1000,
            });
          }
        },
      },
    ],
    callProcessExit: false,
  });
  manager = new LifecycleManager({ logger, shutdownWarningTimeoutMS: -1 });
  const gate = deferred();
  const a = new Plain(logger, 'a');
  Object.defineProperty(a, 'startupTimeoutMS', { value: 10 });
  let signal: AbortSignal | undefined;
  a.start = (startSignal?: AbortSignal): Promise<void> => {
    signal = startSignal;
    return gate.promise;
  };
  await manager.registerComponent(a);

  const result = await manager.startComponent('a');
  expect(result.code).toBe('component_startup_timeout');
  expect(shutdown).toBeDefined();
  // The deadline won first: the signal carries the timeout the result reports.
  expect(signal?.reason).toBe(result.error);
  gate.resolve();
  await shutdown;
  await logger.close();
});

test('a shutdown started by the starting log keeps start() from being called', async () => {
  let onLog = (_message: string): void => {};
  const logger = new Logger({
    sinks: [{ write: (entry) => onLog(entry.message) }],
    callProcessExit: false,
  });
  const manager = new LifecycleManager({
    logger,
    shutdownWarningTimeoutMS: -1,
  });
  const component = new Plain(logger, 'x');
  let stopCalls = 0;
  component.stop = () => {
    stopCalls++;
    return Promise.resolve();
  };
  await manager.registerComponent(component);
  let shutdown: ReturnType<typeof manager.stopAllComponents> | undefined;
  onLog = (message) => {
    if (message === 'Starting component') {
      onLog = () => {};
      shutdown = manager.stopAllComponents();
    }
  };
  let startCalls = 0;
  component.start = () => {
    startCalls++;
    return Promise.resolve();
  };
  const result = await manager.startComponent('x');
  expect((await shutdown)?.success).toBe(true);
  expect(result.code).toBe('shutdown_in_progress');
  expect(manager.getRunningComponentNames()).toEqual([]);
  expect(startCalls).toBe(0);
  expect(stopCalls).toBe(0);
});

test('shutdown preserves dependencies of an in-flight start and reports incomplete cleanup', async () => {
  const { logger, manager } = setup();
  const a = new Plain(logger, 'a');
  const c = new Plain(logger, 'c', ['a']);
  const e = new Plain(logger, 'e', ['c']);
  const gate = deferred();
  e.start = () => gate.promise;
  await manager.registerComponent(a);
  await manager.registerComponent(c);
  await manager.registerComponent(e);
  await manager.startComponent('a');
  await manager.startComponent('c');
  const starting = manager.startComponent('e');
  try {
    const result = await manager.stopAllComponents({ timeoutMS: 10 });
    expect(result.success).toBe(false);
    expect(result.code).toBe('shutdown_timeout');
    expect(result.stoppedComponents).toEqual([]);
    expect(manager.getComponentStatus('a')?.state).toBe('running');
    expect(manager.getComponentStatus('c')?.state).toBe('running');
  } finally {
    gate.resolve();
    await starting;
    await manager.stopAllComponents();
  }
});

describe('late resolution across a stalled retry', () => {
  test('the original stop finishing after the retry stalled again clears the stall', async () => {
    const { logger, manager } = setup();
    const component = new SlowStop(logger);
    const resolvedStalls: string[] = [];
    manager.on('component:stalled-resolved', (data: { name: string }) => {
      resolvedStalls.push(data.name);
    });
    await manager.registerComponent(component);
    await manager.startComponent('slow');

    const stop = await manager.stopComponent('slow');
    expect(stop.success).toBe(false);
    expect(manager.getComponentStatus('slow')?.state).toBe('stalled');

    const retry = await manager.stopAllComponents({ retryStalled: true });
    expect(retry.success).toBe(false);
    expect(component.forceCalls).toBe(2);
    expect(manager.getComponentStatus('slow')?.state).toBe('stalled');

    component.stopGate.resolve();
    await sleep(10);

    expect(manager.getComponentStatus('slow')?.state).toBe('stopped');
    expect(manager.getStalledComponentNames()).toEqual([]);
    expect(resolvedStalls).toEqual(['slow']);
  });

  test('the original stop finishing while the retry runs ends the retry as stopped', async () => {
    const { logger, manager } = setup();
    const component = new SlowStop(logger);
    await manager.registerComponent(component);
    await manager.startComponent('slow');
    await manager.stopComponent('slow');
    expect(manager.getComponentStatus('slow')?.state).toBe('stalled');

    const retry = manager.stopAllComponents({ retryStalled: true });
    await sleep(5);
    expect(manager.getComponentStatus('slow')?.state).toBe('force-stopping');
    component.stopGate.resolve();

    const result = await retry;
    expect(result.success).toBe(true);
    expect(manager.getComponentStatus('slow')?.state).toBe('stopped');
    expect(manager.getStalledComponentNames()).toEqual([]);
  });
});

describe('a start that finishes after a shutdown began', () => {
  test('leaves a stop a started listener began alone instead of failing to stop it again', async () => {
    const { logger, manager } = setup();
    const gate = deferred();
    const component = new (class extends BaseComponent {
      public stopCalls = 0;
      public start(): Promise<void> {
        return gate.promise;
      }
      public stop(): void {
        this.stopCalls++;
      }
    })(logger, { name: 'late' });
    await manager.registerComponent(component);

    const start = manager.startComponent('late');
    await sleep(1);
    // Begins and ends a shutdown while `start()` is still pending.
    await manager.stopAllComponents({ allowStopWithPendingStarts: true });

    let listenerStop: Promise<unknown> | undefined;
    manager.on('component:started', () => {
      listenerStop = manager.stopComponent('late');
    });
    gate.resolve();

    const result = await start;
    expect(result.code).toBe('shutdown_in_progress');
    expect(result.reason).toBe('Shutdown triggered during component startup');
    expect(await listenerStop).toMatchObject({ success: true });
    expect(component.stopCalls).toBe(1);
    expect(manager.getComponentStatus('late')?.state).toBe('stopped');
  });
});

describe('a shutdown pass whose bookkeeping throws before its completed event', () => {
  test('still emits lifecycle-manager:shutdown-completed', async () => {
    const { logger, manager } = setup();
    await manager.registerComponent(new Plain(logger, 'a'));
    await manager.startAllComponents();
    const completed: Array<{ code?: string }> = [];
    manager.on(
      'lifecycle-manager:shutdown-completed',
      (data: { code?: string }) => {
        completed.push(data);
      },
    );
    // The clean pass's own detach runs ahead of its completed event.
    coreOf(manager).signals.runDeferredSignalDetach = (
      trigger: string,
    ): void => {
      if (trigger === 'shutdown') {
        throw new Error('detach bookkeeping exploded');
      }
    };

    const { reports, release } = claimReports();
    let result;
    try {
      result = await manager.stopAllComponents();
    } finally {
      release();
    }

    expect(reports).toHaveLength(1);
    expect(result.code).toBe('operation_crashed');
    expect(completed).toHaveLength(1);
    expect(completed[0].code).toBe('operation_crashed');
  });
});

test('a timed-out shutdown pass does not join pending starts after its deadline', async () => {
  const { logger, manager } = setup();
  const dependency = new Plain(logger, 'dependency');
  const pending = new Plain(logger, 'pending', ['dependency']);
  const slow = new Plain(logger, 'slow');
  const startGate = deferred();
  const stopGate = deferred();
  const stopEntered = deferred();
  pending.start = () => startGate.promise;
  slow.stop = () => {
    stopEntered.resolve();
    return stopGate.promise;
  };
  await manager.registerComponent(dependency);
  await manager.registerComponent(pending);
  await manager.registerComponent(slow);
  await manager.startComponent('dependency');
  await manager.startComponent('slow');
  const starting = manager.startComponent('pending');
  try {
    const result = await manager.stopAllComponents({
      timeoutMS: 20,
      waitForAbandonedStarts: true,
    });
    expect(result.timedOut).toBe(true);
    await stopEntered.promise;

    // The loop moves on to `dependency`, which needs the pending start joined. The pass
    // is over: it halts there rather than wait on a `start()` that has not settled.
    stopGate.resolve();
    await sleep(20);
    expect(manager.isComponentRunning('dependency')).toBe(true);
  } finally {
    stopGate.resolve();
    startGate.resolve();
    await starting;
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a late graceful stop picked up before force still emits stopped when status throws', async () => {
  const { logger, manager } = setup();
  const component = new Plain(logger, 'a');
  const gate = deferred();
  component.stop = () => gate.promise;
  Object.defineProperty(component, 'onShutdownForce', {
    value: undefined,
    writable: true,
  });
  await manager.registerComponent(component);
  await manager.startComponent('a');
  manager.on('component:stop-timeout', () => gate.resolve());
  let stopped = 0;
  manager.on('component:stopped', () => {
    stopped++;
  });
  const failure = new Error('status failed');
  const status = failFirstStoppedStatusRead(manager, failure);
  const { reports, release } = claimReports();
  try {
    const result = await manager.stopComponent('a', { timeout: 5 });
    expect(result.success).toBe(true);
    expect(result.code).toBeUndefined();
    expect(status('a')?.state).toBe('stopped');
    expect(stopped).toBe(1);
    expect(reports).toHaveLength(1);
    expect((reports[0] as Error).cause).toBe(failure);
  } finally {
    release();
    gate.resolve();
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('an unexpected stop whose status read throws still emits stopped and does not throw', async () => {
  const { logger, manager } = setup();
  const component = new Plain(logger, 'a');
  await manager.registerComponent(component);
  await manager.startComponent('a');
  let stopped = 0;
  manager.on('component:stopped', () => {
    stopped++;
  });
  const failure = new Error('status failed');
  const status = failFirstStoppedStatusRead(manager, failure);
  const { reports, release } = claimReports();
  try {
    const report = (): boolean =>
      (
        component as unknown as { reportUnexpectedStop: () => boolean }
      ).reportUnexpectedStop();
    expect(report).not.toThrow();
    expect(status('a')?.state).toBe('stopped');
    expect(stopped).toBe(1);
    expect(reports).toHaveLength(1);
    expect((reports[0] as Error).cause).toBe(failure);
  } finally {
    release();
    await logger.close();
  }
});

for (const phase of ['graceful', 'force'] as const) {
  test(`a ${phase} stop whose status read throws still emits stopped`, async () => {
    const { logger, manager } = setup();
    const component = new Plain(logger, 'a');
    if (phase === 'force') {
      component.stop = () => Promise.reject(new Error('stop failed'));
    }
    await manager.registerComponent(component);
    await manager.startComponent('a');
    const events: Array<string | undefined> = [];
    manager.on(
      'component:stopped',
      ({ status }: { status?: ComponentStatus }) => {
        events.push(status?.state);
      },
    );
    const failure = new Error('status failed');
    const status = failFirstStoppedStatusRead(manager, failure);
    const { reports, release } = claimReports();
    try {
      const result = await manager.stopComponent('a');
      expect(result.success).toBe(true);
      expect(status('a')?.state).toBe('stopped');
      // Delivered without the status that could not be read.
      expect(events).toStrictEqual([undefined]);
      expect(reports).toHaveLength(1);
      expect((reports[0] as Error).cause).toBe(failure);
    } finally {
      release();
      await logger.close();
    }
  });
}

test('a stop whose bookkeeping throws after marking it stopped still answers its status', async () => {
  const { logger, manager } = setupWithSink();
  await manager.registerComponent(new Plain(logger, 'a'));
  await manager.startComponent('a');

  const events = coreOf(manager).lifecycleEvents;
  const failure = new Error('bookkeeping failed');
  events.componentStopped = (): void => {
    throw failure;
  };

  const { reports, release } = claimReports();
  let result;
  try {
    result = await manager.stopComponent('a');
  } finally {
    release();
  }

  expect(result.success).toBe(true);
  expect(result.status?.state).toBe('stopped');
  expect(reports.length).toBeGreaterThan(0);
});

describe('haltOnStall break', () => {
  test('names the components a halt never reached as not attempted', async () => {
    const { logger, manager } = setup();
    const a = new Counted(logger, 'a');
    await manager.registerComponent(a);
    await manager.registerComponent(new Stalls(logger, 'b'));
    await manager.registerComponent(new Counted(logger, 'c'));
    await manager.startAllComponents();

    const { release } = claimReports();
    let result;
    try {
      result = await manager.stopAllComponents({ haltOnStall: true });
    } finally {
      release();
    }

    // Reverse order: `c` stopped, `b` stalled, and the halt never reached `a`.
    expect(result.success).toBe(false);
    expect(result.code).toBe('partial_state');
    expect(result.reason).toBe('Stalled: b; Not attempted: a');
    expect(a.stops).toBe(0);
  });

  test('a restart whose stop phase halted skips startup instead of reporting a partial start', async () => {
    const sink = new ArraySink();
    const logger = new Logger({ sinks: [sink], callProcessExit: false });
    const manager = new LifecycleManager({
      logger,
      shutdownWarningTimeoutMS: -1,
    });
    const a = new Counted(logger, 'a');
    const c = new Counted(logger, 'c');
    await manager.registerComponent(a);
    await manager.registerComponent(new Stalls(logger, 'b'));
    await manager.registerComponent(c);
    await manager.startAllComponents();

    const { release } = claimReports();
    let result;
    try {
      result = await manager.restartAllComponents({
        startupOptions: { ignoreStalledComponents: true },
      });
    } finally {
      release();
    }

    expect(result.success).toBe(false);
    expect(result.shutdownResult.code).toBe('partial_state');
    expect(result.startupResult.code).toBe('partial_state');
    expect(result.startupResult.reason).toBe(
      'Restart shutdown phase left components running; startup skipped',
    );
    // `a` was never stopped, so it was never restarted either: not reported as started.
    expect(result.startupResult.startedComponents).toEqual([]);
    expect(a.starts).toBe(1);
    expect(c.starts).toBe(1);
    expect(
      sink.logs.some(
        (entry) =>
          entry.type === 'warn' &&
          entry.message.startsWith('Restart abandoned: Restart shutdown phase'),
      ),
    ).toBe(true);
  });
});

describe('start finishing after shutdown began', () => {
  test('emits component:started before the stop that follows', async () => {
    const { logger, manager } = setup();
    const a = new Plain(logger, 'a');
    let releaseStart!: () => void;
    let didEnterStart!: () => void;
    const entered = new Promise<void>((resolve) => {
      didEnterStart = resolve;
    });
    a.start = (): Promise<void> =>
      new Promise<void>((resolve) => {
        releaseStart = resolve;
        didEnterStart();
      });
    await manager.registerComponent(a);
    const events: string[] = [];
    for (const event of [
      'component:starting',
      'component:started',
      'component:stopping',
      'component:stopped',
    ] as const) {
      manager.on(event, () => {
        events.push(event);
      });
    }

    const start = manager.startComponent('a');
    await entered;
    const shutdown = manager.stopAllComponents();
    releaseStart();
    const result = await start;
    await shutdown;

    expect(result.code).toBe('shutdown_in_progress');
    expect(result.reason).toBe('Shutdown triggered during component startup');
    expect(events).toEqual([
      'component:starting',
      'component:started',
      'component:stopping',
      'component:stopped',
    ]);
    expect(manager.getComponentStatus('a')?.state).toBe('stopped');
  });
});

describe('graceful timeout crash', () => {
  test('a throw building the graceful-timeout result keeps the stall classified as a timeout', async () => {
    const { logger, manager } = setup();
    const a = new Plain(logger, 'a');
    Object.assign(a, { shutdownGracefulTimeoutMS: 10 });
    a.stop = (): Promise<void> => new Promise<void>(() => {});
    await manager.registerComponent(a);
    await manager.startComponent('a');
    let isArmed = false;
    const restoreStatusRead = failStatusReadOnce(
      new Error('status exploded'),
      () => isArmed,
    );
    manager.once('component:stop-timeout', () => {
      isArmed = true;
    });

    const { release } = claimReports();
    let result;
    try {
      result = await manager.stopComponent('a');
    } finally {
      restoreStatusRead();
      release();
    }

    expect(result.success).toBe(false);
    expect(result.code).toBe('operation_crashed');
    const [stall] = manager.getStalledComponents();
    expect(stall?.name).toBe('a');
    expect(stall?.reason).toBe('timeout');
  });
});

describe('an armed retry whose own handling starts the pass', () => {
  test('is not refused as a second shutdown request', async () => {
    const sink = new ArraySink();
    const logger = new Logger({ sinks: [sink], callProcessExit: false });
    const manager = new LifecycleManager({
      logger,
      shutdownWarningTimeoutMS: -1,
      shutdownOptions: { timeoutMS: 1000 },
      repeatedShutdownRequestPolicy: {
        forceAfterCount: 3,
        armedAfterFailureMS: 10_000,
        onForceShutdown: (): void => {},
      },
    });
    await manager.registerComponent(new Stalls(logger, 'a'));
    await manager.startAllComponents();
    expect((await manager.stopAllComponents()).success).toBe(false);
    expect(manager.getShutdownEscalationStatus().isArmed).toBe(true);

    let retry: Promise<unknown> | undefined;
    manager.once('signal:shutdown', () => {
      retry = manager.stopAllComponents();
    });
    sendSignal(manager, 'SIGINT');
    await retry;

    expect(retry).toBeDefined();
    expect(
      sink.logs.some((entry) =>
        entry.message.startsWith('Cannot stop all components'),
      ),
    ).toBe(false);
  });
});

test("a start awaiting its handle's stopAllComponents() is not joined by the pass an awaiting override runs", async () => {
  const logger = new Logger({ sinks: [], callProcessExit: false });
  class Manager extends LifecycleManager {
    public override async stopAllComponents(options?: StopAllOptions) {
      await sleep(0);
      return await super.stopAllComponents(options);
    }
  }
  const manager = new Manager({ logger, shutdownWarningTimeoutMS: -1 });
  class RequestsStop extends Plain {
    public override async start(): Promise<void> {
      await this.lifecycle.stopAllComponents();
    }
  }
  const component = new RequestsStop(logger, 'a');
  Object.defineProperty(component, 'startupTimeoutMS', { value: 5000 });
  await manager.registerComponent(component);

  const started = await Promise.race([
    manager.startComponent('a'),
    sleep(1000).then(() => 'hung' as const),
  ]);

  expect(started).not.toBe('hung');
});

test('a stalled retry with no force handler does not halt the pass before later components', async () => {
  const { logger, manager } = setup();
  const y = new Plain(logger, 'y');
  const x = new Plain(logger, 'x');
  x.stop = () => Promise.reject(new Error('stop failed'));
  Object.defineProperty(x, 'onShutdownForce', {
    value: undefined,
    writable: true,
  });
  await manager.registerComponent(y);
  await manager.registerComponent(x);
  await manager.startAllComponents();
  try {
    // The stall itself halts the pass that met it, before `y`.
    const first = await manager.stopAllComponents();
    expect(first.success).toBe(false);
    expect(first.reason).toBe('Stalled: x; Not attempted: y');
    expect(manager.isComponentRunning('y')).toBe(true);

    // The retry has nothing to run: `x` stays stalled and is reported so, and `y` is
    // stopped rather than left untried on every later pass.
    const second = await manager.stopAllComponents();
    expect(second.success).toBe(false);
    expect(second.reason).toBe('Stalled: x');
    expect(second.stalledComponents.map((stall) => stall.name)).toEqual(['x']);
    expect(manager.getComponentStatus('y')?.state).toBe('stopped');
    expect(manager.getComponentStatus('x')?.state).toBe('stalled');
  } finally {
    await manager.unregisterComponent('x', { forceStop: true });
    await logger.close();
  }
});

for (const shouldRetryStalled of [true, false]) {
  test(`a held stall keeps its dependencies up and does not halt the pass (retryStalled: ${shouldRetryStalled})`, async () => {
    const { manager, cleanup } = await setupHeldStall();
    try {
      const result = await manager.stopAllComponents({
        retryStalled: shouldRetryStalled,
      });
      expect(result.success).toBe(false);
      expect(result.code).toBe('partial_state');
      expect(result.reason).toBe('Stalled: x; Not attempted: db');
      expect(manager.getComponentStatus('unrelated')?.state).toBe('stopped');
      expect(manager.isComponentRunning('db')).toBe(true);
      expect(manager.getComponentStatus('x')?.state).toBe('stalled');
    } finally {
      await cleanup();
    }
  });
}

test('with haltOnStall: false a held stall releases its dependencies', async () => {
  const { manager, cleanup } = await setupHeldStall();
  try {
    const result = await manager.stopAllComponents({ haltOnStall: false });
    expect(result.reason).toBe('Stalled: x');
    expect(manager.getComponentStatus('unrelated')?.state).toBe('stopped');
    expect(manager.getComponentStatus('db')?.state).toBe('stopped');
  } finally {
    await cleanup();
  }
});

test('a held stall that clears mid-pass releases the dependencies skipped for it', async () => {
  const { logger, manager } = setup();
  const unrelated = new Plain(logger, 'unrelated');
  const db = new Plain(logger, 'db');
  const x = new Plain(logger, 'x', ['db']);
  const stuckStop = deferred();
  x.stop = () => stuckStop.promise;
  Object.defineProperty(x, 'onShutdownForce', {
    value: undefined,
    writable: true,
  });
  // Stopped after `db` was skipped: the stalled stop finishes while the pass runs.
  unrelated.stop = async () => {
    stuckStop.resolve();
    await sleep(0);
  };
  await manager.registerComponent(unrelated);
  await manager.registerComponent(db);
  await manager.registerComponent(x);
  await manager.startAllComponents();
  try {
    await manager.stopComponent('x', { timeout: 20 });
    expect(manager.getComponentStatus('x')?.state).toBe('stalled');

    const result = await manager.stopAllComponents({ retryStalled: false });
    expect(result.success).toBe(true);
    expect(manager.getComponentStatus('x')?.state).toBe('stopped');
    expect(manager.getComponentStatus('db')?.state).toBe('stopped');
    expect(manager.getComponentStatus('unrelated')?.state).toBe('stopped');
  } finally {
    stuckStop.resolve();
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a failed stalled retry replaces the stall record without resolving it', async () => {
  const { logger, manager } = setup();
  const component = new Stalls(logger, 'a');
  await manager.registerComponent(component);
  await manager.startComponent('a');
  const events: Array<{ event: string; stallInfo: ComponentStallInfo }> = [];
  manager.on('component:stalled', (data) => {
    const { stallInfo } = data as { stallInfo: ComponentStallInfo };
    events.push({ event: 'stalled', stallInfo });
  });
  manager.on('component:stalled-resolved', (data) => {
    const { stallInfo } = data as { stallInfo: ComponentStallInfo };
    events.push({ event: 'resolved', stallInfo });
  });
  try {
    await manager.stopComponent('a');
    await manager.stopAllComponents();
    expect(events.map(({ event }) => event)).toEqual(['stalled', 'stalled']);
    expect(events[1].stallInfo).not.toBe(events[0].stallInfo);

    // The stall continues under the latest record, and one resolution ends it.
    component.onShutdownForce = (): void => {};
    const result = await manager.stopAllComponents();
    expect(result.success).toBe(true);
    expect(events.map(({ event }) => event)).toEqual([
      'stalled',
      'stalled',
      'resolved',
    ]);
    expect(events[2].stallInfo).toEqual(events[1].stallInfo);
  } finally {
    await logger.close();
  }
});

test('a timed-out pass logs its deadline once, not again when its stop loop ends later', async () => {
  const { logger, manager } = setup();
  const sink = logger.getSinks()[0] as ArraySink;
  const first = new Plain(logger, 'first');
  const slow = new Plain(logger, 'slow');
  const stopGate = deferred();
  const stopEntered = deferred();
  slow.stop = () => {
    stopEntered.resolve();
    return stopGate.promise;
  };
  await manager.registerComponent(first);
  await manager.registerComponent(slow);
  await manager.startAllComponents();
  const other = new Plain(logger, 'other');
  await manager.registerComponent(other);
  try {
    const result = await manager.stopAllComponents({ timeoutMS: 20 });
    expect(result.timedOut).toBe(true);
    // A start begun since cancels the follow-up shutdown, which would stop `first`.
    await manager.startComponent('other');
    await stopEntered.promise;
    const loggedByPass = sink.logs.length;

    // The loop resumes after the pass answered, and halts at `first` without a word.
    stopGate.resolve();
    await sleep(20);
    expect(
      sink.logs.slice(loggedByPass).filter((entry) => entry.type === 'warn'),
    ).toEqual([]);
    expect(
      sink.logs.filter((entry) => entry.message.includes('Shutdown timeout')),
    ).toHaveLength(1);
    expect(manager.isComponentRunning('first')).toBe(true);
  } finally {
    stopGate.resolve();
    await manager.stopAllComponents();
    await logger.close();
  }
});

describe('haltOnStall', () => {
  test('a halted pass answers without waiting for an unrelated pending start', async () => {
    const { logger, manager } = setup();
    const bad = new Stalls(logger, 'bad');
    const slow = new Plain(logger, 'slow');
    const startGate = deferred();
    slow.start = (): Promise<void> => startGate.promise;
    // No startup deadline: only the start itself can end it.
    Object.defineProperty(slow, 'startupTimeoutMS', { value: 0 });
    await manager.registerComponent(bad);
    await manager.registerComponent(slow);
    await manager.startComponent('bad');
    const starting = manager.startComponent('slow');

    try {
      // No shutdown deadline either: joining the start after the halt waited for it.
      const result = await Promise.race([
        manager.stopAllComponents({ timeoutMS: 0 }),
        sleep(1000).then(() => 'hung' as const),
      ]);

      expect(result).not.toBe('hung');
      if (result === 'hung') {
        return;
      }
      expect(result.success).toBe(false);
      expect(result.timedOut).toBeUndefined();
      expect(result.stalledComponents.map((stall) => stall.name)).toEqual([
        'bad',
      ]);
      expect(result.reason).toContain('Stalled: bad');
      // The start is still unfinished, and reported so.
      expect(result.reason).toContain(
        'Shutdown is still in progress for: slow',
      );
    } finally {
      startGate.resolve();
      await starting;
    }
  });
});

describe('shutdown stop loop', () => {
  test('a component already stopped when the loop reaches it is counted without a stop log', async () => {
    const sink = new ArraySink();
    const logger = new Logger({ sinks: [sink], callProcessExit: false });
    const manager = new LifecycleManager({
      logger,
      shutdownWarningTimeoutMS: -1,
    });
    const a = new Plain(logger, 'a');
    const b = new Plain(logger, 'b', ['a']);
    // `b` stops first, and reports `a` as having stopped on its own.
    b.stop = (): Promise<void> => {
      (
        a as unknown as { reportUnexpectedStop: (error?: Error) => boolean }
      ).reportUnexpectedStop();
      return Promise.resolve();
    };
    await manager.registerComponent(a);
    await manager.registerComponent(b);
    await manager.startAllComponents();

    const result = await manager.stopAllComponents();

    expect(result.success).toBe(true);
    expect([...result.stoppedComponents].sort()).toEqual(['a', 'b']);
    expect(
      sink.logs.filter(
        (entry) =>
          entry.entityName === 'a' && entry.message === 'Stopping component',
      ),
    ).toEqual([]);
    expect(
      sink.logs.some(
        (entry) =>
          entry.entityName === 'b' && entry.message === 'Stopping component',
      ),
    ).toBe(true);
  });
});

test('a forced start finishing after shutdown began reports a re-stop that failed', async () => {
  const { logger, manager } = setup();
  const component = new Plain(logger, 'a');
  const oldStop = deferred();
  const start = deferred();
  let stops = 0;
  component.stop = (): Promise<void> =>
    ++stops === 1 ? oldStop.promise : Promise.resolve();
  Object.defineProperty(component, 'onShutdownForce', { value: undefined });
  await manager.registerComponent(component);
  await manager.startComponent('a');
  await manager.stopComponent('a', { timeout: 5 });
  expect(manager.getComponentStatus('a')?.state).toBe('stalled');

  const resolved: (string | undefined)[] = [];
  manager.on('component:stalled-resolved', (data: { reason?: string }) => {
    resolved.push(data.reason);
  });
  component.start = (): Promise<void> => start.promise;
  const starting = manager.startComponent('a', { forceStalled: true });
  const shutdown = manager.stopAllComponents({ timeoutMS: 50 });
  // The stop that follows the start reads this, and refuses it.
  let gracefulTimeoutMS = Number.NaN;
  Object.defineProperty(component, 'shutdownGracefulTimeoutMS', {
    get: () => gracefulTimeoutMS,
  });
  start.resolve();
  const result = await starting;

  try {
    expect(result.success).toBe(false);
    expect(result.code).toBe('shutdown_in_progress');
    expect(result.reason).toStartWith(
      'Shutdown triggered during component startup; stopping it again failed: ',
    );
    expect(result.error).toBeDefined();
    // The stall was retired by the forced start, and announced as such.
    expect(resolved).toEqual(['forced-start']);
  } finally {
    gracefulTimeoutMS = 1000;
    oldStop.resolve();
    await shutdown;
    await manager.stopAllComponents();
  }
});

test('a stall cleared within the same millisecond logs its 0ms duration', async () => {
  const sink = new ArraySink();
  const logger = new Logger({ sinks: [sink], callProcessExit: false });
  const manager = new LifecycleManager({
    logger,
    shutdownWarningTimeoutMS: -1,
  });
  const component = new Plain(logger, 'a');
  const stop = deferred();
  component.stop = (): Promise<void> => stop.promise;
  Object.defineProperty(component, 'onShutdownForce', { value: undefined });
  await manager.registerComponent(component);
  await manager.startComponent('a');
  await manager.stopComponent('a', { timeout: 5 });
  expect(manager.getStalledComponentNames()).toEqual(['a']);
  const stalledAt = manager.getStalledComponents()[0].stalledAt;

  const realNow = Date.now;
  Date.now = (): number => stalledAt;
  try {
    stop.resolve();
    await sleep(0);
    await sleep(0);
  } finally {
    Date.now = realNow;
  }

  const line = sink.logs.find(
    (entry) =>
      entry.message === 'Stalled component completed stop late, stall cleared',
  );
  expect(line?.params).toEqual({ stalledDurationMS: 0 });
  await logger.close();
});

test('a status failure after shutdown cleans up a resolved start preserves stopped state', async () => {
  const { logger, manager } = setup();
  const gate = deferred();
  const component = new Plain(logger, 'api');
  component.start = () => gate.promise;
  await manager.registerComponent(component);
  const failure = new Error('result status failed');
  const status = manager.getComponentStatus.bind(manager);
  let shouldThrow = false;
  let failedStarts = 0;
  manager.on('component:start-failed', () => {
    failedStarts++;
  });
  const restoreStatusRead = failStatusReadOnce(failure, () => shouldThrow);
  const { reports, release } = claimReports();
  try {
    const starting = manager.startComponent('api');
    await manager.stopAllComponents({ allowStopWithPendingStarts: true });
    // Armed once the stop has answered: the next read is the start's own result.
    shouldThrow = true;
    gate.resolve();
    expect(await starting).toMatchObject({
      success: false,
      code: 'operation_crashed',
      error: failure,
    });
    expect(status('api')?.state).toBe('stopped');
    expect(failedStarts).toBe(0);
    expect(reports).toHaveLength(1);
  } finally {
    gate.resolve();
    restoreStatusRead();
    release();
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a late graceful stop still aborts pending force work when status throws', async () => {
  const { logger, manager } = setup();
  const graceful = deferred();
  const forceEntered = deferred();
  const force = deferred();
  const component = new Plain(logger, 'api');
  let forceSignal: AbortSignal | undefined;
  component.stop = () => graceful.promise;
  // eslint-disable-next-line @typescript-eslint/no-misused-promises -- force stays pending while graceful completion wins
  component.onShutdownForce = (signal) => {
    forceSignal = signal;
    forceEntered.resolve();
    return force.promise;
  };
  await manager.registerComponent(component);
  await manager.startComponent('api');
  const status = manager.getComponentStatus.bind(manager);
  let shouldThrow = false;
  manager.on('component:stopped', () => {
    shouldThrow = true;
  });
  manager.getComponentStatus = (name) => {
    if (shouldThrow) {
      shouldThrow = false;
      throw new Error('late stop status failed');
    }
    return status(name);
  };
  const { reports, release } = claimReports();
  try {
    const stopping = manager.stopComponent('api', { timeout: 5 });
    await forceEntered.promise;
    graceful.resolve();
    expect(await stopping).toMatchObject({ success: true });
    expect(forceSignal?.aborted).toBe(true);
    expect(forceSignal?.reason).toBeInstanceOf(ForceShutdownSupersededError);
    expect(status('api')?.state).toBe('stopped');
    expect(reports).toHaveLength(1);
  } finally {
    graceful.resolve();
    force.resolve();
    manager.getComponentStatus = status;
    release();
    await manager.stopAllComponents();
    await logger.close();
  }
});

test.each([true, false])(
  'a concurrent stop stalling during another stop honors haltOnStall=%s',
  async (shouldHalt) => {
    const { logger, manager } = setup();
    const database = new Plain(logger, 'database');
    const unrelated = new Plain(logger, 'unrelated');
    const stalled = new Stalls(logger, 'api', ['database']);
    const failingStop = deferred();
    stalled.stop = () => failingStop.promise;
    await manager.registerComponent(database);
    await manager.registerComponent(unrelated);
    await manager.registerComponent(stalled);
    await manager.startAllComponents();
    const individual = manager.stopComponent('api');
    unrelated.stop = async () => {
      failingStop.reject(new Error('stop failed'));
      await individual;
    };
    try {
      const result = await manager.stopAllComponents({
        timeoutMS: 0,
        retryStalled: false,
        haltOnStall: shouldHalt,
      });
      expect(result.success).toBe(false);
      expect(result.stalledComponents.map((entry) => entry.name)).toEqual([
        'api',
      ]);
      expect(manager.isComponentRunning('database')).toBe(shouldHalt);
      expect(result.stoppedComponents.includes('database')).toBe(!shouldHalt);
      if (shouldHalt) {
        expect(result.reason).toContain('Not attempted: database');
      }
    } finally {
      failingStop.resolve();
      await individual;
      await manager.stopAllComponents({ haltOnStall: false });
      await logger.close();
    }
  },
);

test.each([0, 10])(
  'a deep protected shutdown stays responsive and ends at its deadline (timeoutMS=%d)',
  async (timeoutMS) => {
    const { logger, manager } = setup();
    const depth = 2500;
    const components = Array.from(
      { length: depth },
      (_, index) =>
        new Plain(logger, `c${index}`, index === 0 ? [] : [`c${index - 1}`]),
    );
    // Seeded rather than registered, as in shutdown-deep-dependencies.integration.test.ts,
    // to measure shutdown rather than repeatedly sorting a growing registration graph.
    seedRegistry(manager, components);
    // Each dependency read the passes make. Protection checks read each component's
    // once per pass, so a deep chain behind a concurrent stop costs reads in proportion
    // to its depth, not to its depth squared.
    let reads = 0;
    for (const component of components) {
      const read = component.getDependencies.bind(component);
      component.getDependencies = (): string[] => {
        reads++;
        return read();
      };
    }
    const gate = deferred();
    const top = components[depth - 1];
    Object.defineProperty(top, 'shutdownGracefulTimeoutMS', { value: 0 });
    top.stop = () => gate.promise;
    const individual = manager.stopComponent(top.getName());
    let didTimerRun = false;
    const timer = setTimeout(() => {
      didTimerRun = true;
    }, 0);
    const shutdown = manager.stopAllComponents({ timeoutMS });
    try {
      if (timeoutMS === 0) {
        // No deadline: the pass waits for the concurrent stop, its dependencies still
        // up, and then stops them.
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(didTimerRun).toBe(true);
        expect(manager.isComponentRunning('c0')).toBe(true);
        gate.resolve();
        expect((await shutdown).success).toBe(true);
        expect(manager.isComponentRunning('c0')).toBe(false);
        expect(reads).toBeLessThan(10 * depth);
      } else {
        // The deadline ends the pass, whether its timer fires during the protected walk
        // or the pass finds the budget already spent by the clock - a slow runner can
        // spend 10 ms seeding this registry - and answers at once. Either way it answers
        // as timed out, with nothing stopped under the concurrent stop, and never hangs.
        const result = await shutdown;
        expect(result.code).toBe('shutdown_timeout');
        expect(result.stoppedComponents).toEqual([]);
        expect(manager.isComponentRunning('c0')).toBe(true);
      }
    } finally {
      clearTimeout(timer);
      gate.resolve();
      await individual;
      await manager.stopAllComponents({ timeoutMS: 0 });
      await logger.close();
    }
  },
  // A deep chain: seconds of work on a loaded runner.
  30_000,
);

test('a stall with no force handler to retry is not warned, nor are its dependencies, under haltOnStall', async () => {
  const { logger, manager } = setup({ shutdownWarningTimeoutMS: 50 });
  const database = new Plain(logger, 'database');
  let databaseWarnings = 0;
  Object.assign(database, {
    onShutdownWarning: (): void => {
      databaseWarnings++;
    },
  });
  const worker = new Plain(logger, 'worker', ['database']);
  Object.defineProperty(worker, 'onShutdownForce', { value: undefined });
  let workerWarnings = 0;
  Object.assign(worker, {
    onShutdownWarning: (): void => {
      workerWarnings++;
    },
  });
  await manager.registerComponent(database);
  await manager.registerComponent(worker);
  await manager.startAllComponents();
  worker.stop = () => Promise.reject(new Error('stop failed'));
  try {
    expect((await manager.stopComponent('worker')).success).toBe(false);
    expect(manager.getComponentStatus('worker')?.state).toBe('stalled');
    const result = await manager.stopAllComponents({ haltOnStall: true });
    expect(result.stalledComponents.map((entry) => entry.name)).toEqual([
      'worker',
    ]);
    expect(manager.isComponentRunning('database')).toBe(true);
    expect(databaseWarnings).toBe(0);
    expect(workerWarnings).toBe(0);
  } finally {
    worker.stop = () => Promise.resolve();
    await manager.stopAllComponents({ haltOnStall: false });
    await logger.close();
  }
});

test('a shutdown that waits for a start lists what it stopped in stop order', async () => {
  const { logger, manager } = setup();
  const database = new Plain(logger, 'database');
  const worker = new Plain(logger, 'worker', ['database']);
  const gate = deferred();
  const entered = deferred();
  worker.start = () => {
    entered.resolve();
    return gate.promise;
  };
  await manager.registerComponent(database);
  await manager.registerComponent(worker);
  await manager.startComponent('database');
  const start = manager.startComponent('worker');
  await entered.promise;
  const stopEvents: string[] = [];
  manager.on('component:stopped', (event: { name: string }) => {
    stopEvents.push(event.name);
  });

  try {
    const shutdown = manager.stopAllComponents({
      waitForAbandonedStarts: true,
    });
    setTimeout(() => gate.resolve(), 10);
    await start;
    const result = await shutdown;
    expect(stopEvents).toEqual(['worker', 'database']);
    expect(result.stoppedComponents).toEqual(['worker', 'database']);
  } finally {
    gate.resolve();
    await logger.close();
  }
});

test('a shutdown lists a component a shutdown-initiated listener took down, in stop order', async () => {
  const { logger, manager } = setup();
  const database = new Plain(logger, 'database');
  const app = new Plain(logger, 'app');
  await manager.registerComponent(database);
  await manager.registerComponent(app);
  await manager.startAllComponents();
  manager.once('lifecycle-manager:shutdown-initiated', () => {
    (
      app as unknown as { reportUnexpectedStop: () => void }
    ).reportUnexpectedStop();
  });

  try {
    const result = await manager.stopAllComponents();
    expect(result.success).toBe(true);
    expect(result.stoppedComponents).toEqual(['app', 'database']);
  } finally {
    await logger.close();
  }
});
