// Edge cases of startAllComponents(): auto-starts joining or deferred, rollback, completion, and shutdowns that interrupt it.
import { describe, test, expect } from 'bun:test';
import { sleep } from '../sleep';
import { Logger } from '../logger';
import { ArraySink } from '../logger/sinks/array';
import { LifecycleManager } from './lifecycle-manager';
import {
  claimReports,
  coreOf,
  deferred,
  fakeAttachedSignals,
  fakeSignals,
  Plain,
  setup,
} from './test-helpers';
import type { ComponentOperationResult } from './types';
import { BaseComponent } from './base-component';

// Makes the first `component:registered` emit throw - a failure after a registration
// has committed, which nothing in the manager produces on purpose.
function crashFirstRegisteredEvent(
  manager: LifecycleManager,
  // Only this component's event, when given.
  name?: string,
): void {
  const events = (
    manager as unknown as {
      lifecycleEvents: { componentRegistered: (...args: unknown[]) => void };
    }
  ).lifecycleEvents;
  const original = events.componentRegistered.bind(events);
  let hasCrashed = false;
  events.componentRegistered = (...args: unknown[]): void => {
    const isTarget =
      name === undefined || (args[0] as { name?: string }).name === name;

    if (!hasCrashed && isTarget) {
      hasCrashed = true;
      throw new Error('crash after commit');
    }

    original(...args);
  };
}

