// Edge cases of signal attach and detach, shutdown signals and escalation, and logger.exit().
import { describe, test, expect, spyOn } from 'bun:test';
import { testMS } from '../internal/time-test-utils';
import { sleep } from '../sleep';
import { Logger } from '../logger';
import { ArraySink } from '../logger/sinks/array';
import { LifecycleManager } from './lifecycle-manager';
import {
  claimReports,
  coreOf,
  deferred,
  fakeAttachedSignals,
  hasReport,
  fakeSignals,
  Plain,
  sendSignal,
  setup,
  Stalls,
  stateWithin,
} from './test-helpers';
import type { ForceShutdownContext, StartupResult } from './types';
import {
  LIFECYCLE_MANAGER_LOG_AUTO_DETACH_LAST_COMPONENT_STOP,
  LIFECYCLE_MANAGER_MESSAGE_PROCESS_EXITING,
} from './constants';
import { BaseComponent } from './base-component';

// A start that resolves (or rejects) only when the test says so, past a short deadline,
// and a stop that never settles - so the late-start cleanup's stop stalls.
class LateStart extends BaseComponent {
  public readonly gate = deferred();

  constructor(logger: Logger, name = 'late') {
    super(logger, {
      name,
      startupTimeoutMS: 20,
    });
    // Below the constructor's floors, so a stalled stop settles within the test.
    Object.defineProperty(this, 'shutdownGracefulTimeoutMS', { value: 20 });
    Object.defineProperty(this, 'shutdownForceTimeoutMS', { value: 20 });
  }

  public start(): Promise<void> {
    return this.gate.promise;
  }

  public stop(): Promise<void> {
    return new Promise(() => {});
  }
}

function reportUnexpectedStop(component: Plain, error?: Error): boolean {
  return (
    component as unknown as {
      reportUnexpectedStop: (error?: Error) => boolean;
    }
  ).reportUnexpectedStop(error);
}

test('a stall cleared by a late stop after a failed forced restart detaches signals', async () => {
  const { logger, manager } = setup({
    attachSignalsOnStart: true,
    detachSignalsOnStop: true,
  });
  const signals = fakeSignals(manager);
  const stopGate = deferred();
  const a = new Plain(logger, 'a');
  a.stop = (): Promise<void> => stopGate.promise;
  (a as unknown as { onShutdownForce: undefined }).onShutdownForce = undefined;
  await manager.registerComponent(a);
  await manager.registerComponent(new Plain(logger, 'b'));
  await manager.startComponent('a');
  await manager.startComponent('b');
  expect(signals.isAttached()).toBe(true);

  const { release } = claimReports();

  try {
    await manager.stopComponent('a', { timeout: 10 });
    expect(manager.getComponentStatus('a')?.state).toBe('stalled');

    a.start = (): Promise<void> => Promise.reject(new Error('no'));
    const forced = await manager.startComponent('a', { forceStalled: true });
    expect(forced.success).toBe(false);

    await manager.stopComponent('b');
    stopGate.resolve();
    await sleep(10);
  } finally {
    release();
  }

  expect(manager.getRunningComponentNames()).toEqual([]);
  expect(manager.getStalledComponentNames()).toEqual([]);
  expect(signals.isAttached()).toBe(false);
});

test('a failed restart does not arm escalation on its own behalf', async () => {
  const forces: ForceShutdownContext[] = [];
  const { logger, manager } = setup({
    repeatedShutdownRequestPolicy: {
      forceAfterCount: 1,
      onForceShutdown: (context): void => {
        forces.push(context);
      },
    },
  });
  await manager.registerComponent(new Stalls(logger, 'a'));
  await manager.startAllComponents();

  const { release } = claimReports();

  try {
    const restart = await manager.restartAllComponents();
    expect(restart.success).toBe(false);

    // Nobody asked the process to go down, so there is no cycle to keep armed.
    expect(manager.getShutdownEscalationStatus().isArmed).toBe(false);

    // The operator's first Ctrl+C starts a cycle; it is not press one of the restart's.
    sendSignal(manager, 'SIGINT');
    await sleep(20);
  } finally {
    release();
  }

  expect(forces).toEqual([]);
  expect(manager.getShutdownEscalationStatus().firstMethod).toBe('SIGINT');
});

test('a signal raised from onForceShutdown does not reseed the cycle', async () => {
  const forces: ForceShutdownContext[] = [];
  const { logger, manager } = setup({
    repeatedShutdownRequestPolicy: {
      forceAfterCount: 1,
      onForceShutdown: (context): void => {
        forces.push(context);
        sendSignal(manager, 'SIGTERM');
      },
    },
  });
  await manager.registerComponent(new Stalls(logger, 'a'));
  await manager.startAllComponents();

  const { release } = claimReports();

  try {
    sendSignal(manager, 'SIGINT');
    await sleep(20);
    // Armed after the failed pass: this press forces, and the handler signals again.
    sendSignal(manager, 'SIGINT');
    await sleep(20);
    expect(forces).toHaveLength(1);

    // Force fires once per cycle: the nested signal continued it rather than wiping it.
    sendSignal(manager, 'SIGINT');
    await sleep(20);
  } finally {
    release();
  }

  expect(forces).toHaveLength(1);
});

test("a start that finishes during another start's attach rollback still attaches", async () => {
  const { logger, manager } = setup({ attachSignalsOnStart: true });
  const signals = fakeSignals(manager);
  const fakeAttach = manager.attachSignals.bind(manager);
  let attachCalls = 0;
  manager.attachSignals = (): void => {
    attachCalls++;
    if (attachCalls === 1) {
      throw new Error('attach exploded');
    }
    fakeAttach();
  };

  const stopGate = deferred();
  const a = new Plain(logger, 'a');
  a.stop = (): Promise<void> => stopGate.promise;
  const bStartGate = deferred();
  const b = new Plain(logger, 'b');
  b.start = (): Promise<void> => bStartGate.promise;
  await manager.registerComponent(a);
  await manager.registerComponent(b);

  const bStart = manager.startComponent('b');
  const aStart = manager.startComponent('a');
  await sleep(5);

  // `a` failed to attach and is being stopped again; `b` comes up meanwhile.
  bStartGate.resolve();
  const bResult = await bStart;
  stopGate.resolve();
  const aResult = await aStart;

  expect(aResult.code).toBe('signal_attach_failed');
  expect(bResult.success).toBe(true);
  expect(manager.isComponentRunning('b')).toBe(true);
  expect(signals.isAttached()).toBe(true);
});