// After a component's auto-start, fails the success path - describing the position
// throws - and the registration's catch, which describes it again and must contain it.
function breakCatchAfterAutoStart(manager: LifecycleManager): void {
  manager.once('component:started', () => {
    (
      coreOf(manager).registration as unknown as {
        describeRegistryPosition: () => never;
      }
    ).describeRegistryPosition = (): never => {
      throw new Error('position exploded');
    };
  });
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

/**
 * A manager whose sink runs `onEntry` for entries with `message` until it acts -
 * answers anything but `false`.
 */
function setupWithLogTrigger(
  message: string,
  onEntry: (manager: LifecycleManager) => boolean | void,
): { logger: Logger; manager: LifecycleManager } {
  // eslint-disable-next-line prefer-const -- assigned after the sink that reads it
  let manager!: LifecycleManager;
  let isArmed = true;
  const logger = new Logger({
    sinks: [
      {
        write: (entry): void => {
          if (isArmed && entry.message === message) {
            isArmed = onEntry(manager) === false;
          }
        },
      },
    ],
    callProcessExit: false,
  });
  manager = new LifecycleManager({ logger, shutdownWarningTimeoutMS: -1 });
  return { logger, manager };
}

class Component extends BaseComponent {
  public starts = 0;
  public onStart: () => void | Promise<void> = () => {};
  public async start() {
    this.starts++;
    await this.onStart();
  }
  public stop() {}
  public fail() {
    this.reportUnexpectedStop(new Error('stopped during startup'));
  }
}

function setupWithComponentFactory() {
  const sink = new ArraySink();
  const logger = new Logger({ sinks: [sink], callProcessExit: false });
  const manager = new LifecycleManager({
    logger,
    startupTimeoutMS: 10_000,
    shutdownWarningTimeoutMS: -1,
  });
  const component = (
    name: string,
    dependencies: string[] = [],
    isOptional = false,
  ) => new Component(logger, { name, dependencies, optional: isOptional });
  const warnings = () =>
    sink.logs.filter((log) =>
      log.message.includes('deferred auto-starts were not attempted'),
    );
  return { sink, logger, manager, component, warnings };
}

test("a shutdown started from the last component's start-failed-optional listener fails the startup", async () => {
  const { logger, manager } = setup();
  const optional = new Plain(logger, 'optional');
  Object.assign(optional, { optional: true });
  optional.start = (): Promise<void> => Promise.reject(new Error('no'));
  await manager.registerComponent(new Plain(logger, 'a'));
  await manager.registerComponent(optional);

  const passes: Promise<unknown>[] = [];
  let startedEvents = 0;
  manager.once('component:start-failed-optional', () => {
    passes.push(manager.stopAllComponents());
  });
  manager.on('lifecycle-manager:started', () => {
    startedEvents++;
  });

  const startup = await manager.startAllComponents();
  await Promise.all(passes);

  expect(startup.success).toBe(false);
  expect(startup.code).toBe('shutdown_in_progress');
  expect(startedEvents).toBe(0);
});

test('autoStart during a bulk startup, after its first component is up, starts the component', async () => {
  const { logger, manager } = setup();
  await manager.registerComponent(new Plain(logger, 'a'));
  await manager.registerComponent(new Plain(logger, 'b'));

  const registrations: Promise<{ autoStartDeferred?: boolean }>[] = [];
  manager.once('component:started', () => {
    registrations.push(
      manager.registerComponent(new Plain(logger, 'late'), {
        autoStart: true,
      }),
    );
  });

  await manager.startAllComponents();
  const [registration] = await Promise.all(registrations);

  // Bulk registration acknowledges the queued start; the pass owns its result.
  expect(registration.autoStartDeferred).toBe(true);
  expect(manager.isComponentRunning('late')).toBe(true);
});

test('a bulk startup refused on a component its late-startup cleanup is stopping keeps it stopping', async () => {
  const { logger, manager } = setup();
  const p = new Plain(logger, 'p');
  const t = new Plain(logger, 't');
  Object.assign(t, { optional: true, startupTimeoutMS: 30 });
  const firstStart = deferred();
  let tStartCalls = 0;
  t.start = (): Promise<void> => {
    tStartCalls++;
    return tStartCalls === 1 ? firstStart.promise : Promise.resolve();
  };
  let tStopCalls = 0;
  t.stop = async (): Promise<void> => {
    tStopCalls++;
    await sleep(150);
  };
  await manager.registerComponent(p);
  await manager.registerComponent(t);

  await manager.startAllComponents();
  await manager.stopAllComponents({ timeoutMS: 0 });
  // A start begun since cancels the follow-up shutdown, which would stop `t` itself.
  await manager.registerComponent(new Plain(logger, 'extra'));
  await manager.startComponent('extra');

  // The second startup is still on `p` when `t`'s first start finishes late and its
  // cleanup starts stopping it.
  // One start at a time: a second startup is refused while `t`'s first start()
  // still runs. Once it finishes late, its cleanup starts stopping it.
  p.start = (): Promise<void> => sleep(60);
  expect((await manager.startAllComponents()).code).toBe('partial_state');
  firstStart.resolve();
  await sleep(20);

  expect(manager.getComponentStatus('t')?.state).toBe('stopping');

  const stop = await manager.stopComponent('t');
  expect(stop.code).toBe('component_already_stopping');
  expect(tStopCalls).toBe(1);

  await sleep(200);
});

test('startAllComponents() does not count a component still stopping as running', async () => {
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

  const stop = manager.stopComponent('a');
  const startup = await manager.startAllComponents();

  expect(startup.success).toBe(false);
  expect(startup.code).toBe('partial_state');
  expect(startup.startedComponents).toEqual([]);
  expect(startCalls).toBe(1);

  stopGate.resolve();
  await stop;
});

test('a component auto-started during a failed bulk startup is deferred, never started', async () => {
  const { logger, manager } = setup();
  const c = new Plain(logger, 'c');
  c.start = (): Promise<void> =>
    sleep(10).then(() => {
      throw new Error('c failed');
    });
  await manager.registerComponent(new Plain(logger, 'a'));
  await manager.registerComponent(c);

  const late = new Plain(logger, 'late', ['a']);
  let lateStarts = 0;
  late.start = (): Promise<void> => {
    lateStarts++;
    return Promise.resolve();
  };
  const registrations: Promise<{ autoStartDeferred?: boolean }>[] = [];
  manager.once('component:started', () => {
    registrations.push(
      manager.registerComponent(late, {
        autoStart: true,
      }),
    );
  });

  const startup = await manager.startAllComponents();
  const [registration] = await Promise.all(registrations);

  expect(startup.success).toBe(false);
  // Follow-up starts wait for the batch to succeed; a failed batch never attempts it,
  // and rollback stops the rest.
  expect(registration?.autoStartDeferred).toBe(true);
  expect(lateStarts).toBe(0);
  expect(manager.getRunningComponentNames()).toEqual([]);
});

test('a rollback that could not stop a component still reports it as started', async () => {
  const { logger, manager } = setup();
  const a = new Plain(logger, 'a');
  const b = new Plain(logger, 'b');
  b.start = (): Promise<void> => Promise.reject(new Error('b failed'));
  await manager.registerComponent(a);
  await manager.registerComponent(b);

  // Read before the stop claims it: the rollback's stop of `a` fails, `a` still up.
  manager.once('component:started', () => {
    Object.defineProperty(a, 'shutdownGracefulTimeoutMS', {
      get: (): never => {
        throw new Error('getter exploded');
      },
    });
  });

  const { release } = claimReports();
  let startup;

  try {
    startup = await manager.startAllComponents();
  } finally {
    release();
  }

  expect(startup.code).toBe('required_component_failed');
  expect(manager.isComponentRunning('a')).toBe(true);
  expect(startup.startedComponents).toEqual(['a']);
});

test('an auto-start still pending when its bulk startup rolls back is never attempted', async () => {
  const { logger, manager } = setup();
  const c = new Plain(logger, 'c');
  c.start = (): Promise<void> =>
    sleep(5).then(() => {
      throw new Error('c failed');
    });
  const late = new Plain(logger, 'late', ['a']);
  late.start = (): Promise<void> => sleep(40);
  let lateStopCalls = 0;
  late.stop = (): Promise<void> => {
    lateStopCalls++;
    return Promise.resolve();
  };
  await manager.registerComponent(new Plain(logger, 'a'));
  await manager.registerComponent(c);

  const registrations: Promise<unknown>[] = [];
  manager.once('component:started', () => {
    registrations.push(manager.registerComponent(late, { autoStart: true }));
  });

  const startup = await manager.startAllComponents();
  const [registration] = (await Promise.all(registrations)) as Array<{
    autoStartDeferred?: boolean;
  }>;

  expect(startup.success).toBe(false);
  // Follow-up starts now wait for the original batch to succeed.
  expect(registration.autoStartDeferred).toBe(true);
  expect(manager.getRunningComponentNames()).toEqual([]);
  expect(lateStopCalls).toBe(0);
});

test('an auto-start pending after the original batch times out stays idle', async () => {
  const { logger, manager } = setup();
  const b = new Plain(logger, 'b');
  b.start = (): Promise<void> => sleep(45);
  const late = new Plain(logger, 'late');
  late.start = (): Promise<void> => sleep(60);
  let lateStopCalls = 0;
  late.stop = (): Promise<void> => {
    lateStopCalls++;
    return Promise.resolve();
  };
  await manager.registerComponent(new Plain(logger, 'a'));
  await manager.registerComponent(b);

  const registrations: Promise<unknown>[] = [];
  manager.once('component:started', () => {
    registrations.push(manager.registerComponent(late, { autoStart: true }));
  });

  const startup = await manager.startAllComponents({ timeoutMS: 30 });
  const startedAtReturn = [...startup.startedComponents];
  await Promise.all(registrations);
  // Past both start delays: the queued follow-up was never initiated.
  await sleep(80);

  expect(startup.code).toBe('startup_timeout');
  // The original batch exhausted the shared budget before its follow-up.
  expect(manager.isComponentRunning('late')).toBe(false);
  expect(lateStopCalls).toBe(0);
  expect(startup.startedComponents).toEqual(startedAtReturn);
});

test('an auto-start does not join a bulk startup that is rolling back', async () => {
  const { logger, manager } = setup();
  const c = new Plain(logger, 'c');
  const cStop = deferred();
  // `a` fails, so the startup rolls back `c` - slowly.
  c.stop = (): Promise<void> => cStop.promise;
  const a = new Plain(logger, 'a');
  a.start = (): Promise<void> => Promise.reject(new Error('a failed'));
  await manager.registerComponent(c);
  await manager.registerComponent(a);

  let lateStarts = 0;
  const late = new Plain(logger, 'late');
  late.start = (): Promise<void> => {
    lateStarts++;
    return Promise.resolve();
  };
  const registrations: Promise<unknown>[] = [];
  manager.once('component:startup-rollback', () => {
    registrations.push(manager.registerComponent(late, { autoStart: true }));
  });

  const startup = manager.startAllComponents();
  await sleep(10);
  cStop.resolve();
  await startup;
  const [registration] = (await Promise.all(registrations)) as Array<{
    autoStartAttempted?: boolean;
    autoStartSucceeded?: boolean;
    startResult?: { code?: string };
  }>;

  expect(registration.autoStartAttempted).toBe(true);
  expect(registration.autoStartSucceeded).toBe(false);
  expect(registration.startResult?.code).toBe('startup_rolled_back');
  expect(lateStarts).toBe(0);
});

test('a deferred auto-start whose startup is refused is warned about', async () => {
  const sink = new ArraySink();
  const logger = new Logger({ sinks: [sink], callProcessExit: false });
  const manager = new LifecycleManager({
    logger,
    shutdownWarningTimeoutMS: -1,
    attachSignalsBeforeStartup: true,
  });
  manager.attachSignals = (): void => {
    fakeAttachedSignals(manager);
    (
      manager as unknown as {
        lifecycleEvents: { lifecycleManagerSignalsAttached: () => void };
      }
    ).lifecycleEvents.lifecycleManagerSignalsAttached();
  };
  await manager.registerComponent(new Plain(logger, 'a'));

  const pending: Promise<unknown>[] = [];
  manager.once('lifecycle-manager:signals-attached', () => {
    pending.push(
      manager.registerComponent(new Plain(logger, 'late'), {
        autoStart: true,
      }),
    );
    pending.push(manager.stopAllComponents());
  });

  const startup = await manager.startAllComponents();
  await Promise.all(pending);

  expect(startup.code).toBe('shutdown_in_progress');
  expect(
    sink.logs.some((log) =>
      log.message.includes('deferred auto-starts were not attempted'),
    ),
  ).toBe(true);
});

test('a healthy dependency whose isOptional() throws does not fail the startup', async () => {
  const { logger, manager } = setup();
  const db = new Plain(logger, 'db');
  db.isOptional = (): never => {
    throw new Error('isOptional exploded');
  };
  await manager.registerComponent(db);
  await manager.registerComponent(new Plain(logger, 'api', ['db']));

  const { release } = claimReports();
  let startup;

  try {
    startup = await manager.startAllComponents();
  } finally {
    release();
  }

  expect(startup.success).toBe(true);
});

test('an optional answer does not carry over to an instance that replaced it', async () => {
  const { logger, manager } = setup();
  const optionalCache = new Plain(logger, 'cache');
  optionalCache.isOptional = (): boolean => true;
  await manager.registerComponent(optionalCache);
  const api = new Plain(logger, 'api', ['cache']);
  await manager.registerComponent(api);
  let hasSwapped = false;
  Object.defineProperty(api, 'startupTimeoutMS', {
    get: (): number => {
      // Swapped for a required instance under the same name, after the optional
      // one's answer was read.
      if (!hasSwapped) {
        hasSwapped = true;
        void manager.unregisterComponent('cache');
        void manager.registerComponent(new Plain(logger, 'cache'));
      }

      return 1_000;
    },
  });

  const result = await manager.startComponent('api');

  expect(result.code).toBe('dependency_not_running');
  expect(manager.isComponentRunning('api')).toBe(false);
});

test('a failure after the commit reports the auto-start that ran', async () => {
  const { logger, manager } = setup();
  const c = new Plain(logger, 'c');
  let startCalls = 0;
  c.start = (): Promise<void> => {
    startCalls++;

    return Promise.resolve();
  };
  crashFirstRegisteredEvent(manager);

  const { release } = claimReports();
  let result;

  try {
    result = await manager.registerComponent(c, { autoStart: true });
  } finally {
    release();
  }

  expect(result.success).toBe(false);
  expect(startCalls).toBe(1);
  expect(result.registered).toBe(true);
  expect(result.autoStartAttempted).toBe(true);
  expect(result.autoStartSucceeded).toBe(true);
});

test('a failure after the commit reports an auto-start left to the bulk startup', async () => {
  const { logger, manager } = setup({ attachSignalsBeforeStartup: true });
  manager.attachSignals = (): void => {
    fakeAttachedSignals(manager);
    (
      manager as unknown as {
        lifecycleEvents: { lifecycleManagerSignalsAttached: () => void };
      }
    ).lifecycleEvents.lifecycleManagerSignalsAttached();
  };
  await manager.registerComponent(new Plain(logger, 'a'));
  const events: Array<{ name: string; autoStartDeferred?: boolean }> = [];
  manager.on(
    'component:registered',
    (event: { name: string; autoStartDeferred?: boolean }) => {
      events.push(event);
    },
  );
  let registration: Promise<{ autoStartDeferred?: boolean }> | undefined;
  manager.once('lifecycle-manager:signals-attached', () => {
    crashFirstRegisteredEvent(manager);
    registration = manager.insertComponentAt(
      new Plain(logger, 'y'),
      'start',
      undefined,
      { autoStart: true },
    );
  });

  const { release } = claimReports();

  try {
    await manager.startAllComponents();
    expect((await registration)?.autoStartDeferred).toBe(true);
  } finally {
    release();
  }

  expect(events.find((event) => event.name === 'y')?.autoStartDeferred).toBe(
    true,
  );
});

test('a bulk startup stops reading lists once a read begins a shutdown', async () => {
  const { logger, manager } = setup();
  const a = new Plain(logger, 'a');
  const b = new Plain(logger, 'b');
  await manager.registerComponent(a);
  await manager.registerComponent(b);
  let shutdown: Promise<unknown> | undefined;
  let isArmed = false;
  a.getDependencies = (): string[] => {
    if (isArmed) {
      isArmed = false;
      shutdown = manager.stopAllComponents();
    }

    return [];
  };
  let startupReadsOfB = 0;
  b.getDependencies = (): string[] => {
    if (new Error().stack?.includes('startAllComponents') === true) {
      startupReadsOfB++;
    }

    return [];
  };

  isArmed = true;
  const startup = await manager.startAllComponents();
  await shutdown;

  expect(startup.code).toBe('shutdown_in_progress');
  expect(startupReadsOfB).toBe(0);
});

test('a component auto-started by a list read during a bulk startup does not fail it', async () => {
  const { logger, manager } = setup();
  const a = new Plain(logger, 'a');
  await manager.registerComponent(a);
  let registration: Promise<{ success: boolean }> | undefined;
  let hasRegistered = false;
  a.getDependencies = (): string[] => {
    // Flagged before the call: the registration reads this list too.
    if (!hasRegistered) {
      hasRegistered = true;
      registration = manager.registerComponent(new Plain(logger, 'helper'), {
        autoStart: true,
      });
    }

    return [];
  };

  const startup = await manager.startAllComponents();

  expect(startup.success).toBe(true);
  expect((await registration)?.success).toBe(true);
  expect(manager.isComponentRunning('helper')).toBe(true);
});

test('the last startup read beginning a shutdown warns about deferred auto-starts', async () => {
  const sink = new ArraySink();
  const logger = new Logger({ sinks: [sink], callProcessExit: false });
  const manager = new LifecycleManager({
    logger,
    shutdownWarningTimeoutMS: -1,
    attachSignalsBeforeStartup: true,
  });
  manager.attachSignals = (): void => {
    fakeAttachedSignals(manager);
    (
      manager as unknown as {
        lifecycleEvents: { lifecycleManagerSignalsAttached: () => void };
      }
    ).lifecycleEvents.lifecycleManagerSignalsAttached();
  };
  const a = new Plain(logger, 'a');
  await manager.registerComponent(a);
  let shutdown: Promise<unknown> | undefined;
  let isArmed = false;
  // `late` is registered at the start, so `a` - the last read - begins the shutdown.
  a.getDependencies = (): string[] => {
    if (isArmed && new Error().stack?.includes('startAllComponents') === true) {
      isArmed = false;
      shutdown = manager.stopAllComponents();
    }

    return [];
  };
  const pending: Promise<unknown>[] = [];
  manager.once('lifecycle-manager:signals-attached', () => {
    pending.push(
      manager.insertComponentAt(new Plain(logger, 'late'), 'start', undefined, {
        autoStart: true,
      }),
    );
    isArmed = true;
  });

  const startup = await manager.startAllComponents();
  await Promise.all(pending);
  await shutdown;

  expect(startup.code).toBe('shutdown_in_progress');
  expect(
    sink.logs.some((log) =>
      log.message.includes('deferred auto-starts were not attempted'),
    ),
  ).toBe(true);
});

test('a failure after an auto-start reports it, though reporting hits a failure too', async () => {
  const { logger, manager } = setup();
  await manager.registerComponent(new Plain(logger, 'a'));
  await manager.startAllComponents();
  breakCatchAfterAutoStart(manager);

  const { release } = claimReports();
  let result;

  try {
    result = await manager.registerComponent(new Plain(logger, 'c'), {
      autoStart: true,
    });
  } finally {
    release();
  }

  expect(manager.isComponentRunning('c')).toBe(true);
  expect(result.success).toBe(false);
  // The failure that broke the registration, not the one met reporting it.
  expect(result.error?.message).toBe('position exploded');
  // The failure that broke the registration, answered by its own guarded catch -
  // the position read failing there too is contained, not a second failure.
  expect(result.reason).toBe('position exploded');
  expect(result.registered).toBe(true);
  expect(result.autoStartAttempted).toBe(true);
  expect(result.autoStartSucceeded).toBe(true);
  expect(result.startResult?.success).toBe(true);
});

test('a slow deferred auto-start reports the bulk startup it joined', async () => {
  const { logger, manager } = setup();
  const a = new Plain(logger, 'a');
  const late = new Plain(logger, 'late');
  late.start = (): Promise<void> => sleep(30);
  let registration:
    Promise<{ duringStartup?: boolean; success: boolean }> | undefined;
  const events: Array<{ name: string; duringStartup?: boolean }> = [];
  manager.on(
    'component:registered',
    (event: { name: string; duringStartup?: boolean }) => {
      events.push(event);
    },
  );
  // Registration returns immediately; the bulk loop awaits the follow-up start.
  a.start = (): Promise<void> => {
    registration = manager.registerComponent(late, { autoStart: true });

    return Promise.resolve();
  };
  await manager.registerComponent(a);

  expect((await manager.startAllComponents()).success).toBe(true);

  const result = await registration;

  expect(result?.success).toBe(true);
  expect(result?.duringStartup).toBe(true);
  expect(events.find((event) => event.name === 'late')?.duringStartup).toBe(
    true,
  );
});

test('an auto-start whose own log line starts the bulk startup is started once', async () => {
  // eslint-disable-next-line prefer-const -- assigned after the sink that reads it
  let manager!: LifecycleManager;
  let startup: ReturnType<LifecycleManager['startAllComponents']> | undefined;
  let isArmed = false;
  const logger = new Logger({
    sinks: [
      {
        write: (entry): void => {
          if (
            isArmed &&
            startup === undefined &&
            entry.message === 'Component registered'
          ) {
            startup = manager.startAllComponents();
          }
        },
      },
    ],
    callProcessExit: false,
  });
  manager = new LifecycleManager({ logger, shutdownWarningTimeoutMS: -1 });
  await manager.registerComponent(new Plain(logger, 'a'));
  const late = new Plain(logger, 'late');
  let starts = 0;
  late.start = (): Promise<void> => {
    starts++;
    return Promise.resolve();
  };

  isArmed = true;
  const registration = await manager.registerComponent(late, {
    autoStart: true,
  });
  expect(registration.autoStartDeferred).toBe(true);

  const result = await startup;
  expect(result?.success).toBe(true);
  expect(result?.startedComponents).toEqual(['a', 'late']);
  expect(starts).toBe(1);
  await manager.stopAllComponents();
  await logger.close();
});

test('an initial-order auto-start is not reported as unattempted after a rollback', async () => {
  const entries: { message: string; params?: unknown }[] = [];
  // eslint-disable-next-line prefer-const -- assigned after the sink that reads it
  let manager!: LifecycleManager;
  let startup: ReturnType<LifecycleManager['startAllComponents']> | undefined;
  let isArmed = false;
  const logger = new Logger({
    sinks: [
      {
        write: (entry): void => {
          entries.push(entry);
          if (
            isArmed &&
            startup === undefined &&
            entry.message === 'Component registered'
          ) {
            startup = manager.startAllComponents();
          }
        },
      },
    ],
    callProcessExit: false,
  });
  manager = new LifecycleManager({ logger, shutdownWarningTimeoutMS: -1 });
  const dependent = new Plain(logger, 'dependent', ['late']);
  dependent.start = (): Promise<void> => Promise.reject(new Error('no'));
  await manager.registerComponent(dependent);
  const late = new Plain(logger, 'late');
  let starts = 0;
  late.start = (): Promise<void> => {
    starts++;
    return Promise.resolve();
  };

  isArmed = true;
  await manager.registerComponent(late, { autoStart: true });
  const result = await startup;
  expect(result?.code).toBe('required_component_failed');
  expect(starts).toBe(1);
  expect(
    entries.filter((entry) => entry.message.includes('were not attempted')),
  ).toEqual([]);
  await logger.close();
});

test('an initial-order auto-start the startup never reaches is reported as unattempted', async () => {
  const entries: { message: string; params?: unknown }[] = [];
  // eslint-disable-next-line prefer-const -- assigned after the sink that reads it
  let manager!: LifecycleManager;
  let startup: ReturnType<LifecycleManager['startAllComponents']> | undefined;
  let isArmed = false;
  const logger = new Logger({
    sinks: [
      {
        write: (entry): void => {
          entries.push(entry);
          if (
            isArmed &&
            startup === undefined &&
            entry.message === 'Component registered'
          ) {
            startup = manager.startAllComponents();
          }
        },
      },
    ],
    callProcessExit: false,
  });
  manager = new LifecycleManager({ logger, shutdownWarningTimeoutMS: -1 });
  const first = new Plain(logger, 'first');
  first.start = (): Promise<void> => Promise.reject(new Error('no'));
  await manager.registerComponent(first);
  const late = new Plain(logger, 'late');
  let starts = 0;
  late.start = (): Promise<void> => {
    starts++;
    return Promise.resolve();
  };

  isArmed = true;
  const registration = await manager.registerComponent(late, {
    autoStart: true,
  });
  expect(registration.autoStartDeferred).toBe(true);
  const result = await startup;
  expect(result?.code).toBe('required_component_failed');
  expect(starts).toBe(0);
  expect(
    entries
      .filter((entry) => entry.message.includes('were not attempted'))
      .map((entry) => entry.params),
  ).toEqual([{ components: ['late'], reason: 'failed and rolled back' }]);
  await logger.close();
});

test('an auto-start whose own log line begins a bulk startup is left to that startup', async () => {
  // eslint-disable-next-line prefer-const -- assigned after the sink that reads it
  let manager!: LifecycleManager;
  let startup: ReturnType<LifecycleManager['startAllComponents']> | undefined;
  const logger = new Logger({
    sinks: [
      {
        write: (entry): void => {
          if (
            entry.message ===
            'AutoStart: starting component (manager not running)'
          ) {
            startup ??= manager.startAllComponents();
          }
        },
      },
    ],
    callProcessExit: false,
  });
  manager = new LifecycleManager({ logger, shutdownWarningTimeoutMS: -1 });
  let starts = 0;
  const a = new Plain(logger, 'a');
  a.start = (): Promise<void> => {
    starts++;
    return Promise.resolve();
  };

  const result = await manager.registerComponent(a, { autoStart: true });
  expect(startup).toBeDefined();
  expect(result.autoStartAttempted).toBe(false);
  expect(result.autoStartDeferred).toBe(true);
  expect(result.autoStartSucceeded).toBeUndefined();

  const startupResult = await startup;
  expect(startupResult?.success).toBe(true);
  expect(startupResult?.startedComponents).toEqual(['a']);
  expect(starts).toBe(1);
  expect(manager.isComponentRunning('a')).toBe(true);
  await manager.stopAllComponents();
  await logger.close();
});

for (const trigger of [
  'Required component failed to start',
  'Component failed to start',
]) {
  test(`shutdown from ${trigger} owns cleanup instead of startup rollback`, async () => {
    let onLog = (_message: string): void => {};
    const logger = new Logger({
      sinks: [{ write: (entry) => onLog(entry.message) }],
      callProcessExit: false,
    });
    const manager = new LifecycleManager({
      logger,
      shutdownWarningTimeoutMS: -1,
    });
    const a = new Plain(logger, 'a');
    const b = new Plain(logger, 'b', ['a']);
    const stop = deferred();
    a.stop = () => stop.promise;
    b.start = () => Promise.reject(new Error('failed'));
    await manager.registerComponent(a);
    await manager.registerComponent(b);
    let shutdown: ReturnType<typeof manager.stopAllComponents> | undefined;
    onLog = (message) => {
      if (message.startsWith(trigger)) {
        onLog = () => {};
        shutdown = manager.stopAllComponents();
      }
    };
    try {
      const startup = manager.startAllComponents();
      // Awaiting startup must not await a second rollback's stop gate.
      const result = await Promise.race([
        startup,
        new Promise<never>((_, reject) =>
          setTimeout(
            () => reject(new Error('startup waited for rollback')),
            100,
          ),
        ),
      ]);
      expect(shutdown).toBeDefined();
      expect(result.code).toBe('shutdown_in_progress');
    } finally {
      stop.resolve();
      await shutdown;
      await manager.stopAllComponents();
    }
  });
}

test('startup rollback preserves dependencies of independently started work', async () => {
  const { logger, manager } = setup();
  const a = new Plain(logger, 'a');
  const b = new Plain(logger, 'b', ['a']);
  const z = new Plain(logger, 'z', ['a']);
  const gate = deferred();
  z.start = () => gate.promise;
  let independent: ReturnType<typeof manager.startComponent> | undefined;
  b.start = () => {
    independent = manager.startComponent('z', { allowDuringBulkStartup: true });
    return Promise.reject(new Error('required failure'));
  };
  await manager.registerComponent(a);
  await manager.registerComponent(b);
  await manager.registerComponent(z);
  try {
    const result = await manager.startAllComponents();
    expect(result.success).toBe(false);
    expect(result.startedComponents).toContain('a');
    expect(manager.getComponentStatus('a')?.state).toBe('running');
  } finally {
    gate.resolve();
    await independent;
    await manager.stopAllComponents();
  }
});

test('shutdown from a rollback force getter owns the stop claim', async () => {
  const { logger, manager } = setup();
  const a = new Plain(logger, 'a');
  const b = new Plain(logger, 'b', ['a']);
  const stop = deferred();
  a.stop = () => stop.promise;
  b.start = () => Promise.reject(new Error('failed'));
  await manager.registerComponent(a);
  await manager.registerComponent(b);
  let shutdown: ReturnType<typeof manager.stopAllComponents> | undefined;
  Object.defineProperty(a, 'onShutdownForce', {
    get: () => {
      shutdown ??= manager.stopAllComponents();
      return undefined;
    },
  });
  try {
    const startup = manager.startAllComponents();
    const result = await Promise.race([
      startup,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('rollback stole shutdown')), 100),
      ),
    ]);
    expect(result.code).toBe('shutdown_in_progress');
  } finally {
    stop.resolve();
    await shutdown;
    await manager.stopAllComponents();
  }
});