test('a clean pass detaches signals before shutdown-completed listeners run', async () => {
  const { logger, manager } = setup({ detachSignalsOnStop: true });
  const signals = fakeSignals(manager);
  await manager.registerComponent(new Plain(logger, 'a'));
  await manager.startAllComponents();
  manager.attachSignals();

  const attachedInListener: boolean[] = [];
  manager.once('lifecycle-manager:shutdown-completed', () => {
    attachedInListener.push(signals.isAttached());
    // A listener that attaches again is not undone once the pass ends.
    manager.attachSignals();
  });

  const result = await manager.stopAllComponents();

  expect(result.success).toBe(true);
  expect(attachedInListener).toEqual([false]);
  expect(signals.isAttached()).toBe(true);
});

test('stopping the last running component while another starts keeps signals', async () => {
  const { logger, manager } = setup({ detachSignalsOnStop: true });
  const signals = fakeSignals(manager);
  const startGate = deferred();
  const b = new Plain(logger, 'b');
  b.start = (): Promise<void> => startGate.promise;
  await manager.registerComponent(new Plain(logger, 'a'));
  await manager.registerComponent(b);
  await manager.startComponent('a');
  manager.attachSignals();

  const bStart = manager.startComponent('b');
  await manager.stopComponent('a');

  // `b` is still starting: it may yet be running, so the handlers stay.
  expect(signals.isAttached()).toBe(true);

  startGate.resolve();
  expect((await bStart).success).toBe(true);
  expect(signals.isAttached()).toBe(true);
});

test('a detach deferred for an in-flight start runs once that start fails', async () => {
  const { logger, manager } = setup({ detachSignalsOnStop: true });
  const signals = fakeSignals(manager);
  const startGate = deferred();
  const b = new Plain(logger, 'b');
  b.start = (): Promise<void> => startGate.promise;
  await manager.registerComponent(new Plain(logger, 'a'));
  await manager.registerComponent(b);
  await manager.startComponent('a');
  manager.attachSignals();

  const bStart = manager.startComponent('b');
  await manager.stopComponent('a');
  expect(signals.isAttached()).toBe(true);

  startGate.reject(new Error('no'));
  expect((await bStart).success).toBe(false);
  expect(signals.isAttached()).toBe(false);
});

test('logger.exit() from onForceShutdown exits without waiting out the pass', async () => {
  const stopGate = deferred();
  const { logger, manager } = setup({
    enableLoggerExitHook: true,
    shutdownOptions: { timeoutMS: 5000 },
    repeatedShutdownRequestPolicy: {
      forceAfterCount: 1,
      onForceShutdown: (): void => {
        logger.exit(1);
      },
    },
  });
  const a = new Plain(logger, 'a');
  a.stop = (): Promise<void> => stopGate.promise;
  await manager.registerComponent(a);
  await manager.startAllComponents();

  try {
    sendSignal(manager, 'SIGINT');
    await sleep(5);
    sendSignal(manager, 'SIGINT');
    await sleep(20);

    // The pass is still waiting on `stop()`, but the force already exited.
    expect(manager.getSystemState()).toBe('shutting-down');
    expect(logger.didExit).toBe(true);
  } finally {
    stopGate.resolve();
    await sleep(10);
  }
});

test('logger.exit() from a signal:shutdown listener still waits for the shutdown', async () => {
  const { logger, manager } = setup({ enableLoggerExitHook: true });
  const stopGate = deferred();
  const a = new Plain(logger, 'a');
  a.stop = (): Promise<void> => stopGate.promise;
  await manager.registerComponent(a);
  await manager.startAllComponents();

  manager.on('signal:shutdown', (data: { isAlreadyShuttingDown: boolean }) => {
    if (!data.isAlreadyShuttingDown) {
      logger.exit(0);
    }
  });

  try {
    sendSignal(manager, 'SIGTERM');
    await sleep(20);

    // Not a force: the exit waits for the components to stop.
    expect(logger.didExit).toBe(false);
  } finally {
    stopGate.resolve();
    await sleep(10);
  }

  expect(logger.didExit).toBe(true);
});

test('a component that stops from its started listener does not get signals attached', async () => {
  const { logger, manager } = setup({
    attachSignalsOnStart: true,
    detachSignalsOnStop: true,
  });
  const signals = fakeSignals(manager);

  class Reporter extends Plain {
    public crash(): boolean {
      return this.reportUnexpectedStop(new Error('crashed'));
    }
  }

  const a = new Reporter(logger, 'a');
  await manager.registerComponent(a);
  manager.once('component:started', () => {
    a.crash();
  });

  await manager.startComponent('a');

  expect(manager.isComponentRunning('a')).toBe(false);
  expect(signals.isAttached()).toBe(false);
});

test('an auto-start registered from signals-attached is left to the bulk startup', async () => {
  const { logger, manager } = setup({ attachSignalsBeforeStartup: true });
  manager.attachSignals = (): void => {
    fakeAttachedSignals(manager);
    (
      manager as unknown as {
        lifecycleEvents: { lifecycleManagerSignalsAttached: () => void };
      }
    ).lifecycleEvents.lifecycleManagerSignalsAttached();
  };
  const y = new Plain(logger, 'y');
  let startCalls = 0;
  y.start = (): Promise<void> => {
    startCalls++;
    return sleep(10);
  };
  await manager.registerComponent(new Plain(logger, 'a'));

  const registrations: Promise<unknown>[] = [];
  const registeredEvents: Array<{ autoStartDeferred?: boolean }> = [];
  manager.on(
    'component:registered',
    (event: { name: string; autoStartDeferred?: boolean }) => {
      if (event.name === 'y') {
        registeredEvents.push(event);
      }
    },
  );
  manager.once('lifecycle-manager:signals-attached', () => {
    registrations.push(
      manager.insertComponentAt(y, 'start', undefined, { autoStart: true }),
    );
  });

  const startup = await manager.startAllComponents();
  const [registration] = (await Promise.all(registrations)) as Array<{
    autoStartAttempted?: boolean;
    autoStartDeferred?: boolean;
  }>;

  expect(registration.autoStartAttempted).toBe(false);
  expect(registration.autoStartDeferred).toBe(true);
  expect(registeredEvents[0]?.autoStartDeferred).toBe(true);
  expect(startup.success).toBe(true);
  expect(startCalls).toBe(1);
  expect(manager.isComponentRunning('y')).toBe(true);
});

test('a signal handler is called with its component, not through its own bind', async () => {
  const { logger, manager } = setup();
  const a = new Plain(logger, 'a');
  const receivers: unknown[] = [];
  const onReload = function (this: unknown): void {
    receivers.push(this);
  };
  Object.defineProperty(onReload, 'bind', {
    value: (): (() => void) => () => {
      receivers.push('hijacked');
    },
  });
  (a as unknown as { onReload: () => void }).onReload = onReload;
  await manager.registerComponent(a);
  await manager.startComponent('a');

  await manager.triggerReload();

  expect(receivers).toEqual([a]);
});

test('a deferred auto-start left by a failed signal attach is warned about', async () => {
  const sink = new ArraySink();
  const logger = new Logger({ sinks: [sink], callProcessExit: false });
  const manager = new LifecycleManager({
    logger,
    shutdownWarningTimeoutMS: -1,
    attachSignalsBeforeStartup: true,
  });
  await manager.registerComponent(new Plain(logger, 'a'));
  let registration: Promise<{ autoStartDeferred?: boolean }> | undefined;
  // The attach's failure is where caller code runs - a sink, here the stub itself -
  // and registers an auto-start the startup will never reach.
  manager.attachSignals = (): void => {
    registration = manager.registerComponent(new Plain(logger, 'late'), {
      autoStart: true,
    });
    throw new Error('attach failed');
  };

  const { release } = claimReports();
  let startup;

  try {
    startup = await manager.startAllComponents();
  } finally {
    release();
  }

  expect(startup.code).toBe('signal_attach_failed');
  expect((await registration)?.autoStartDeferred).toBe(true);
  expect(
    sink.logs.some((log) =>
      log.message.includes('deferred auto-starts were not attempted'),
    ),
  ).toBe(true);
});

test('a startup retried from signals-detached keeps its own startup record', async () => {
  const { logger, manager } = setup({
    attachSignalsBeforeStartup: true,
    detachSignalsOnStop: true,
  });
  const signals = fakeSignals(manager);
  const gate = deferred();
  const a = new Plain(logger, 'a');
  let aStarts = 0;
  a.start = (): Promise<void> => {
    aStarts++;

    return aStarts === 1
      ? Promise.reject(new Error('first start fails'))
      : gate.promise;
  };
  await manager.registerComponent(a);

  // Stands in for a `signals-detached` listener, which runs inside the detach.
  let retry: Promise<{ success: boolean }> | undefined;
  manager.detachSignals = (): void => {
    (
      manager as unknown as { state: { processSignalManager: unknown } }
    ).state.processSignalManager = undefined;
    retry ??= manager.startAllComponents();
  };

  const first = await manager.startAllComponents();

  expect(first.success).toBe(false);
  expect(retry).toBeDefined();
  expect(signals.attachCalls()).toBe(2);

  // Registered while the retry is starting `a`: it joins the retry.
  const registration = await manager.insertComponentAt(
    new Plain(logger, 'y'),
    'end',
    undefined,
    { autoStart: true },
  );
  gate.resolve();
  const second = await retry;

  // The retry retains its own follow-up queue until its gate opens.
  expect(registration.autoStartDeferred).toBe(true);
  expect(registration.autoStartAttempted).toBe(false);
  expect(second?.success).toBe(true);
  expect(manager.isComponentRunning('y')).toBe(true);
});

test('a startup retried from the auto-detach log line keeps its signals', async () => {
  let retry: Promise<{ success: boolean }> | undefined;
  // Filled in below: the sink needs the manager the logger is handed to.
  const holder: { manager?: LifecycleManager } = {};
  const logger = new Logger({
    sinks: [
      {
        write: (entry: { message: string }): void => {
          if (entry.message.includes('Auto-detached process signals')) {
            retry ??= holder.manager?.startAllComponents();
          }
        },
      },
    ],
    callProcessExit: false,
  });
  const manager = new LifecycleManager({
    logger,
    shutdownWarningTimeoutMS: -1,
    attachSignalsBeforeStartup: true,
    detachSignalsOnStop: true,
  });
  holder.manager = manager;
  const signals = fakeSignals(manager);
  const a = new Plain(logger, 'a');
  let aStarts = 0;
  a.start = (): Promise<void> => {
    aStarts++;

    return aStarts === 1
      ? Promise.reject(new Error('first start fails'))
      : Promise.resolve();
  };
  await manager.registerComponent(a);

  const first = await manager.startAllComponents();
  const second = await retry;

  expect(first.success).toBe(false);
  expect(second?.success).toBe(true);
  expect(manager.isComponentRunning('a')).toBe(true);
  // The failed startup's detach did not land on top of the retry's handlers.
  expect(signals.isAttached()).toBe(true);
});

test('no auto-detached line once a signals-detached listener attached them again', async () => {
  const sink = new ArraySink();
  const logger = new Logger({ sinks: [sink], callProcessExit: false });
  const manager = new LifecycleManager({
    logger,
    shutdownWarningTimeoutMS: -1,
    attachSignalsBeforeStartup: true,
    detachSignalsOnStop: true,
  });
  const signals = fakeSignals(manager);
  const a = new Plain(logger, 'a');
  let aStarts = 0;
  a.start = (): Promise<void> => {
    aStarts++;

    return aStarts === 1
      ? Promise.reject(new Error('first start fails'))
      : Promise.resolve();
  };
  await manager.registerComponent(a);

  // Stands in for a `signals-detached` listener, which runs inside the detach.
  let retry: Promise<{ success: boolean }> | undefined;
  manager.detachSignals = (): void => {
    (
      manager as unknown as { state: { processSignalManager: unknown } }
    ).state.processSignalManager = undefined;
    retry ??= manager.startAllComponents();
  };

  await manager.startAllComponents();
  await retry;

  expect(signals.attachCalls()).toBe(2);
  expect(
    sink.logs.some((log) =>
      log.message.includes('Auto-detached process signals'),
    ),
  ).toBe(false);
});