describe('an optional component whose failed start carries no error', () => {
  test('is reported with one error in the event and the result', async () => {
    const { logger, manager } = setup();
    const component = new Plain(logger, 'cache');
    component.isOptional = () => true;
    await manager.registerComponent(component);
    // A refusal that answers without an `error`, as `dependency_not_running` does.
    (
      coreOf(manager).componentStart as unknown as {
        startComponentInternal: (name: string) => Promise<unknown>;
      }
    ).startComponentInternal = (name: string) =>
      Promise.resolve({
        success: false,
        componentName: name,
        code: 'dependency_not_running',
        reason: 'Dependency "db" is not running',
      });
    const events: Array<{ error: Error }> = [];
    manager.on('component:start-failed-optional', (data: { error: Error }) => {
      events.push(data);
    });

    const result = await manager.startAllComponents();

    expect(result.success).toBe(true);
    expect(result.failedOptionalComponents).toHaveLength(1);
    const reported = result.failedOptionalComponents[0].error;
    expect(reported.message).toBe('Dependency "db" is not running');
    expect(events).toHaveLength(1);
    expect(events[0].error).toBe(reported);
  });
});

test('a component started again before its startup stop is consumed is still rolled back', async () => {
  const { logger, manager } = setup();
  const first = new Plain(logger, 'first');
  const second = new Plain(logger, 'second');
  await manager.registerComponent(first);
  await manager.registerComponent(second);
  let restart: Promise<ComponentOperationResult> | undefined;
  second.start = async () => {
    (
      first as unknown as { reportUnexpectedStop: () => boolean }
    ).reportUnexpectedStop();
    restart = manager.startComponent('first', {
      allowDuringBulkStartup: true,
    });
    await restart;
  };
  try {
    const result = await manager.startAllComponents();
    expect((await restart)?.success).toBe(true);
    expect(result.success).toBe(false);
    expect(result.code).toBe('component_unexpected_stop');
    // The rollback reached it: nothing is left running outside the result.
    expect(manager.isComponentRunning('first')).toBe(false);
    expect(manager.isComponentRunning('second')).toBe(false);
    expect(result.startedComponents).toEqual([]);
  } finally {
    await manager.stopAllComponents();
    await logger.close();
  }
});