test('the logger exit hook waits for a shutdown its own log line started', async () => {
  // eslint-disable-next-line prefer-const -- assigned after the sink that reads it
  let manager!: LifecycleManager;
  let isArmed = false;
  const logger = new Logger({
    sinks: [
      {
        write: (entry): void => {
          if (
            isArmed &&
            entry.message === 'Logger exit triggered, stopping components...'
          ) {
            void manager.stopAllComponents();
          }
        },
      },
    ],
    callProcessExit: false,
  });
  manager = new LifecycleManager({
    logger,
    shutdownWarningTimeoutMS: -1,
    enableLoggerExitHook: true,
  });
  const stopGate = deferred();
  const a = new Plain(logger, 'a');
  a.stop = (): Promise<void> => stopGate.promise;
  await manager.registerComponent(a);
  await manager.startAllComponents();

  isArmed = true;
  logger.exit(2);
  await sleep(20);
  expect(manager.getSystemState()).toBe('shutting-down');
  expect(logger.didExit).toBe(false);

  stopGate.resolve();
  await sleep(20);
  expect(logger.didExit).toBe(true);
});

test('a logger exit refused by a shutdown its own log line started waits for that pass as a stay-down', async () => {
  // eslint-disable-next-line prefer-const -- assigned after the sink that reads it
  let manager!: LifecycleManager;
  let isArmed = false;
  const logger = new Logger({
    sinks: [
      {
        write: (entry): void => {
          if (
            isArmed &&
            entry.message === 'Logger exit triggered, stopping components...'
          ) {
            void manager.stopAllComponents();
          }
        },
      },
    ],
    callProcessExit: false,
  });
  manager = new LifecycleManager({
    logger,
    shutdownWarningTimeoutMS: -1,
    enableLoggerExitHook: true,
  });
  const internals = (
    manager as unknown as {
      state: {
        stayDownRequestCount: number;
        activeShutdownPass: { shutdownRequested: boolean } | null;
      };
    }
  ).state;
  const stopGate = deferred();
  const a = new Plain(logger, 'a');
  a.stop = (): Promise<void> => stopGate.promise;
  await manager.registerComponent(a);
  await manager.startAllComponents();
  const countBefore = internals.stayDownRequestCount;

  isArmed = true;
  logger.exit(2);
  await sleep(20);
  expect(manager.getSystemState()).toBe('shutting-down');

  // The pass the sink started asks to stay down, and so does the exit it refused,
  // which waits for it. The count is only ever compared for a change, so noting the
  // exit on the same pass again changes nothing.
  expect(internals.activeShutdownPass?.shutdownRequested).toBe(true);
  expect(internals.stayDownRequestCount).toBeGreaterThan(countBefore);
  expect(logger.didExit).toBe(false);

  stopGate.resolve();
  await sleep(20);
  expect(logger.didExit).toBe(true);
});

test('a logger exit refused by one pass records its stay-down on the restart pass it waits for', async () => {
  const logger = new Logger({
    sinks: [new ArraySink()],
    callProcessExit: false,
  });
  const manager = new LifecycleManager({
    logger,
    shutdownWarningTimeoutMS: -1,
    enableLoggerExitHook: true,
  });
  // Every stop of it fails until its force handler is replaced below.
  const a = new Stalls(logger, 'a');
  await manager.registerComponent(a);
  await manager.startAllComponents();
  const restartForceStarted = deferred();
  const restartForceGate = deferred();

  // The exit's own `stopAllComponents()` is refused by a pass that is already running.
  // That pass leaves `a` stalled, and a restart's stop phase - which retries a stalled
  // component, here with a force handler held on a gate - starts before the exit hook
  // reads the refusal, so the exit waits for the restart's pass instead.
  const stopAllComponents = manager.stopAllComponents.bind(manager);
  let restart: ReturnType<LifecycleManager['restartAllComponents']> | undefined;
  // Checked below: a check that failed in here would only reach the exit hook.
  let didFirstPassSucceed: boolean | undefined;
  let stalledAfterFirstPass: string[] | undefined;
  let stateAtRefusal: string | undefined;
  manager.stopAllComponents = (options) => {
    manager.stopAllComponents = stopAllComponents;
    const firstPass = stopAllComponents();
    const refused = stopAllComponents(options);

    return (async () => {
      const result = await refused;
      didFirstPassSucceed = (await firstPass).success;
      stalledAfterFirstPass = manager.getStalledComponentNames();
      (
        a as unknown as { onShutdownForce: () => Promise<void> }
      ).onShutdownForce = (): Promise<void> => {
        restartForceStarted.resolve();
        return restartForceGate.promise;
      };
      restart = manager.restartAllComponents();
      await restartForceStarted.promise;
      stateAtRefusal = manager.getSystemState();

      return result;
    })();
  };

  logger.exit(2);
  await restartForceStarted.promise;
  await sleep(30);
  expect(didFirstPassSucceed).toBe(false);
  expect(stalledAfterFirstPass).toEqual(['a']);
  expect(stateAtRefusal).toBe('shutting-down');
  expect(restart).toBeDefined();
  expect(logger.didExit).toBe(false);

  restartForceGate.resolve();
  const restartResult = await restart;
  expect(restartResult?.shutdownResult.success).toBe(true);
  expect(restartResult?.startupSkippedByShutdownRequest).toBe(true);
  expect(manager.isComponentRunning('a')).toBe(false);
  await sleep(20);
  expect(logger.didExit).toBe(true);
});

test('a real signals-detached listener reattaches before the auto-detach log decision', async () => {
  const messages: string[] = [];
  const logger = new Logger({
    sinks: [
      {
        write: (entry) => {
          messages.push(entry.message);
        },
      },
    ],
    callProcessExit: false,
  });
  const manager = new LifecycleManager({
    logger,
    attachSignalsOnStart: true,
    detachSignalsOnStop: true,
  });
  const a = new Plain(logger, 'a');
  await manager.registerComponent(a);
  await manager.startComponent('a');
  manager.once('lifecycle-manager:signals-detached', () =>
    manager.attachSignals(),
  );
  try {
    await manager.stopComponent('a');
    expect(manager.getSignalStatus().isAttached).toBe(true);
    expect(
      messages.some((line) => line.includes('Auto-detached process signals')),
    ).toBe(false);
  } finally {
    manager.detachSignals();
  }
});

test('a listener that reattaches from a detach cleanup report follows signals-detached', async () => {
  const { manager } = setup();
  manager.attachSignals();
  const events: string[] = [];
  manager.on('lifecycle-manager:signals-attached', () => {
    events.push('attached');
  });
  manager.on('lifecycle-manager:signals-detached', () => {
    events.push('detached');
  });

  // Two removals fail, so detach has a later failure to report after it throws.
  const originalOff = process.off.bind(process);
  const failure = new Error('off failed');
  const failingSignals = new Set(['SIGINT', 'SIGTERM']);
  const offSpy = spyOn(process, 'off').mockImplementation(((
    event: string,
    listener: (...args: unknown[]) => void,
  ) => {
    originalOff(event, listener);
    if (failingSignals.delete(event)) {
      throw failure;
    }
    return process;
  }) as typeof process.off);

  let didReattach = false;
  const onGlobalError = (event: Event): void => {
    event.preventDefault();
    if (!didReattach) {
      didReattach = true;
      manager.attachSignals();
    }
  };
  globalThis.addEventListener('error', onGlobalError);

  try {
    try {
      expect(() => manager.detachSignals()).toThrow(failure);
    } finally {
      offSpy.mockRestore();
    }
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(didReattach).toBe(true);
    expect(manager.getSignalStatus().isAttached).toBe(true);
    expect(events).toEqual(['detached', 'attached']);
  } finally {
    globalThis.removeEventListener('error', onGlobalError);
    manager.detachSignals();
  }
});

describe('signals while a timed-out start is still pending, without keepStuckDependencies', () => {
  // Attached by the caller, not by `attachSignalsOnStart`. They come off as `db`, the last
  // component up, stops.
  async function stopAllBesideLateStart(
    manager: LifecycleManager,
    logger: Logger,
    component: LateStart,
  ): Promise<void> {
    await manager.registerComponent(new Plain(logger, 'db'));
    await manager.registerComponent(component);
    manager.attachSignals();
    await manager.startComponent('db');
    expect((await manager.startComponent('late')).code).toBe(
      'component_startup_timeout',
    );
    expect(manager.getSignalStatus().isAttached).toBe(true);
    expect((await manager.stopComponent('db')).success).toBe(true);
    expect(manager.getSignalStatus().isAttached).toBe(false);
  }

  test('come off as nothing is left, and are back for a late start whose cleanup stalls', async () => {
    const { logger, manager } = setup({
      detachSignalsOnStop: true,
      keepStuckDependencies: false,
    });
    const signals = fakeSignals(manager);
    const component = new LateStart(logger);
    await stopAllBesideLateStart(manager, logger, component);

    component.gate.resolve();
    expect(await stateWithin(manager, 'late', 'stalled', testMS(400))).toBe(
      'stalled',
    );
    // Long enough for a wrong detach to show.
    await sleep(testMS(20));
    expect(signals.isAttached()).toBe(true);
    expect(signals.detachCalls()).toBe(1);
  });

  test('come off again once the late start is cleaned up', async () => {
    const { logger, manager } = setup({
      detachSignalsOnStop: true,
      keepStuckDependencies: false,
    });
    const signals = fakeSignals(manager);
    const component = new LateStart(logger);
    let wasAttachedInStop = false;
    component.stop = () => {
      wasAttachedInStop = signals.isAttached();
      return Promise.resolve();
    };
    await stopAllBesideLateStart(manager, logger, component);

    component.gate.resolve();
    await sleep(20);

    expect(wasAttachedInStop).toBe(true);
    expect(signals.isAttached()).toBe(false);
  });

  test('are back for a late start when the automatic detach threw after taking them off', async () => {
    const { logger, manager } = setup({
      detachSignalsOnStop: true,
      keepStuckDependencies: false,
    });
    const signals = fakeSignals(manager);
    const detach = manager.detachSignals.bind(manager);
    manager.detachSignals = () => {
      detach();
      throw new Error('listener removal failed');
    };
    const { release } = claimReports();
    try {
      const component = new LateStart(logger);
      await stopAllBesideLateStart(manager, logger, component);
      component.gate.resolve();
      expect(await stateWithin(manager, 'late', 'stalled', testMS(400))).toBe(
        'stalled',
      );
      // Long enough for a wrong detach to show.
      await sleep(testMS(20));
      expect(signals.isAttached()).toBe(true);
    } finally {
      release();
    }
  });

  test('stay off for a late start once the caller has detached them', async () => {
    const { logger, manager } = setup({
      detachSignalsOnStop: true,
      keepStuckDependencies: false,
    });
    const component = new LateStart(logger);
    try {
      await stopAllBesideLateStart(manager, logger, component);
      manager.detachSignals();

      component.gate.resolve();
      expect(await stateWithin(manager, 'late', 'stalled', testMS(400))).toBe(
        'stalled',
      );
      // Long enough for a wrong attach to show.
      await sleep(testMS(20));
      expect(manager.getSignalStatus().isAttached).toBe(false);
    } finally {
      manager.detachSignals();
    }
  });

  test('stay attached while another component is stalled', async () => {
    const { logger, manager } = setup({
      detachSignalsOnStop: true,
      keepStuckDependencies: false,
    });
    const signals = fakeSignals(manager);
    const stuck = new LateStart(logger, 'stuck');
    stuck.gate.resolve();
    await manager.registerComponent(stuck);
    await manager.registerComponent(new LateStart(logger));
    manager.attachSignals();
    await manager.startComponent('stuck');
    await manager.startComponent('late');
    await manager.stopAllComponents({ keepStuckDependencies: false });

    expect(manager.getStalledComponentNames()).toEqual(['stuck']);
    expect(signals.isAttached()).toBe(true);
    expect(signals.detachCalls()).toBe(0);
  });

  test('come off after a failed shutdown that left only the start', async () => {
    const { logger, manager } = setup({
      detachSignalsOnStop: true,
      keepStuckDependencies: false,
    });
    const signals = fakeSignals(manager);
    await manager.registerComponent(new Plain(logger, 'db'));
    await manager.registerComponent(new LateStart(logger));
    manager.attachSignals();
    await manager.startComponent('db');
    await manager.startComponent('late');
    expect(signals.isAttached()).toBe(true);

    expect((await manager.stopAllComponents()).code).toBe('cleanup_incomplete');
    expect(signals.isAttached()).toBe(false);
  });
});