describe('startup completion', () => {
  test('a shutdown begun by a lifecycle-manager:started listener is not reported as a successful startup', async () => {
    const { logger, manager } = setup();
    await manager.registerComponent(new Plain(logger, 'a'));
    let shutdown: Promise<unknown> | undefined;
    let stateAfterShutdownBegan: string | undefined;
    manager.once('lifecycle-manager:started', () => {
      shutdown = manager.stopAllComponents();
      stateAfterShutdownBegan = manager.getSystemState();
    });

    const result = await manager.startAllComponents();

    expect(stateAfterShutdownBegan).toBe('shutting-down');
    expect(result.success).toBe(false);
    expect(result.code).toBe('shutdown_in_progress');
    expect(result.reason).toBe('Shutdown triggered as startup completed');
    await shutdown;
    expect(manager.isComponentRunning('a')).toBe(false);
  });

  test('a restart whose startup is shut down by a started listener does not report success', async () => {
    const { logger, manager } = setup();
    await manager.registerComponent(new Plain(logger, 'a'));
    await manager.startAllComponents();
    let shutdown: Promise<unknown> | undefined;
    manager.once('lifecycle-manager:started', () => {
      shutdown = manager.stopAllComponents();
    });

    const result = await manager.restartAllComponents();
    await shutdown;

    expect(result.success).toBe(false);
    expect(result.startupResult.code).toBe('shutdown_in_progress');
  });
});