describe('a shutdown signal counted against a running pass with an armed window', () => {
  test('neither refreshes the window nor reports it as armed after failure', async () => {
    const forced: ForceShutdownContext[] = [];
    const { logger, manager } = setup({
      repeatedShutdownRequestPolicy: {
        forceAfterCount: 1,
        withinMS: 10_000,
        onForceShutdown: (context) => {
          forced.push(context);
        },
      },
    });
    const component = new Plain(logger, 'a');
    const stop = deferred();
    component.stop = (): Promise<void> => stop.promise;
    await manager.registerComponent(component);
    await manager.startAllComponents();

    const shutdown = manager.stopAllComponents();
    try {
      // As a failed pass leaves it just before its latch comes down.
      const core = coreOf(manager);
      const internals = core.state;
      const armedUntil = Date.now() + 60_000;
      internals.repeatedShutdownRequestState.remainsArmedUntil = armedUntil;

      sendSignal(manager, 'SIGINT');

      expect(
        (
          core.shutdownEscalation as unknown as {
            repeatedShutdownExpiryTimer: unknown;
          }
        ).repeatedShutdownExpiryTimer,
      ).toBeNull();
      expect(internals.repeatedShutdownRequestState.remainsArmedUntil).toBe(
        armedUntil,
      );
      expect(forced).toHaveLength(1);
      expect(forced[0]).toMatchObject({
        isShuttingDown: true,
        wasArmedAfterFailure: false,
      });
    } finally {
      stop.resolve();
      await shutdown;
    }
  });
});

describe('logger exit: a repeat made as the leading exit ends', () => {
  // `depth` microtasks after the `shutdown-completed` listener: the leading exit's hook
  // resumes only a few microtasks after its pass released the latch, and a repeat made
  // in that gap was told to wait for an exit that was already over.
  for (const depth of [0, 1, 2]) {
    for (const isDeferred of [false, true]) {
      test(`stops what a shutdown-completed listener started again (${isDeferred ? 'exit deferred behind a running pass' : 'exit runs its own pass'}, depth ${depth})`, async () => {
        const { logger, manager } = setup({ enableLoggerExitHook: true });
        const component = new Plain(logger, 'a');
        const stopGate = deferred();
        await manager.registerComponent(component);
        expect((await manager.startAllComponents()).success).toBe(true);

        let restart: Promise<StartupResult> | undefined;
        manager.on('lifecycle-manager:shutdown-completed', () => {
          if (restart !== undefined) {
            return;
          }
          const run = (remaining: number): void => {
            if (remaining > 0) {
              queueMicrotask(() => run(remaining - 1));
              return;
            }
            restart = manager.startAllComponents();
            logger.exit(0);
          };
          queueMicrotask(() => run(depth));
        });

        if (isDeferred) {
          component.stop = () => stopGate.promise;
          void manager.stopAllComponents();
          // Deferred behind the running pass.
          logger.exit(0);
          stopGate.resolve();
        } else {
          logger.exit(0);
        }

        for (let i = 0; i < 100 && restart === undefined; i++) {
          await sleep(1);
        }
        expect(restart).toBeDefined();
        // The repeat led its own shutdown, which interrupted the startup the listener
        // began instead of leaving it running.
        expect((await restart)?.code).toBe('shutdown_in_progress');
        for (let i = 0; i < 100 && manager.getSystemState() !== 'ready'; i++) {
          await sleep(1);
        }
        expect(manager.getRunningComponentNames()).toEqual([]);
        expect(manager.getSystemState()).toBe('ready');
      });
    }
  }
});

test('a press counted on a cycle a log sink reset does not force shutdown', async () => {
  let forceCalls = 0;
  const { logger, manager } = setup({
    shutdownOptions: { timeoutMS: 100, retryStalled: false },
    repeatedShutdownRequestPolicy: {
      forceAfterCount: 1,
      withinMS: 5000,
      armedAfterFailureMS: 60_000,
      onForceShutdown: () => {
        forceCalls++;
      },
    },
  });
  const component = new Plain(logger, 'a');
  const stopGate = deferred();
  const stopped = deferred();
  component.stop = async () => {
    await stopGate.promise;
    stopped.resolve();
  };
  await manager.registerComponent(component);
  await manager.startAllComponents();
  // A timed-out pass arms the escalation window. Its stop then finishes, so a startup
  // is not refused for anything left behind.
  expect(
    (await manager.stopAllComponents({ timeoutMS: testMS(20) })).timedOut,
  ).toBe(true);
  stopGate.resolve();
  await stopped.promise;
  await sleep(0);
  expect(manager.getComponentStatus('a')?.state).toBe('stopped');
  expect(manager.getShutdownEscalationStatus().isArmed).toBe(true);

  let startup: ReturnType<typeof manager.startAllComponents> | undefined;
  logger.addSink({
    write(entry) {
      if (
        startup === undefined &&
        entry.message.startsWith('Previous shutdown attempt finished')
      ) {
        // A fresh startup resets escalation under the request being counted.
        startup = manager.startAllComponents();
      }
    },
  });
  try {
    sendSignal(manager, 'SIGINT');
    expect(startup).toBeDefined();
    expect(forceCalls).toBe(0);
  } finally {
    await startup;
    while (manager.getSystemState() === 'shutting-down') {
      await sleep(5);
    }
    await logger.close();
  }
});

describe('component startup detach label', () => {
  test('a successful start whose started listener stops it is not called a failed startup', async () => {
    const sink = new ArraySink();
    const logger = new Logger({ sinks: [sink], callProcessExit: false });
    const manager = new LifecycleManager({
      logger,
      attachSignalsBeforeStartup: true,
      detachSignalsOnStop: true,
      shutdownWarningTimeoutMS: -1,
    });
    const signals = fakeSignals(manager);
    const a = new Plain(logger, 'a');
    await manager.registerComponent(a);
    manager.once('component:started', () => {
      reportUnexpectedStop(a);
    });

    const result = await manager.startComponent('a');

    expect(result.success).toBe(true);
    expect(signals.isAttached()).toBe(false);
    const detachMessages = sink.logs
      .map((entry) => entry.message)
      .filter((message) => message.startsWith('Auto-detached process signals'));
    expect(detachMessages).toHaveLength(1);
    expect(detachMessages[0]).not.toContain('failed component startup');
  });
});

test('a start finishing after a timed-out shutdown pass names its detach as interrupted', async () => {
  const sink = new ArraySink();
  const logger = new Logger({ sinks: [sink], callProcessExit: false });
  const manager = new LifecycleManager({
    logger,
    attachSignalsBeforeStartup: true,
    detachSignalsOnStop: true,
    shutdownWarningTimeoutMS: -1,
  });
  const signals = fakeSignals(manager);
  const a = new Plain(logger, 'a');
  let releaseStart!: () => void;
  a.start = (): Promise<void> =>
    new Promise<void>((resolve) => {
      releaseStart = resolve;
    });
  await manager.registerComponent(a);

  const start = manager.startComponent('a');
  await sleep(1);
  const shutdown = await manager.stopAllComponents({ timeoutMS: 5 });
  expect(shutdown.timedOut).toBe(true);
  releaseStart();
  const result = await start;

  expect(result.code).toBe('shutdown_in_progress');
  expect(signals.isAttached()).toBe(false);
  const detachMessages = sink.logs
    .map((entry) => entry.message)
    .filter((message) => message.startsWith('Auto-detached process signals'));
  expect(
    detachMessages.some((message) =>
      message.includes('failed component startup'),
    ),
  ).toBe(false);
});