describe('deferred auto-starts handed to a newer startup', () => {
  test('are not reported as unattempted when a startup begun from the detach takes them over', async () => {
    const sink = new ArraySink();
    let startup2: Promise<unknown> | undefined;
    let isArmed = false;
    // eslint-disable-next-line prefer-const -- assigned after the sink that reads it
    let manager!: LifecycleManager;
    const logger = new Logger({
      sinks: [
        sink,
        {
          write: (entry): void => {
            if (
              isArmed &&
              entry.message.startsWith('Auto-detached process signals after')
            ) {
              isArmed = false;
              startup2 = manager.startAllComponents();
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
    const late = new Counted(logger, 'late');
    const root = new Plain(logger, 'root');
    let rootStarts = 0;
    root.start = async (): Promise<void> => {
      rootStarts++;
      if (rootStarts === 1) {
        // Registered after the first startup froze its order: deferred to it.
        await manager.registerComponent(late, { autoStart: true });
      }
    };
    const bad = new Plain(logger, 'bad');
    let badStarts = 0;
    bad.start = (): Promise<void> => {
      badStarts++;
      return badStarts === 1
        ? Promise.reject(new Error('first startup fails'))
        : Promise.resolve();
    };
    await manager.registerComponent(root);
    await manager.registerComponent(bad);

    isArmed = true;
    const first = await manager.startAllComponents();
    expect(first.code).toBe('required_component_failed');
    expect(startup2).toBeDefined();
    const second = (await startup2) as { success: boolean };

    expect(second.success).toBe(true);
    expect(late.starts).toBe(1);
    expect(
      sink.logs.some((entry) =>
        entry.message.includes('deferred auto-starts were not attempted'),
      ),
    ).toBe(false);
    await manager.stopAllComponents();
    manager.detachSignals();
  });
});

describe('rollback meeting a shutdown', () => {
  test('a rollback stop refused by a shutdown begun in its preparation is not logged as a failure', async () => {
    const sink = new ArraySink();
    const logger = new Logger({ sinks: [sink], callProcessExit: false });
    const manager = new LifecycleManager({
      logger,
      shutdownWarningTimeoutMS: -1,
    });
    const a = new Counted(logger, 'a');
    let shutdown: Promise<unknown> | undefined;
    let isArmed = false;
    Object.defineProperty(a, 'shutdownGracefulTimeoutMS', {
      get: (): number => {
        if (isArmed) {
          isArmed = false;
          shutdown = manager.stopAllComponents();
        }
        return 1000;
      },
    });
    const b = new Plain(logger, 'b');
    b.start = (): Promise<void> => {
      isArmed = true;
      return Promise.reject(new Error('b failed'));
    };
    await manager.registerComponent(a);
    await manager.registerComponent(b);

    const result = await manager.startAllComponents();
    await shutdown;

    expect(shutdown).toBeDefined();
    expect(result.code).toBe('shutdown_in_progress');
    // The shutdown stopped `a`, not the rollback.
    expect(a.stops).toBe(1);
    expect(
      sink.logs.some((entry) =>
        entry.message.startsWith('Failed to stop component during rollback'),
      ),
    ).toBe(false);
  });
});

test('the startup preflight reads the registry, not the overridable count and name getters', async () => {
  let nameReads = 0;
  class Lying extends LifecycleManager {
    public override getComponentCount(): number {
      return 0;
    }
    public override getRunningComponentCount(): number {
      return 0;
    }
    public override getComponentNames(): string[] {
      nameReads++;
      return [];
    }
  }
  const { logger } = setup();
  const manager = new Lying({ logger, shutdownWarningTimeoutMS: -1 });
  await manager.registerComponent(new Plain(logger, 'a'));
  await manager.registerComponent(new Plain(logger, 'b'));
  try {
    expect((await manager.startAllComponents()).success).toBe(true);
    // All running, as the registry says - not "none registered".
    expect(await manager.startAllComponents()).toMatchObject({
      success: true,
      startedComponents: ['a', 'b'],
    });
    expect(nameReads).toBe(0);
  } finally {
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a required member reconciled after a listener began starting it again ends the pass as partial_state', async () => {
  const { logger, manager } = setup();
  const a = new Plain(logger, 'a');
  const b = new Plain(logger, 'b', ['a']);
  const c = new Plain(logger, 'c');
  const gate = deferred();
  let restart: Promise<ComponentOperationResult> | undefined;
  let starts = 0;
  b.start = async (): Promise<void> => {
    starts++;
    if (starts > 1) {
      await gate.promise;
    }
  };
  // `b` was counted as started; its stop is met by reconciliation after `c`.
  c.start = (): Promise<void> => {
    (
      b as unknown as { reportUnexpectedStop: () => boolean }
    ).reportUnexpectedStop();
    return Promise.resolve();
  };
  manager.on('component:unexpected-stop', () => {
    restart ??= manager.startComponent('b', { allowDuringBulkStartup: true });
  });
  await manager.registerComponent(a);
  await manager.registerComponent(b);
  await manager.registerComponent(c);
  try {
    const result = await manager.startAllComponents();
    expect(restart).toBeDefined();
    expect(result).toMatchObject({
      success: false,
      code: 'partial_state',
      startedComponents: ['a', 'c'],
    });
    // Not rolled back: the start in flight may need `a`.
    expect(manager.getRunningComponentNames()).toEqual(['a', 'c']);
    gate.resolve();
    expect((await restart)?.success).toBe(true);
    expect(manager.getRunningComponentNames()).toEqual(['a', 'c', 'b']);
  } finally {
    gate.resolve();
    await manager.stopAllComponents();
    await logger.close();
  }
});

// Reconciliation scans in startup order: `d` either before `b` or, depending on it,
// after it.
test.each([
  ['before', [] as string[], ['a', 'd', 'b']],
  ['after', ['b'], ['a', 'b', 'd']],
])(
  'a required stop reconciled %s a member a listener is starting again is reported without a rollback',
  async (_order, dDependencies, startupOrder) => {
    const { logger, manager } = setup();
    const a = new Plain(logger, 'a');
    const d = new Plain(logger, 'd', dDependencies);
    const b = new Plain(logger, 'b', ['a']);
    const c = new Plain(logger, 'c', ['b', 'd']);
    const gate = deferred();
    const failure = new Error('d went away');
    let restart: Promise<ComponentOperationResult> | undefined;
    let starts = 0;
    b.start = async (): Promise<void> => {
      starts++;
      if (starts > 1) {
        await gate.promise;
      }
    };
    // `d` and `b` were counted as started; both stops are met by one reconciliation.
    c.start = (): Promise<void> => {
      (
        d as unknown as { reportUnexpectedStop: (error: Error) => boolean }
      ).reportUnexpectedStop(failure);
      (
        b as unknown as { reportUnexpectedStop: () => boolean }
      ).reportUnexpectedStop();
      return Promise.resolve();
    };
    manager.on('component:unexpected-stop', (data) => {
      if ((data as { name: string }).name === 'b') {
        restart ??= manager.startComponent('b', {
          allowDuringBulkStartup: true,
        });
      }
    });
    await manager.registerComponent(a);
    await manager.registerComponent(d);
    await manager.registerComponent(b);
    await manager.registerComponent(c);
    expect(manager.getStartupOrder()).toMatchObject({
      startupOrder: [...startupOrder, 'c'],
    });
    try {
      const result = await manager.startAllComponents();
      expect(restart).toBeDefined();
      // `d`'s failure is not dropped for `b`'s start in flight, and, as in the batch
      // loop, the pass ends as `partial_state` without a rollback that would leave out
      // what that start brings up.
      expect(result).toMatchObject({
        success: false,
        code: 'partial_state',
        error: failure,
      });
      expect(result.reason).toContain('"d" stopped unexpectedly: d went away');
      expect(manager.getRunningComponentNames()).toEqual(['a', 'c']);
      gate.resolve();
      expect((await restart)?.success).toBe(true);
      expect(manager.getRunningComponentNames()).toEqual(['a', 'c', 'b']);
    } finally {
      gate.resolve();
      await restart;
      await manager.stopAllComponents();
      await logger.close();
    }
  },
);

test('a member reconciliation first finds up again, then in flight, is reported only as in flight', async () => {
  const { logger, manager } = setup();
  const b = new Plain(logger, 'b');
  const d = new Plain(logger, 'd', ['b']);
  const c = new Plain(logger, 'c', ['b', 'd']);
  const gate = deferred();
  let restart: Promise<ComponentOperationResult> | undefined;
  let starts = 0;
  b.start = async (): Promise<void> => {
    starts++;
    // The first restart comes up at once; the second waits on the gate.
    if (starts > 2) {
      await gate.promise;
    }
  };
  const reportStop = (component: Plain): void => {
    (
      component as unknown as { reportUnexpectedStop: () => boolean }
    ).reportUnexpectedStop();
  };
  // Read while `d`'s report is reconciled, after `b`'s, which found `b` up again.
  let isArmed = false;
  d.isOptional = (): boolean => {
    if (isArmed) {
      isArmed = false;
      reportStop(b);
    }
    return true;
  };
  c.start = async (): Promise<void> => {
    reportStop(b);
    reportStop(d);
    // Lets the first restart of `b` come up before reconciliation.
    await sleep(5);
    isArmed = true;
  };
  manager.on('component:unexpected-stop', (data) => {
    if ((data as { name: string }).name === 'b') {
      restart = manager.startComponent('b', { allowDuringBulkStartup: true });
    }
  });
  await manager.registerComponent(b);
  await manager.registerComponent(d);
  await manager.registerComponent(c);
  try {
    const result = await manager.startAllComponents();
    expect(result).toMatchObject({
      success: false,
      code: 'partial_state',
      reason: 'Component "b" has an independent startup in progress',
    });
    expect(result.error).toBeUndefined();
  } finally {
    gate.resolve();
    await restart;
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('an auto-start is left to a bulk startup its own log line began', async () => {
  let startup: Promise<unknown> | undefined;
  const { logger, manager } = setupWithLogTrigger(
    'AutoStart: starting component (manager not running)',
    (sinkManager) => {
      startup = sinkManager.startAllComponents();
    },
  );
  const component = new Plain(logger, 'a');
  let starts = 0;
  component.start = (): Promise<void> => {
    starts++;
    return Promise.resolve();
  };

  const result = await manager.registerComponent(component, {
    autoStart: true,
  });
  await startup;

  expect(result.success).toBe(true);
  expect(result.autoStartAttempted).toBe(false);
  expect(result.autoStartDeferred).toBe(true);
  expect(starts).toBe(1);
  expect(manager.isComponentRunning('a')).toBe(true);
  await manager.stopAllComponents();
  await logger.close();
});

test('bulk startup retains its crash error when rollback triggers shutdown', async () => {
  const { logger, manager } = setup();
  const component = new Plain(logger, 'api');
  await manager.registerComponent(component);
  const internals = coreOf(manager).registry;
  const updateStartedFlag = internals.updateStartedFlag.bind(internals);
  const failure = new Error('startup completion bookkeeping failed');
  let shutdown: ReturnType<typeof manager.stopAllComponents> | undefined;
  component.stop = () => {
    shutdown = manager.stopAllComponents({ timeoutMS: 0 });
    return Promise.resolve();
  };
  manager.once('component:started', () => {
    internals.updateStartedFlag = () => {
      internals.updateStartedFlag = updateStartedFlag;
      throw failure;
    };
  });
  const { reports, release } = claimReports();
  try {
    expect(await manager.startAllComponents()).toMatchObject({
      success: false,
      code: 'shutdown_in_progress',
      error: failure,
    });
    expect(reports).toHaveLength(1);
    await shutdown;
  } finally {
    internals.updateStartedFlag = updateStartedFlag;
    release();
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('deferred auto-starts included in the initial order are warned when not attempted', async () => {
  const { manager, component, warnings } = setupWithComponentFactory();
  const root = component('root');
  const late = component('late');
  await manager.registerComponent(root);
  let registration: ReturnType<typeof manager.registerComponent> | undefined;
  let hasRequestedRegistration = false;
  root.getDependencies = () => {
    if (!hasRequestedRegistration) {
      hasRequestedRegistration = true;
      registration = manager.registerComponent(late, { autoStart: true });
    }
    return [];
  };
  root.onStart = () => {
    throw new Error('root failed');
  };
  expect((await manager.startAllComponents()).code).toBe(
    'required_component_failed',
  );
  expect(await registration).toMatchObject({ autoStartDeferred: true });
  expect(late.starts).toBe(0);
  expect(warnings()).toHaveLength(1);
  expect(warnings()[0].params?.components).toEqual(['late']);
});

test('a registration from post-loop unexpected-stop reporting remains owned by the failing startup', async () => {
  const { logger, manager, component, warnings } = setupWithComponentFactory();
  const root = component('root');
  const last = component('last');
  const late = component('late');
  const realNow = Date.now;
  let now = realNow();
  let registration: ReturnType<typeof manager.registerComponent> | undefined;
  last.onStart = () => {
    now += 10_001;
  };
  logger.addSink({
    write(entry) {
      if (
        entry.template === 'Startup timeout exceeded, returning partial results'
      ) {
        root.fail();
      }
      if (
        entry.template.startsWith(
          'Required component stopped unexpectedly during startup:',
        )
      ) {
        registration = manager.registerComponent(late, { autoStart: true });
      }
    },
  });
  await manager.registerComponent(root);
  await manager.registerComponent(last);
  Date.now = () => now;
  try {
    expect((await manager.startAllComponents()).code).toBe(
      'component_unexpected_stop',
    );
    expect(await registration).toMatchObject({ autoStartDeferred: true });
    expect(late.starts).toBe(0);
    expect(manager.getRunningComponentNames()).toEqual([]);
    expect(warnings()).toHaveLength(1);
  } finally {
    Date.now = realNow;
    await manager.stopAllComponents();
  }
});

test('a registration from a follow-up ordering crash report cannot escape rollback', async () => {
  const { manager, component, warnings } = setupWithComponentFactory();
  const root = component('root');
  const queued = component('queued');
  const late = component('late');
  let isFollowupReady = false;
  root.onStart = async () => {
    await manager.registerComponent(queued, { autoStart: true });
    isFollowupReady = true;
  };
  await manager.registerComponent(root);
  // Inject an internal failure after the ordinary registration checks have completed.
  const internal = coreOf(manager).startupOrdering;
  const order = internal.getStartupOrderInternal.bind(internal);
  internal.getStartupOrderInternal = (...args) => {
    if (isFollowupReady) {
      isFollowupReady = false;
      throw new Error('unexpected ordering failure');
    }
    return order(...args);
  };
  let registration: ReturnType<typeof manager.registerComponent> | undefined;
  const { reports, release } = claimReports();
  const onError = () => {
    registration = manager.registerComponent(late, { autoStart: true });
  };
  globalThis.addEventListener('error', onError);
  try {
    expect((await manager.startAllComponents()).code).toBe('operation_crashed');
    expect(await registration).toMatchObject({ autoStartDeferred: true });
    expect(reports).toHaveLength(1);
    expect(late.starts).toBe(0);
    expect(manager.getRunningComponentNames()).toEqual([]);
    expect(warnings()[0].params?.components).toEqual(['queued', 'late']);
  } finally {
    internal.getStartupOrderInternal = order;
    globalThis.removeEventListener('error', onError);
    release();
    await manager.stopAllComponents();
  }
});

test('a cycle introduced before follow-up ordering returns dependency_cycle and rolls back without an internal crash report', async () => {
  const { manager, component } = setupWithComponentFactory();
  const root = component('root');
  const a = component('a');
  const b = component('b');
  root.onStart = async () => {
    await manager.registerComponent(a, { autoStart: true });
    await manager.registerComponent(b, { autoStart: true });
    a.getDependencies = () => ['b'];
    b.getDependencies = () => ['a'];
  };
  await manager.registerComponent(root);
  const { reports, release } = claimReports();
  try {
    expect((await manager.startAllComponents()).code).toBe('dependency_cycle');
    expect(reports).toHaveLength(0);
    expect(manager.getRunningComponentNames()).toEqual([]);
    expect([a.starts, b.starts]).toEqual([0, 0]);
  } finally {
    release();
    await manager.stopAllComponents();
  }
});

test.each([false, true])(
  'a follow-up dependency registered without auto-start only runs if explicitly started (%s)',
  async (shouldStart) => {
    const { manager, component } = setupWithComponentFactory();
    const root = component('root');
    const follower = component('follower', ['dependency'], true);
    const dependency = component('dependency');
    root.onStart = async () => {
      expect(
        await manager.registerComponent(follower, { autoStart: true }),
      ).toMatchObject({ autoStartDeferred: true });
      expect(
        await manager.registerComponent(dependency, { autoStart: false }),
      ).toMatchObject({ success: true, autoStartAttempted: false });
      if (shouldStart) {
        expect(
          (
            await manager.startComponent('dependency', {
              allowDuringBulkStartup: true,
            })
          ).success,
        ).toBe(true);
      }
    };
    await manager.registerComponent(root);
    const result = await manager.startAllComponents();
    expect(result.success).toBe(true);
    expect(dependency.starts).toBe(shouldStart ? 1 : 0);
    expect(follower.starts).toBe(shouldStart ? 1 : 0);
    expect(result.failedOptionalComponents.map(({ name }) => name)).toEqual(
      shouldStart ? [] : ['follower'],
    );
    if (!shouldStart) {
      expect(result.failedOptionalComponents[0].error.message).toContain(
        'not running',
      );
    }
    await manager.stopAllComponents();
  },
);

test('completion callback auto-start logs its independent decision and rechecks shutdown triggered by that log', async () => {
  const { logger, manager, component, sink } = setupWithComponentFactory();
  const root = component('root');
  const late = component('late');
  await manager.registerComponent(root);
  let registration: ReturnType<typeof manager.registerComponent> | undefined;
  let shutdown: ReturnType<typeof manager.stopAllComponents> | undefined;
  logger.addSink({
    write(entry) {
      if (
        entry.template ===
        'AutoStart: starting component (bulk startup completing)'
      ) {
        shutdown = manager.stopAllComponents();
      }
    },
  });
  manager.once('lifecycle-manager:started', () => {
    registration = manager.registerComponent(late, { autoStart: true });
  });
  await manager.startAllComponents();
  expect(await registration).toMatchObject({
    autoStartAttempted: true,
    startResult: { success: false, code: 'shutdown_in_progress' },
  });
  await shutdown;
  expect(
    sink.logs.some(
      (entry) =>
        entry.template ===
        'AutoStart: starting component (bulk startup completing)',
    ),
  ).toBe(true);
  expect(late.starts).toBe(0);
  await manager.stopAllComponents();
});

test('auto-starts deferred by final optional-stop reconciliation join successful completion', async () => {
  const { logger, manager, component, warnings } = setupWithComponentFactory();
  const root = component('root', [], true);
  const bad = component('bad', ['missing']);
  const skipped = component('skipped', ['bad']);
  const late = component('late');
  // Caller-owned optionality can change: tolerate bad's own failure, then skip
  // its dependent. That final skip reports root's stop after per-start reconciliation.
  let optionalReads = 0;
  bad.isOptional = () => ++optionalReads === 1;
  manager.once('component:start-skipped', () => root.fail());
  let registration: ReturnType<typeof manager.registerComponent> | undefined;
  logger.addSink({
    write(entry) {
      if (
        entry.template.startsWith(
          'Optional component stopped unexpectedly during startup:',
        )
      ) {
        registration = manager.registerComponent(late, { autoStart: true });
      }
    },
  });
  for (const c of [root, bad, skipped]) {
    await manager.registerComponent(c);
  }
  const result = await manager.startAllComponents();
  expect(result.success).toBe(true);
  expect(result.skippedDueToDependency).toEqual(['skipped']);
  expect(await registration).toMatchObject({ autoStartDeferred: true });
  expect(late.starts).toBe(1);
  expect(result.startedComponents).toEqual(['late']);
  expect(warnings()).toHaveLength(0);
  await manager.stopAllComponents();
});

// Completion callbacks belong to the already committed pass. They may start new
// independent work, so a stop there cannot reopen rollback; the returned availability
// snapshot must nevertheless omit a component that the callback just stopped.
test.each(['success log', 'started event'])(
  'a stop from the %s keeps completion committed and updates its snapshot',
  async (source) => {
    const { logger, manager, component } = setupWithComponentFactory();
    const root = component('root');
    const dependent = component('dependent', ['root']);
    let dependentStops = 0;
    dependent.stop = () => {
      dependentStops++;
    };
    await manager.registerComponent(root);
    await manager.registerComponent(dependent);
    if (source === 'success log') {
      logger.addSink({
        write(entry) {
          if (entry.template === 'All components started') {
            root.fail();
          }
        },
      });
    } else {
      manager.once('lifecycle-manager:started', () => root.fail());
    }
    try {
      const result = await manager.startAllComponents();
      expect(result.success).toBe(true);
      expect(result.timedOut).toBe(false);
      expect(result.startedComponents).toEqual(['dependent']);
      expect(manager.getComponentStatus('root')?.state).toBe('stopped');
      expect(manager.getComponentStatus('dependent')?.state).toBe('running');
      expect(dependentStops).toBe(0);
    } finally {
      await manager.stopAllComponents();
    }
  },
);