describe('the detach a clean shutdown pass runs', () => {
  function setupDetaching() {
    const sink = new ArraySink();
    const logger = new Logger({ sinks: [sink], callProcessExit: false });
    const manager = new LifecycleManager({
      logger,
      detachSignalsOnStop: true,
      shutdownWarningTimeoutMS: -1,
    });
    const signals = fakeSignals(manager);
    const detachLines = (): string[] =>
      sink.logs
        .map((entry) => entry.message)
        .filter((message) => message.startsWith('Auto-detached'));
    return { logger, manager, signals, detachLines };
  }

  test('is the one the last stop deferred, logged as that stop', async () => {
    const { logger, manager, signals, detachLines } = setupDetaching();
    await manager.registerComponent(new Plain(logger, 'a'));
    await manager.startAllComponents();
    manager.attachSignals();

    const result = await manager.stopAllComponents();

    expect(result.success).toBe(true);
    expect(signals.isAttached()).toBe(false);
    expect(signals.detachCalls()).toBe(1);
    expect(detachLines()).toEqual([
      LIFECYCLE_MANAGER_LOG_AUTO_DETACH_LAST_COMPONENT_STOP,
    ]);
  });

  test('leaves handlers alone when the pass stopped nothing', async () => {
    const { manager, signals } = setupDetaching();
    manager.attachSignals();

    const result = await manager.stopAllComponents();

    expect(result.success).toBe(true);
    expect(signals.isAttached()).toBe(true);
    expect(signals.detachCalls()).toBe(0);
  });

  test('is superseded by an attach made after the stop deferred it', async () => {
    const { logger, manager, signals } = setupDetaching();
    await manager.registerComponent(new Plain(logger, 'a'));
    await manager.startAllComponents();
    manager.attachSignals();
    manager.once('component:stopped', () => {
      // The real `attachSignals()`: already attached, it only supersedes the detach.
      LifecycleManager.prototype.attachSignals.call(manager);
    });

    const result = await manager.stopAllComponents();

    expect(result.success).toBe(true);
    expect(signals.isAttached()).toBe(true);
    expect(signals.detachCalls()).toBe(0);
  });
});

test('a member refused for a logger exit with no shutdown pass rolls back what started', async () => {
  const { logger, manager } = setup();
  const a = new Plain(logger, 'a');
  const b = new Plain(logger, 'b');
  await manager.registerComponent(a);
  await manager.registerComponent(b);
  const loggerExit = coreOf(manager).loggerExit;
  const isLoggerExitInProgress =
    loggerExit.isLoggerExitInProgress.bind(loggerExit);
  // From once `a` is up: `b`'s start meets the process-exiting gate, and no shutdown
  // pass begins to own what this startup started.
  manager.once('component:started', () => {
    loggerExit.isLoggerExitInProgress = (): boolean => true;
  });

  try {
    const result = await manager.startAllComponents();
    expect(result).toMatchObject({
      success: false,
      code: 'shutdown_in_progress',
      reason: LIFECYCLE_MANAGER_MESSAGE_PROCESS_EXITING,
      startedComponents: [],
    });
    expect(manager.isComponentRunning('a')).toBe(false);
    expect(manager.getComponentStatus('a')?.state).toBe('stopped');
  } finally {
    loggerExit.isLoggerExitInProgress = isLoggerExitInProgress;
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('signals a start attached are detached when its claim crashes after the attach', async () => {
  const { logger, manager } = setup({
    attachSignalsBeforeStartup: true,
    detachSignalsOnStop: true,
  });
  const signals = fakeSignals(manager);
  const a = new Plain(logger, 'a');
  await manager.registerComponent(a);
  const settlements = coreOf(manager).startSettlements;
  const recordStartAttempt = settlements.recordStartAttempt.bind(settlements);
  settlements.recordStartAttempt = (): never => {
    throw new Error('claim bookkeeping exploded');
  };

  const { reports, release } = claimReports();
  try {
    const result = await manager.startComponent('a');
    expect(result).toMatchObject({
      success: false,
      code: 'operation_crashed',
    });
    expect(hasReport(reports, 'component start')).toBe(true);
    expect(signals.attachCalls()).toBe(1);
    expect(signals.isAttached()).toBe(false);
    expect(manager.getComponentStatus('a')?.state).toBe('registered');
  } finally {
    settlements.recordStartAttempt = recordStartAttempt;
    release();
    await logger.close();
  }
});

test('a detach that throws after a crashed claim is reported on its own, not in place of the crash', async () => {
  const { logger, manager } = setup({
    attachSignalsBeforeStartup: true,
    detachSignalsOnStop: true,
  });
  fakeSignals(manager);
  const a = new Plain(logger, 'a');
  await manager.registerComponent(a);
  const core = coreOf(manager);
  const settlements = core.startSettlements;
  const recordStartAttempt = settlements.recordStartAttempt.bind(settlements);
  const crash = new Error('claim bookkeeping exploded');
  settlements.recordStartAttempt = (): never => {
    throw crash;
  };
  const detachSignalsIfIdle = core.signals.detachSignalsIfIdle.bind(
    core.signals,
  );
  core.signals.detachSignalsIfIdle = (trigger, options): void => {
    if (trigger === 'crashed component startup') {
      throw new Error('detach exploded');
    }
    detachSignalsIfIdle(trigger, options);
  };

  const { reports, release } = claimReports();
  try {
    const result = await manager.startComponent('a');
    expect(result).toMatchObject({
      success: false,
      code: 'operation_crashed',
      error: crash,
    });
    expect(hasReport(reports, 'crashed start signal detach')).toBe(true);
    expect(manager.getComponentStatus('a')?.state).toBe('registered');
  } finally {
    settlements.recordStartAttempt = recordStartAttempt;
    core.signals.detachSignalsIfIdle = detachSignalsIfIdle;
    release();
    await logger.close();
  }
});

describe('repeated shutdown escalation', () => {
  test('an armed press is reported as armed when a signal:shutdown listener starts the retry', async () => {
    const forced: ForceShutdownContext[] = [];
    const { logger, manager } = setup({
      repeatedShutdownRequestPolicy: {
        forceAfterCount: 1,
        withinMS: 10_000,
        armedAfterFailureMS: 10_000,
        onForceShutdown: (context) => {
          forced.push(context);
        },
      },
    });
    await manager.registerComponent(new Stalls(logger, 'bad'));
    await manager.startAllComponents();

    let completed = new Promise<void>((resolve) => {
      manager.once('lifecycle-manager:shutdown-completed', () => resolve());
    });
    sendSignal(manager, 'SIGTERM');
    await completed;
    expect(manager.getShutdownEscalationStatus().isArmed).toBe(true);

    const signals: unknown[] = [];
    let retry: Promise<unknown> | undefined;
    manager.on('signal:shutdown', (payload) => {
      signals.push(payload);
      retry ??= manager.stopAllComponents();
    });
    completed = new Promise<void>((resolve) => {
      manager.once('lifecycle-manager:shutdown-completed', () => resolve());
    });
    sendSignal(manager, 'SIGTERM');
    await completed;
    await retry;

    expect(forced).toHaveLength(1);
    expect(forced[0]).toMatchObject({
      requestCount: 1,
      isShuttingDown: false,
      wasArmedAfterFailure: true,
    });
    expect(signals).toEqual([
      { method: 'SIGTERM', isAlreadyShuttingDown: false },
    ]);
  });
});

test('auto-starts abandoned by a failed startup are not lost to a startup its detach began', async () => {
  const sink = new ArraySink();
  // eslint-disable-next-line prefer-const -- assigned after the sink that reads it
  let manager!: LifecycleManager;
  let followUp: ReturnType<LifecycleManager['startAllComponents']> | undefined;
  const logger = new Logger({
    sinks: [
      sink,
      {
        write: (entry): void => {
          if (
            followUp === undefined &&
            entry.message ===
              'Auto-detached process signals after failed bulk startup'
          ) {
            followUp = manager.startAllComponents();
          }
        },
      },
    ],
    callProcessExit: false,
  });
  manager = new LifecycleManager({
    logger,
    attachSignalsBeforeStartup: true,
    detachSignalsOnStop: true,
    shutdownWarningTimeoutMS: -1,
  });
  fakeSignals(manager);
  const bad = new Plain(logger, 'bad');
  const deferredStart = new Plain(logger, 'deferred');
  let deferredStarts = 0;
  deferredStart.start = (): Promise<void> => {
    deferredStarts++;
    return Promise.resolve();
  };
  let badStarts = 0;
  bad.start = async (): Promise<void> => {
    if (++badStarts === 1) {
      await manager.registerComponent(deferredStart, { autoStart: true });
    }
    throw new Error('bad start');
  };
  await manager.registerComponent(bad);

  try {
    const first = await manager.startAllComponents();
    expect(first.code).toBe('required_component_failed');
    expect(followUp).toBeDefined();
    const second = await followUp;
    expect(second?.code).toBe('required_component_failed');
    await sleep(1);

    // Neither startup reached it, so one of them says so.
    expect(deferredStarts).toBe(0);
    const warnings = sink.logs.filter((entry) =>
      entry.message.includes('deferred auto-starts were not attempted'),
    );
    expect(warnings).toHaveLength(1);
    expect(warnings[0].params?.components).toEqual(['deferred']);
  } finally {
    manager.detachSignals();
    await manager.stopAllComponents();
  }
});

test('a refused start attempt runs a detach deferred while it held its claim', async () => {
  const { logger, manager } = setup({
    attachSignalsBeforeStartup: true,
    detachSignalsOnStop: true,
  });
  const signals = fakeSignals(manager);
  const fakeAttach = manager.attachSignals.bind(manager);
  let shouldFailAttach = false;
  manager.attachSignals = (): void => {
    if (shouldFailAttach) {
      throw new Error('attach failed');
    }
    fakeAttach();
  };
  await manager.registerComponent(new Plain(logger, 'a'));
  await manager.registerComponent(new Plain(logger, 'other'));
  logger.addSink({
    write: (entry): void => {
      if (
        !shouldFailAttach &&
        entry.message === 'Auto-attaching process signals on component startup'
      ) {
        // Caller code under the claim: handlers attached, then the last other
        // component removed - its detach waits on this attempt's `starting`.
        fakeAttach();
        shouldFailAttach = true;
        void manager.unregisterComponent('other', { stopIfRunning: false });
      }
    },
  });

  const result = await manager.startComponent('a');

  expect(result.code).toBe('signal_attach_failed');
  expect(manager.getComponentStatus('a')?.state).toBe('registered');
  expect(manager.hasComponent('other')).toBe(false);
  expect(signals.isAttached()).toBe(false);
});

test('a signal reseeding a cleared cycle mid-pass is not logged as a restart', async () => {
  const sink = new ArraySink();
  const logger = new Logger({ sinks: [sink], callProcessExit: false });
  const manager = new LifecycleManager({
    logger,
    shutdownWarningTimeoutMS: -1,
    repeatedShutdownRequestPolicy: {
      forceAfterCount: 3,
      withinMS: 1000,
      onForceShutdown: () => {},
    },
  });
  const component = new Plain(logger, 'a');
  const stop = deferred();
  component.stop = (): Promise<void> => stop.promise;
  await manager.registerComponent(component);
  await manager.startAllComponents();

  const shutdown = manager.stopAllComponents();
  // The pass's cycle is cleared under it: a lapsed armed window, expired by the first
  // signal. That signal then finds no cycle on an ordinary pass and seeds one, and the
  // next counts against it.
  (
    manager as unknown as {
      state: { repeatedShutdownRequestState: { remainsArmedUntil: number } };
    }
  ).state.repeatedShutdownRequestState.remainsArmedUntil = Date.now() - 1;
  sendSignal(manager, 'SIGINT');
  expect(manager.getShutdownEscalationStatus().firstMethod).toBe('SIGINT');
  sendSignal(manager, 'SIGTERM');
  expect(manager.getShutdownEscalationStatus()).toMatchObject({
    firstMethod: 'SIGINT',
    requestCount: 1,
  });
  stop.resolve();
  await shutdown;

  const messages = sink.logs.map((entry) => entry.message);
  expect(messages).not.toContain('Shutdown signal received during restart');
  expect(messages).toContain(
    'Shutdown signal received during shutdown, starting its escalation cycle',
  );
  await logger.close();
});
