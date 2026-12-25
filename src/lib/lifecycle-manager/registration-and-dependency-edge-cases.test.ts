// Edge cases of registration, insertion and dependency lists: hostile getters, re-entrant reads, cycles and startup order.
import { describe, test, expect, spyOn } from 'bun:test';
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
  Plain,
  setup,
} from './test-helpers';
import type { ShutdownResult } from './types';
import type { LogEntry } from '../logger/types';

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

test('a component whose getName() returns a non-string is refused at registration', async () => {
  const { logger, manager } = setup();
  const component = new Plain(logger, 'a');
  let calls = 0;
  component.getName = (): string => {
    calls++;
    if (calls === 1) {
      return undefined as unknown as string;
    }
    throw new Error('getName exploded');
  };

  const { release } = claimReports();
  let registration;

  try {
    registration = await manager.registerComponent(component);
  } finally {
    release();
  }

  expect(registration.success).toBe(false);
  expect(registration.code).toBe('operation_crashed');
  expect(manager.getComponentNames()).toEqual([]);

  // Nothing recorded, so nothing later can fall through to the throwing getName().
  const unregister = await manager.unregisterComponent('a');
  expect(unregister.success).toBe(false);
});

test('a throwing getDependencies() at registration reaches the global channel', async () => {
  const { logger, manager } = setup();
  await manager.registerComponent(new Plain(logger, 'a'));
  const hostile = new Plain(logger, 'hostile');
  hostile.getDependencies = (): never => {
    throw new Error('getDependencies exploded');
  };

  const { reports, release } = claimReports();

  try {
    const registration = await manager.registerComponent(hostile);
    expect(registration.code).toBe('operation_crashed');
    expect(hasReport(reports, 'lifecycle-manager registerComponent')).toBe(
      true,
    );
  } finally {
    release();
  }
});

test('one component with a throwing getDependencies() does not block stopping another', async () => {
  const { logger, manager } = setup();
  const hostile = new Plain(logger, 'hostile');
  await manager.registerComponent(hostile);
  await manager.registerComponent(new Plain(logger, 'a'));
  await manager.startAllComponents();
  hostile.getDependencies = (): never => {
    throw new Error('getDependencies exploded');
  };

  const { release } = claimReports();
  let stop;

  try {
    stop = await manager.stopComponent('a');
  } finally {
    release();
  }

  expect(stop.success).toBe(true);
});

test('validateDependencies() does not throw for a component whose getters throw', async () => {
  const { logger, manager } = setup();
  const hostile = new Plain(logger, 'hostile');
  await manager.registerComponent(hostile);
  await manager.registerComponent(new Plain(logger, 'a', ['missing']));
  hostile.getDependencies = (): never => {
    throw new Error('getDependencies exploded');
  };

  const { reports, release } = claimReports();
  let result;

  try {
    result = manager.validateDependencies();
  } finally {
    release();
  }

  expect(result.missingDependencies).toHaveLength(1);
  // Startup would fail on it, so the graph is not valid.
  expect(result.valid).toBe(false);
  expect(
    result.invalidDependencyLists.map((entry) => entry.componentName),
  ).toEqual(['hostile']);
  expect(
    hasReport(reports, 'validateDependencies dependencies of hostile'),
  ).toBe(true);
});

test('a getDependencies() returning undefined is read as none, not thrown on', async () => {
  const { logger, manager } = setup();
  const broken = new Plain(logger, 'broken');
  await manager.registerComponent(broken);
  await manager.registerComponent(new Plain(logger, 'a'));
  await manager.startAllComponents();
  broken.getDependencies = (): string[] => undefined as unknown as string[];

  const { release } = claimReports();

  try {
    expect(() => manager.validateDependencies()).not.toThrow();
    expect((await manager.stopComponent('a')).success).toBe(true);
  } finally {
    release();
  }
});

test('dependencies with hostile array behavior are copied inside the guard', async () => {
  const { logger, manager } = setup();
  const hostile = new Plain(logger, 'hostile');
  await manager.registerComponent(new Plain(logger, 'a'));
  await manager.registerComponent(hostile);
  await manager.startAllComponents();

  class HostileArray extends Array<string> {
    public override includes(): boolean {
      throw new Error('includes exploded');
    }
  }

  hostile.getDependencies = (): string[] => HostileArray.from(['a']);

  const { release } = claimReports();

  try {
    expect(() => manager.validateDependencies()).not.toThrow();
    // `hostile` depends on `a`, so stopping `a` is refused - not crashed.
    const stop = await manager.stopComponent('a');
    expect(stop.code).toBe('has_running_dependents');
  } finally {
    release();
  }
});

test('a required dependency registered before the bulk loop begins is accepted', async () => {
  const { logger, manager } = setup({ attachSignalsBeforeStartup: true });
  manager.attachSignals = (): void => {
    fakeAttachedSignals(manager);
    (
      manager as unknown as {
        lifecycleEvents: { lifecycleManagerSignalsAttached: () => void };
      }
    ).lifecycleEvents.lifecycleManagerSignalsAttached();
  };
  await manager.registerComponent(new Plain(logger, 'api', ['db']));

  const registrations: Promise<{ success: boolean }>[] = [];
  manager.once('lifecycle-manager:signals-attached', () => {
    registrations.push(manager.registerComponent(new Plain(logger, 'db')));
  });

  const startup = await manager.startAllComponents();
  const [registration] = await Promise.all(registrations);

  expect(registration.success).toBe(true);
  expect(startup.success).toBe(true);
  expect(manager.getRunningComponentNames().sort()).toEqual(['api', 'db']);
});

test('validateDependencies flags non-string dependency entries, and reads a throwing isOptional as required', async () => {
  const { logger, manager } = setup();
  const a = new Plain(logger, 'a');
  const b = new Plain(logger, 'b');
  await manager.registerComponent(a);
  await manager.registerComponent(b);
  a.getDependencies = (): string[] => ['b', undefined as unknown as string];
  b.isOptional = (): never => {
    throw new Error('isOptional exploded');
  };

  const { release } = claimReports();
  let result;

  try {
    result = manager.validateDependencies();
  } finally {
    release();
  }

  expect(result.valid).toBe(false);
  expect(
    result.invalidDependencyLists.map((entry) => entry.componentName),
  ).toEqual(['a']);
  expect(result.summary.totalInvalidDependencyLists).toBe(1);
});

test('a dependency list reporting an implausible length is rejected, not iterated', async () => {
  const { logger, manager } = setup();
  const hostile = new Plain(logger, 'hostile');
  await manager.registerComponent(hostile);
  hostile.getDependencies = (): string[] =>
    new Proxy<string[]>([], {
      get: (target, property, receiver): unknown =>
        property === 'length'
          ? Number.POSITIVE_INFINITY
          : Reflect.get(target, property, receiver),
    });

  const { release } = claimReports();
  let result;

  try {
    result = manager.validateDependencies();
  } finally {
    release();
  }

  expect(result.valid).toBe(false);
  expect(result.invalidDependencyLists[0]?.componentName).toBe('hostile');
});

test(
  'an infinite-length dependency list fails registration instead of hanging',
  async () => {
    const { logger, manager } = setup();
    const hostile = new Plain(logger, 'hostile');
    hostile.getDependencies = (): string[] =>
      new Proxy<string[]>([], {
        get: (target, property, receiver): unknown =>
          property === 'length'
            ? Number.POSITIVE_INFINITY
            : Reflect.get(target, property, receiver),
      });

    const { release } = claimReports();
    let registration;

    try {
      registration = await manager.registerComponent(hostile);
    } finally {
      release();
    }

    expect(registration.success).toBe(false);
    expect(registration.code).toBe('operation_crashed');
  },
  { timeout: 2000 },
);

test('a component with several unreadable getters is listed once', async () => {
  const { logger, manager } = setup();
  const a = new Plain(logger, 'a');
  await manager.registerComponent(a);
  a.isOptional = (): never => {
    throw new Error('isOptional exploded');
  };
  a.getDependencies = (): never => {
    throw new Error('getDependencies exploded');
  };

  const { release } = claimReports();
  let result;

  try {
    result = manager.validateDependencies();
  } finally {
    release();
  }

  expect(result.invalidDependencyLists).toHaveLength(1);
  expect(result.summary.totalInvalidDependencyLists).toBe(1);
});

test('a broken getDependencies() is reported once, not on every read', async () => {
  const { logger, manager } = setup();
  const hostile = new Plain(logger, 'hostile');
  await manager.registerComponent(hostile);
  await manager.registerComponent(new Plain(logger, 'a'));
  await manager.startAllComponents();
  hostile.getDependencies = (): never => {
    throw new Error('getDependencies exploded');
  };

  const { reports, release } = claimReports();

  try {
    for (let index = 0; index < 3; index++) {
      await manager.stopComponent('a');
      await manager.startComponent('a');
    }
  } finally {
    release();
  }

  expect(
    reports.filter((report) =>
      (report as Error).message.includes('dependencies of hostile'),
    ),
  ).toHaveLength(1);
});

test("one component's bad dependency entry does not break the startup or shutdown order", async () => {
  const { logger, manager } = setup();
  const stopOrder: string[] = [];
  const api = new Plain(logger, 'api', ['db']);
  api.stop = (): Promise<void> => {
    stopOrder.push('api');
    return Promise.resolve();
  };
  const db = new Plain(logger, 'db');
  db.stop = (): Promise<void> => {
    stopOrder.push('db');
    return Promise.resolve();
  };
  const broken = new Plain(logger, 'broken');
  Object.assign(broken, { optional: true });
  broken.getDependencies = (): string[] => [undefined as unknown as string];
  await manager.registerComponent(api);
  await manager.registerComponent(db);
  await manager.registerComponent(broken);

  const { release } = claimReports();

  try {
    const startup = await manager.startAllComponents();

    // The optional component fails its own start; the rest start in order.
    expect(startup.success).toBe(true);
    expect(startup.failedOptionalComponents.map((f) => f.name)).toEqual([
      'broken',
    ]);

    // An unrelated registration is unaffected.
    expect(
      (await manager.registerComponent(new Plain(logger, 'other'))).success,
    ).toBe(true);

    await manager.stopAllComponents();
  } finally {
    release();
  }

  expect(stopOrder).toEqual(['api', 'db']);
});

test('a dependency entry String() cannot render does not discard the valid ones', async () => {
  const { logger, manager } = setup();
  const hostile = new Plain(logger, 'hostile');
  await manager.registerComponent(new Plain(logger, 'a'));
  await manager.registerComponent(hostile);
  await manager.startAllComponents();
  hostile.getDependencies = (): string[] => [
    'a',
    Object.create(null) as string,
  ];

  const { release } = claimReports();

  try {
    // `a` is still known to have a running dependent.
    expect((await manager.stopComponent('a')).code).toBe(
      'has_running_dependents',
    );
  } finally {
    release();
  }
});

test('a re-registered instance has a broken dependency list reported again', async () => {
  const { logger, manager } = setup();
  const hostile = new Plain(logger, 'hostile');
  await manager.registerComponent(hostile);
  await manager.registerComponent(new Plain(logger, 'a'));
  await manager.startAllComponents();
  hostile.getDependencies = (): string[] => [7 as unknown as string];

  const { reports, release } = claimReports();

  try {
    await manager.stopComponent('a');
    await manager.stopComponent('hostile');
    await manager.unregisterComponent('hostile');
    await manager.registerComponent(hostile);
    await manager.startComponent('a');
    await manager.stopComponent('a');
  } finally {
    release();
  }

  expect(
    reports.filter((report) =>
      (report as Error).message.includes('dependencies of hostile'),
    ).length,
  ).toBeGreaterThanOrEqual(2);
});

test('a broken own dependency list fails its start as missing_dependency, reported once', async () => {
  const { logger, manager } = setup();
  const broken = new Plain(logger, 'broken');
  await manager.registerComponent(broken);
  broken.getDependencies = (): string[] => undefined as unknown as string[];

  const { reports, release } = claimReports();

  try {
    for (let index = 0; index < 3; index++) {
      const result = await manager.startComponent('broken');
      expect(result.code).toBe('missing_dependency');
    }
  } finally {
    release();
  }

  expect(
    reports.filter((report) =>
      (report as Error).message.includes('dependencies of broken'),
    ),
  ).toHaveLength(1);
});

test('a running component whose dependency list broke answers already running', async () => {
  const { logger, manager } = setup();
  const a = new Plain(logger, 'a');
  await manager.registerComponent(a);
  await manager.startComponent('a');
  a.getDependencies = (): never => {
    throw new Error('getDependencies exploded');
  };

  const { release } = claimReports();

  try {
    expect((await manager.startComponent('a')).code).toBe(
      'component_already_running',
    );
  } finally {
    release();
  }
});

test('a registration candidate with a non-string dependency entry is reported', async () => {
  const { logger, manager } = setup();
  const c = new Plain(logger, 'c');
  c.getDependencies = (): string[] => ['db', 42 as unknown as string];

  const { reports, release } = claimReports();

  try {
    expect((await manager.registerComponent(c)).success).toBe(true);
  } finally {
    release();
  }

  expect(hasReport(reports, 'registration dependencies of c')).toBe(true);
});

test('validateDependencies() reports a broken list once across calls', async () => {
  const { logger, manager } = setup();
  const hostile = new Plain(logger, 'hostile');
  await manager.registerComponent(hostile);
  hostile.getDependencies = (): never => {
    throw new Error('getDependencies exploded');
  };

  const { reports, release } = claimReports();

  try {
    for (let index = 0; index < 3; index++) {
      expect(manager.validateDependencies().valid).toBe(false);
    }
  } finally {
    release();
  }

  expect(
    reports.filter((report) =>
      (report as Error).message.includes('dependencies of hostile'),
    ),
  ).toHaveLength(1);
});

test('a start re-entered from its own getDependencies() runs start() once', async () => {
  const { logger, manager } = setup();
  const c = new Plain(logger, 'c');
  let startCalls = 0;
  let hasReentered = false;
  let innerStart: Promise<unknown> | undefined;
  c.start = async (): Promise<void> => {
    startCalls++;
    await sleep(5);
  };
  await manager.registerComponent(c);
  c.getDependencies = (): string[] => {
    if (!hasReentered) {
      hasReentered = true;
      innerStart = manager.startComponent('c');
    }

    return [];
  };

  const outer = await manager.startComponent('c');
  const inner = (await innerStart) as { success: boolean; code?: string };

  // Whichever claims first starts it; the other is refused as starting.
  expect(startCalls).toBe(1);
  expect([outer.success, inner.success].sort()).toEqual([false, true]);
  expect([outer.code, inner.code]).toContain('component_already_starting');
});

test("a registration refused as a cycle does not spend the next registration's report", async () => {
  const { logger, manager } = setup();
  await manager.registerComponent(new Plain(logger, 'a', ['b']));
  const b = new Plain(logger, 'b');
  b.getDependencies = (): string[] => ['a', 5 as unknown as string];

  const { reports, release } = claimReports();

  const reportsOfB = (): number =>
    reports.filter((report) =>
      (report as Error).message.includes('dependencies of b'),
    ).length;

  try {
    expect((await manager.registerComponent(b)).code).toBe('dependency_cycle');
    expect(reportsOfB()).toBe(0);

    await manager.unregisterComponent('a');
    expect((await manager.registerComponent(b)).success).toBe(true);
    expect(reportsOfB()).toBe(1);
  } finally {
    release();
  }
});

test('validateDependencies() reads a throwing isOptional() as required, as startup does', async () => {
  const { logger, manager } = setup();
  const a = new Plain(logger, 'a');
  a.isOptional = (): never => {
    throw new Error('isOptional exploded');
  };
  await manager.registerComponent(a);

  const { reports, release } = claimReports();
  let result;

  try {
    result = manager.validateDependencies();
    manager.validateDependencies();
  } finally {
    release();
  }

  expect(result.valid).toBe(true);
  expect(result.invalidDependencyLists).toHaveLength(0);
  expect(
    reports.filter((report) =>
      (report as Error).message.includes('isOptional of a'),
    ),
  ).toHaveLength(1);
  expect((await manager.startAllComponents()).success).toBe(true);
});

test("allowNonRunningDependencies does not read a dependency's isOptional()", async () => {
  const { logger, manager } = setup();
  const db = new Plain(logger, 'db');
  let isOptionalCalls = 0;
  db.isOptional = (): boolean => {
    isOptionalCalls++;
    throw new Error('isOptional exploded');
  };
  await manager.registerComponent(db);
  await manager.registerComponent(new Plain(logger, 'api', ['db']));
  isOptionalCalls = 0;

  const { reports, release } = claimReports();

  try {
    const result = await manager.startComponent('api', {
      allowNonRunningDependencies: true,
    });
    expect(result.success).toBe(true);
  } finally {
    release();
  }

  expect(isOptionalCalls).toBe(0);
  expect(reports).toHaveLength(0);
});

test('a bulk startup reads each dependency list once, for its order, loop and start', async () => {
  const { logger, manager } = setup();
  const api = new Plain(logger, 'api');
  await manager.registerComponent(api);
  let reads = 0;
  api.getDependencies = (): string[] => {
    reads++;

    return [];
  };

  expect((await manager.startAllComponents()).success).toBe(true);
  // One read, shared by the startup order, the loop's skip check and the start.
  expect(reads).toBe(1);
});

test('a start whose component was replaced by its own getDependencies() is refused', async () => {
  const { logger, manager } = setup();
  const c = new Plain(logger, 'c');
  const replacement = new Plain(logger, 'c');
  let startCalls = 0;
  const countStart = (): Promise<void> => {
    startCalls++;

    return Promise.resolve();
  };
  c.start = countStart;
  replacement.start = countStart;
  await manager.registerComponent(c);
  c.getDependencies = (): string[] => {
    void manager.unregisterComponent('c');
    void manager.registerComponent(replacement);

    return [];
  };

  const result = await manager.startComponent('c');

  expect(manager.getComponentInstance('c')).toBe(replacement);
  expect(result.code).toBe('component_not_found');
  expect(startCalls).toBe(0);
});

test('a registration made from inside a dependency read is ordered with the rest', async () => {
  const { logger, manager } = setup();
  const a = new Plain(logger, 'a');
  await manager.registerComponent(a);
  await manager.registerComponent(new Plain(logger, 'b', ['a']));
  let hasRegistered = false;
  a.getDependencies = (): string[] => {
    if (!hasRegistered) {
      hasRegistered = true;
      void manager.insertComponentAt(new Plain(logger, 'z'), 'start');
      void manager.registerComponent(new Plain(logger, 'y'));
    }

    return [];
  };

  const order = manager.getStartupOrder();

  // The live registry once the reads settle, as a startup would order it.
  expect(order.success).toBe(true);
  expect(order.startupOrder).toEqual(['z', 'a', 'b', 'y']);
});

test('a dependency that is stopping does not count as running for a start', async () => {
  const { logger, manager } = setup();
  const db = new Plain(logger, 'db');
  const stopGate = deferred();
  db.stop = (): Promise<void> => stopGate.promise;
  await manager.registerComponent(db);
  await manager.registerComponent(new Plain(logger, 'api', ['db']));
  await manager.startComponent('db');

  const stopping = manager.stopComponent('db');
  const result = await manager.startComponent('api');
  stopGate.resolve();
  await stopping;

  expect(result.code).toBe('dependency_not_running');
  expect(manager.isComponentRunning('api')).toBe(false);
});

test('a dependency stopped by a getter read before the claim blocks the start', async () => {
  const { logger, manager } = setup();
  await manager.registerComponent(new Plain(logger, 'db'));
  const api = new Plain(logger, 'api', ['db']);
  await manager.registerComponent(api);
  await manager.startComponent('db');
  let stopping: Promise<unknown> | undefined;
  Object.defineProperty(api, 'startupTimeoutMS', {
    get: (): number => {
      stopping ??= manager.stopComponent('db');

      return 1_000;
    },
  });

  const result = await manager.startComponent('api');
  await stopping;

  expect(result.code).toBe('dependency_not_running');
  expect(manager.isComponentRunning('api')).toBe(false);
});

test('a registration re-entered under the same name does not register it twice', async () => {
  const { logger, manager } = setup();
  const a = new Plain(logger, 'a');
  await manager.registerComponent(a);
  let hasReentered = false;
  a.getDependencies = (): string[] => {
    if (!hasReentered) {
      hasReentered = true;
      void manager.registerComponent(new Plain(logger, 'x'));
    }

    return [];
  };

  const result = await manager.registerComponent(new Plain(logger, 'x'));

  expect(result.code).toBe('duplicate_name');
  expect(manager.getComponentNames()).toEqual(['a', 'x']);
});

test('a registration survives lazy wiring that registers a helper when read', async () => {
  const { logger, manager } = setup();
  const a = new Plain(logger, 'a');
  await manager.registerComponent(a);
  let isInside = false;
  let count = 0;
  a.getDependencies = (): string[] => {
    if (!isInside) {
      isInside = true;
      void manager.registerComponent(new Plain(logger, `extra-${count++}`));
      isInside = false;
    }

    return [];
  };

  const result = await manager.registerComponent(new Plain(logger, 'x'));

  expect(result.success).toBe(true);
  expect(manager.getComponentNames()).toContain('x');
});

test('a registry that every read keeps growing refuses the registration', async () => {
  const { logger, manager } = setup();
  let isInside = false;
  let count = 0;

  // Each link's read registers the next link, whose read registers the next.
  class Link extends Plain {
    public override getDependencies(): string[] {
      if (!isInside) {
        isInside = true;
        void manager.registerComponent(new Link(logger, `link-${count++}`));
        isInside = false;
      }

      return [];
    }
  }

  isInside = true;
  await manager.registerComponent(new Link(logger, 'first'));
  isInside = false;

  const { reports, release } = claimReports();
  let result;

  try {
    result = await manager.registerComponent(new Plain(logger, 'x'));
  } finally {
    release();
  }

  expect(result.code).toBe('operation_crashed');
  expect(result.reason).toContain('kept changing');
  expect(manager.getComponentNames()).not.toContain('x');
  expect(hasReport(reports, 'lifecycle-manager registerComponent')).toBe(true);
});

test('a registration refuses once a shutdown begins during its dependency reads', async () => {
  const { logger, manager } = setup();
  const a = new Plain(logger, 'a');
  await manager.registerComponent(a);
  let shutdown: Promise<unknown> | undefined;
  a.getDependencies = (): string[] => {
    shutdown ??= manager.stopAllComponents();

    return [];
  };

  const result = await manager.registerComponent(new Plain(logger, 'x'));
  await shutdown;

  expect(result.code).toBe('shutdown_in_progress');
  expect(manager.getComponentNames()).toEqual(['a']);
});

test('a cycle found against a registry that moved is checked again', async () => {
  const { logger, manager } = setup();
  const a = new Plain(logger, 'a', ['x']);
  await manager.registerComponent(a);
  let hasReentered = false;
  a.getDependencies = (): string[] => {
    if (!hasReentered) {
      hasReentered = true;
      void manager.unregisterComponent('a');
    }

    return ['x'];
  };

  // `a` depends on `x` and `x` on `a` - a cycle, until `a` is gone.
  const result = await manager.registerComponent(new Plain(logger, 'x', ['a']));

  expect(result.success).toBe(true);
  expect(manager.getComponentNames()).toEqual(['x']);
});

test('validateDependencies() checks the registry as it is once its reads settle', async () => {
  const { logger, manager } = setup();
  const x = new Plain(logger, 'x');
  await manager.registerComponent(x);
  await manager.registerComponent(new Plain(logger, 'db'));
  await manager.registerComponent(new Plain(logger, 'api', ['db']));
  let hasReentered = false;
  x.getDependencies = (): string[] => {
    if (!hasReentered) {
      hasReentered = true;
      void manager.unregisterComponent('db');
    }

    return [];
  };

  const result = manager.validateDependencies();

  expect(manager.getComponentNames()).toEqual(['x', 'api']);
  expect(result.valid).toBe(false);
  expect(result.missingDependencies).toEqual([
    {
      componentName: 'api',
      componentIsOptional: false,
      missingDependency: 'db',
    },
  ]);
});

test('validateDependencies() does not answer valid from a stale read of an unsettled registry', async () => {
  const { logger, manager } = setup();
  let isInside = false;

  // Each one's read unregisters and registers the other again, so every round of
  // reads leaves the other's answer stale - for a registration that is gone - and
  // the reads never settle. Every list is `[]`, so stale answers would look valid.
  class Swapper extends Plain {
    public partner?: Swapper;

    public override getDependencies(): string[] {
      if (!isInside && this.partner !== undefined) {
        isInside = true;
        void manager.unregisterComponent(this.partner.getName());
        void manager.registerComponent(this.partner);
        isInside = false;
      }

      return [];
    }
  }

  const a = new Swapper(logger, 'a');
  const b = new Swapper(logger, 'b');
  a.partner = b;
  b.partner = a;
  isInside = true;
  await manager.registerComponent(a);
  await manager.registerComponent(b);
  isInside = false;

  const { release } = claimReports();
  let result;

  try {
    result = manager.validateDependencies();
  } finally {
    isInside = true;
    await sleep(0);
    release();
  }

  expect(manager.getComponentNames().sort()).toEqual(['a', 'b']);
  expect(result.valid).toBe(false);
  // Only the component left holding a list read for a replaced registration is
  // unread; one holding its current registration's answer is not reported as broken.
  expect(
    result.invalidDependencyLists.map(({ componentName }) => componentName),
  ).toEqual(['b']);
  for (const { error } of result.invalidDependencyLists) {
    expect(error.message).toContain('kept changing');
  }
});

test('a registration made while dependents are listed does not list one twice', async () => {
  const { logger, manager } = setup();
  const a = new Plain(logger, 'a', ['db']);
  await manager.registerComponent(new Plain(logger, 'db'));
  await manager.registerComponent(a);
  await manager.startAllComponents();
  let hasReentered = false;
  a.getDependencies = (): string[] => {
    if (!hasReentered) {
      hasReentered = true;
      void manager.insertComponentAt(new Plain(logger, 'z'), 'start');
    }

    return ['db'];
  };

  try {
    const result = await manager.stopComponent('db');
    expect(result.code).toBe('has_running_dependents');
    expect(result.reason).toContain('running dependents: a.');
    expect(manager.getComponentStatus('db')?.state).toBe('running');
  } finally {
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a throwing _isRegisteredWithManager() still emits registration-rejected', async () => {
  const { logger, manager } = setup();
  const c = new Plain(logger, 'c');
  c._isRegisteredWithManager = (): never => {
    throw new Error('isRegistered exploded');
  };
  const rejected: unknown[] = [];
  manager.on('component:registration-rejected', (event) => {
    rejected.push(event);
  });

  const { release } = claimReports();
  let result;

  try {
    result = await manager.registerComponent(c);
  } finally {
    release();
  }

  expect(result.code).toBe('operation_crashed');
  expect(rejected).toHaveLength(1);
});

test('a component registered by _isRegisteredWithManager() is checked with the rest', async () => {
  const { logger, manager } = setup();
  const trigger = new Plain(logger, 'trigger');
  const db = new Plain(logger, 'db');
  let registration: Promise<{ code?: string }> | undefined;
  db._isRegisteredWithManager = (): boolean => {
    // Registers a component that requires `db`, mid-startup.
    void manager.registerComponent(new Plain(logger, 'api', ['db']));

    return false;
  };
  trigger.start = (): Promise<void> => {
    registration = manager.registerComponent(db);

    return Promise.resolve();
  };
  await manager.registerComponent(trigger);

  await manager.startAllComponents();
  const result = await registration;

  expect(result?.code).toBe('startup_in_progress');
});

test("a registration refused during a shutdown reads no component's list", async () => {
  const { logger, manager } = setup();
  const a = new Plain(logger, 'a');
  const stopGate = deferred();
  a.stop = (): Promise<void> => stopGate.promise;
  await manager.registerComponent(a);
  await manager.startAllComponents();
  let registeredReads = 0;
  a.getDependencies = (): string[] => {
    registeredReads++;

    return [];
  };
  let candidateReads = 0;
  const candidate = new Plain(logger, 'x');
  candidate.getDependencies = (): string[] => {
    candidateReads++;

    return [];
  };

  const shutdown = manager.stopAllComponents();
  // Only the registration's reads: the shutdown pass reads lists to order its stops.
  registeredReads = 0;
  const result = await manager.registerComponent(candidate);
  stopGate.resolve();
  await shutdown;

  expect(result.code).toBe('shutdown_in_progress');
  expect(candidateReads).toBe(0);
  // None at all - not even for the startup order the refusal result reports, which
  // comes from what registration read: nothing, during a shutdown.
  expect(registeredReads).toBe(0);
});

test('an instance registered with another manager by its own read is refused', async () => {
  const { logger, manager } = setup();
  const other = setup().manager;
  const c = new Plain(logger, 'c');
  let hasReentered = false;
  c.getDependencies = (): string[] => {
    if (!hasReentered) {
      hasReentered = true;
      void other.registerComponent(c);
    }

    return [];
  };

  const result = await manager.registerComponent(c);

  expect(result.code).toBe('duplicate_instance');
  expect(manager.getComponentNames()).toEqual([]);
});

test('a list that answers differently per read cannot split the order from the start', async () => {
  const { logger, manager } = setup();
  await manager.registerComponent(new Plain(logger, 'a'));
  await manager.registerComponent(new Plain(logger, 'b'));
  const c = new Plain(logger, 'c');
  // First in the registry, so the order puts it right after its first answer.
  await manager.insertComponentAt(c, 'start');
  let reads = 0;
  c.getDependencies = (): string[] => (reads++ === 0 ? ['a'] : ['b']);

  expect((await manager.startAllComponents()).success).toBe(true);
});

test('a failure after the commit of an insert reports where it landed', async () => {
  const { logger, manager } = setup();
  await manager.registerComponent(new Plain(logger, 'a'));
  await manager.registerComponent(new Plain(logger, 'b'));
  const events: Array<{ name: string; targetFound?: boolean }> = [];
  manager.on(
    'component:registered',
    (event: { name: string; targetFound?: boolean }) => {
      events.push(event);
    },
  );
  crashFirstRegisteredEvent(manager);

  const { release } = claimReports();
  let result;

  try {
    result = await manager.insertComponentAt(
      new Plain(logger, 'c'),
      'after',
      'a',
    );
  } finally {
    release();
  }

  expect(result.success).toBe(false);
  expect(result.registered).toBe(true);
  expect(result.targetFound).toBe(true);
  expect(result.manualPositionRespected).toBe(true);
  expect(result.actualPosition?.index).toBe(1);
  expect(events.find((event) => event.name === 'c')?.targetFound).toBe(true);
});

test('an instance registered elsewhere by a list read after its last answer is refused', async () => {
  const { logger, manager } = setup();
  const other = setup().manager;
  // A list to read, so the instance is asked again once the reads settle.
  await manager.registerComponent(new Plain(logger, 'seed'));
  let hasFired = false;
  const helper = new Plain(logger, 'helper');
  let calls = 0;

  class Candidate extends Plain {
    public override _isRegisteredWithManager(): boolean {
      // The second answer registers a helper, whose list is read after it.
      if (calls++ === 1) {
        void manager.registerComponent(helper);
      }

      return super._isRegisteredWithManager();
    }
  }

  const candidate = new Candidate(logger, 'candidate');
  helper.getDependencies = (): string[] => {
    // Once the helper is registered: its read registers the candidate elsewhere.
    if (!hasFired && manager.getComponentNames().includes('helper')) {
      hasFired = true;
      void other.registerComponent(candidate);
    }

    return [];
  };

  const result = await manager.registerComponent(candidate);

  expect(hasFired).toBe(true);
  expect(result.code).toBe('duplicate_instance');
  expect(manager.getComponentNames()).not.toContain('candidate');
});

test('registration stops reading lists once a read begins a shutdown', async () => {
  const { logger, manager } = setup();
  const a = new Plain(logger, 'a');
  const b = new Plain(logger, 'b');
  await manager.registerComponent(a);
  await manager.registerComponent(b);
  await manager.startAllComponents();
  let shutdown: Promise<unknown> | undefined;
  a.getDependencies = (): string[] => {
    if (new Error().stack?.includes('readRegistry') === true) {
      shutdown ??= manager.stopAllComponents();
    }

    return [];
  };
  let registrationReadsOfB = 0;
  b.getDependencies = (): string[] => {
    if (new Error().stack?.includes('readRegistry') === true) {
      registrationReadsOfB++;
    }

    return [];
  };

  const result = await manager.registerComponent(new Plain(logger, 'x'));
  await shutdown;

  expect(result.code).toBe('shutdown_in_progress');
  expect(registrationReadsOfB).toBe(0);
});

test('a successful registration reports where it is after its auto-start', async () => {
  const { logger, manager } = setup();
  const c = new Plain(logger, 'c');
  c.start = async (): Promise<void> => {
    await manager.insertComponentAt(new Plain(logger, 'other'), 'start');
  };

  const result = await manager.insertComponentAt(c, 'end', undefined, {
    autoStart: true,
  });

  expect(result.success).toBe(true);
  expect(manager.getComponentNames()).toEqual(['other', 'c']);
  expect(result.registrationIndexAfter).toBe(1);
  expect(result.actualPosition).toEqual({
    index: 1,
    description: 'at end, after other',
  });
});

test('a failure after the commit describes the position as it is then', async () => {
  const { logger, manager } = setup();
  const c = new Plain(logger, 'c');
  c.start = async (): Promise<void> => {
    await manager.registerComponent(new Plain(logger, 'b'));
  };
  crashFirstRegisteredEvent(manager, 'c');

  const { release } = claimReports();
  let result;

  try {
    result = await manager.insertComponentAt(c, 'end', undefined, {
      autoStart: true,
    });
  } finally {
    release();
  }

  expect(result.success).toBe(false);
  expect(result.actualPosition).toEqual({
    index: 0,
    description: 'at start, before b',
  });
});

test('registration asks the instance once when nothing was read', async () => {
  const { logger, manager } = setup();
  let calls = 0;

  class Counted extends Plain {
    public override _isRegisteredWithManager(): boolean {
      calls++;

      return super._isRegisteredWithManager();
    }
  }

  expect(
    (await manager.registerComponent(new Counted(logger, 'c'))).success,
  ).toBe(true);
  expect(calls).toBe(1);
});

test('a registration that fails before its own commit does not claim a re-entrant one', async () => {
  const { logger, manager } = setup();
  let calls = 0;

  class Candidate extends Plain {
    public override _isRegisteredWithManager(): boolean {
      // The outer registration's ask, after the inner one committed.
      if (++calls === 2) {
        throw new Error('isRegistered exploded');
      }

      return super._isRegisteredWithManager();
    }
  }

  const c = new Candidate(logger, 'c');
  let hasReentered = false;
  c.getDependencies = (): string[] => {
    if (!hasReentered) {
      hasReentered = true;
      void manager.registerComponent(c);
    }

    return [];
  };
  const registered: unknown[] = [];
  manager.on('component:registered', (event: { name: string }) => {
    if (event.name === 'c') {
      registered.push(event);
    }
  });

  const { release } = claimReports();
  let result;

  try {
    result = await manager.registerComponent(c);
  } finally {
    release();
  }

  expect(manager.getComponentNames()).toEqual(['c']);
  expect(result.success).toBe(false);
  expect(result.registered).toBe(false);
  expect(registered).toHaveLength(1);
});

test('a failure right after the commit still reports the order it computed', async () => {
  const { logger, manager } = setup();
  await manager.registerComponent(new Plain(logger, 'a'));
  (
    coreOf(manager).registration as unknown as {
      isManualPositionRespected: () => never;
    }
  ).isManualPositionRespected = (): never => {
    throw new Error('crash after commit');
  };

  const { release } = claimReports();
  let result;

  try {
    result = await manager.registerComponent(new Plain(logger, 'c', ['a']));
  } finally {
    release();
  }

  expect(result.success).toBe(false);
  expect(result.registered).toBe(true);
  expect(result.startupOrder).toEqual(['a', 'c']);
});

test('components registered by the startup order reads are ordered and started', async () => {
  const { logger, manager } = setup();
  const a = new Plain(logger, 'a');
  await manager.registerComponent(a);
  let hasRegistered = false;
  a.getDependencies = (): string[] => {
    if (
      !hasRegistered &&
      new Error().stack?.includes('startAllComponents') === true
    ) {
      hasRegistered = true;
      void manager.registerComponent(new Plain(logger, 'auto', ['a']), {
        autoStart: true,
      });
      void manager.registerComponent(new Plain(logger, 'plain', ['a']));
    }

    return [];
  };

  const startup = await manager.startAllComponents();

  expect(startup.success).toBe(true);
  expect(startup.startedComponents).toEqual(['a', 'auto', 'plain']);
  expect(manager.isComponentRunning('auto')).toBe(true);
  expect(manager.isComponentRunning('plain')).toBe(true);
});

test('a successful registration reports its own instance, not one under its name', async () => {
  const { logger, manager } = setup();
  const c = new Plain(logger, 'c');
  const replacement = new Plain(logger, 'c');
  // Stands in for the component being unregistered and another registered under its
  // name while its auto-start finished - which a real unregister cannot do mid-start.
  manager.once('component:started', () => {
    // Inject the committed entries to simulate replacement.
    (
      manager as unknown as { state: { components: Plain[] } }
    ).state.components = [replacement];
  });

  const result = await manager.insertComponentAt(c, 'end', undefined, {
    autoStart: true,
  });

  expect(result.success).toBe(true);
  expect(result.registrationIndexAfter).toBeNull();
  expect(result.actualPosition).toBeUndefined();
});

test('the safety net answers registered as the registration would', async () => {
  const { logger, manager } = setup();
  let calls = 0;

  class Candidate extends Plain {
    public override _isRegisteredWithManager(): boolean {
      // The outer registration's ask, after the inner one committed.
      if (++calls === 2) {
        throw new Error('isRegistered exploded');
      }

      return super._isRegisteredWithManager();
    }
  }

  const c = new Candidate(logger, 'c');
  let hasReentered = false;
  c.getDependencies = (): string[] => {
    if (!hasReentered) {
      hasReentered = true;
      void manager.registerComponent(c);
    }

    return [];
  };
  // The outer call's rejection event throws, past its own catch, into the net.
  const events = (
    manager as unknown as {
      lifecycleEvents: { componentRegistrationRejected: () => void };
    }
  ).lifecycleEvents;
  events.componentRegistrationRejected = (): void => {
    throw new Error('rejection event exploded');
  };

  const { release } = claimReports();
  let result;

  try {
    result = await manager.registerComponent(c);
  } finally {
    release();
  }

  expect(manager.getComponentNames()).toEqual(['c']);
  expect(result.code).toBe('operation_crashed');
  expect(result.registered).toBe(false);
  expect(result.registrationIndexAfter).toBeNull();
});

test('a failure after the commit announces the registration and reports what it computed', async () => {
  const { logger, manager } = setup();
  await manager.registerComponent(new Plain(logger, 'a'));
  await manager.startAllComponents();
  const registered: Array<{ name: string; targetFound?: boolean }> = [];
  manager.on(
    'component:registered',
    (event: { name: string; targetFound?: boolean }) => {
      registered.push(event);
    },
  );
  breakCatchAfterAutoStart(manager);

  const { release } = claimReports();
  let result;

  try {
    result = await manager.insertComponentAt(
      new Plain(logger, 'c'),
      'after',
      'a',
      { autoStart: true },
    );
  } finally {
    release();
  }

  expect(result.success).toBe(false);
  expect(result.registered).toBe(true);
  expect(result.startupOrder).toEqual(['a', 'c']);
  expect(result.targetFound).toBe(true);
  expect(result.manualPositionRespected).toBe(true);
  expect(result.registrationIndexAfter).toBe(1);
  expect(registered.filter((event) => event.name === 'c')).toHaveLength(1);
  expect(registered.find((event) => event.name === 'c')?.targetFound).toBe(
    true,
  );
});

test.each([
  ['answering a non-string', (): string => 42 as unknown as string],
  [
    'that throws',
    (): string => {
      throw new Error('getName exploded');
    },
  ],
] as const)(
  'a getName() %s is announced as a rejection',
  async (_label, getName) => {
    const { logger, manager } = setup();
    const c = new Plain(logger, 'c');
    c.getName = getName;
    const rejected: unknown[] = [];
    manager.on('component:registration-rejected', (event: unknown) => {
      rejected.push(event);
    });

    const { release } = claimReports();
    let result;

    try {
      result = await manager.registerComponent(c);
    } finally {
      release();
    }

    expect(result.code).toBe('operation_crashed');
    expect(rejected).toHaveLength(1);
  },
);

test('a re-registered instance whose getName() now fails is not named by its old name', async () => {
  const { logger, manager } = setup();
  const c = new Plain(logger, 'db');
  await manager.registerComponent(c);
  await manager.unregisterComponent('db');
  let calls = 0;
  c.getName = (): string => {
    calls++;
    throw new Error('getName exploded');
  };
  const rejected: Array<{ name: string }> = [];
  manager.on('component:registration-rejected', (event: { name: string }) => {
    rejected.push(event);
  });

  const { release } = claimReports();
  let result;

  try {
    result = await manager.registerComponent(c);
  } finally {
    release();
  }

  expect(result.componentName).toBe('<unknown>');
  expect(rejected.map((event) => event.name)).toEqual(['<unknown>']);
  // Asked once - the failure is not answered by running it again.
  expect(calls).toBe(1);
});

test('a registration refused before reading every list reports no startup order', async () => {
  const { logger, manager } = setup();
  // `a` depends on `b`, so the real order is [b, a].
  await manager.registerComponent(new Plain(logger, 'a', ['b']));
  await manager.registerComponent(new Plain(logger, 'b'));

  expect(manager.getStartupOrder().startupOrder).toEqual(['b', 'a']);

  const refused = await manager.insertComponentAt(
    new Plain(logger, 'c'),
    'after',
    'missing',
  );

  expect(refused.code).toBe('target_not_found');
  expect(refused.startupOrder).toEqual(['b', 'a']);

  const invalid = await manager.insertComponentAt(
    new Plain(logger, 'd'),
    'sideways' as 'start',
  );

  expect(invalid.success).toBe(false);
  expect(invalid.startupOrder).toEqual([]);
});

test('a refusal reports the order from before its listeners registered anything', async () => {
  const { logger, manager } = setup();
  await manager.registerComponent(new Plain(logger, 'a'));
  const late = new Plain(logger, 'late');
  let lateRegistration: Promise<unknown> | undefined;
  manager.once('component:registration-rejected', () => {
    lateRegistration = manager.registerComponent(late);
  });

  const refused = await manager.insertComponentAt(
    new Plain(logger, 'c'),
    'after',
    'missing',
  );
  await lateRegistration;

  expect(refused.success).toBe(false);
  expect(refused.startupOrder).toEqual(['a']);
  expect(manager.getComponentNames()).toEqual(['a', 'late']);
});

test('a refusal announces the startup order its result reports', async () => {
  const { logger, manager } = setup();
  await manager.registerComponent(new Plain(logger, 'a', ['b']));
  await manager.registerComponent(new Plain(logger, 'b'));
  const events: Array<{ startupOrder?: string[] }> = [];
  manager.on(
    'component:registration-rejected',
    (event: { startupOrder?: string[] }) => {
      events.push(event);
    },
  );

  const refused = await manager.insertComponentAt(
    new Plain(logger, 'c'),
    'after',
    'missing',
  );

  expect(refused.startupOrder).toEqual(['b', 'a']);
  expect(events[0]?.startupOrder).toEqual(['b', 'a']);
});

test('a component registered again after its list was read is read again', async () => {
  const { logger, manager } = setup();
  const b = new Plain(logger, 'b');
  const a = new Plain(logger, 'a');
  await manager.registerComponent(b);
  await manager.registerComponent(a);
  let bDependencies: string[] = [];
  b.getDependencies = (): string[] => bDependencies;
  let reRegistration: Promise<unknown> | undefined;
  let isArmed = false;
  // Read after `b`: unregisters it and registers it again, now depending on `a`.
  a.getDependencies = (): string[] => {
    if (isArmed) {
      // Disarmed first: the registration below reads this list again, re-entrantly.
      isArmed = false;
      void manager.unregisterComponent('b');
      bDependencies = ['a'];
      reRegistration = manager.insertComponentAt(b, 'start');
    }

    return [];
  };

  isArmed = true;
  const refused = await manager.insertComponentAt(
    new Plain(logger, 'c'),
    'after',
    'missing',
  );
  await reRegistration;

  expect(manager.getComponentNames()).toEqual(['b', 'a']);
  // Not [b, a]: that is the order from the list `b` had before it was registered again.
  expect(refused.startupOrder).toEqual(['a', 'b']);
});

test('a sweep over more registered components than the entity cap reuses each child', async () => {
  const { logger, manager } = setupWithSink();
  const names = Array.from({ length: 300 }, (_, index) => `c-${index}`);

  for (const name of names) {
    await manager.registerComponent(new Plain(logger, name));
  }

  const managerLogger = coreOf(manager).logger;
  const firstSweep = names.map((name) => managerLogger.entity(name));
  const secondSweep = names.map((name) => managerLogger.entity(name));

  expect(secondSweep.every((child, index) => child === firstSweep[index])).toBe(
    true,
  );
});

test('a rollback after a throwing lifecycle setter leaves what the setter set', async () => {
  const { logger, manager } = setupWithSink();
  const component = new Plain(logger, 'a');
  // What another manager would leave: its own handle, and the registered flag.
  const otherHandle = { owner: 'another manager' };
  let stored: unknown;

  Object.defineProperty(component, 'lifecycle', {
    configurable: true,
    get: () => stored,
    set: (): never => {
      stored = otherHandle;
      component._markRegistered();
      throw new Error('setter exploded');
    },
  });

  const { release } = claimReports();
  let result;

  try {
    result = await manager.registerComponent(component);
  } finally {
    release();
  }

  expect(result.registered).toBe(false);
  expect(manager.hasComponent('a')).toBe(false);
  expect(component._isRegisteredWithManager()).toBe(true);
  expect(stored).toBe(otherHandle);
});

test('a rollback after a throwing lifecycle setter clears the handle it assigned', async () => {
  const { logger, manager } = setupWithSink();
  const component = new Plain(logger, 'a');
  let stored: unknown;

  Object.defineProperty(component, 'lifecycle', {
    configurable: true,
    get: () => stored,
    set: (value: unknown): never => {
      stored = value;
      throw new Error('setter exploded');
    },
  });

  const { release } = claimReports();
  let result;

  try {
    result = await manager.registerComponent(component);
  } finally {
    release();
  }

  expect(result.registered).toBe(false);
  expect(stored).toBeUndefined();
  expect(component._isRegisteredWithManager()).toBe(false);
});

test('a neighbor named with the empty string is described', async () => {
  const { logger, manager } = setupWithSink();
  const unnamed = new Plain(logger, 'unnamed');
  unnamed.getName = (): string => '';
  await manager.registerComponent(unnamed);

  const result = await manager.insertComponentAt(new Plain(logger, 'b'), 'end');

  expect(result.actualPosition?.description).toBe('at end, after ');
});

describe('validateDependencies', () => {
  test('a chain deeper than the call stack validates instead of throwing', () => {
    const { logger, manager } = setup();
    // Registering this many through the public API takes far too long for a test, so
    // the committed registry is seeded directly: the depth is what matters here: the
    // cycle walk must not recurse once per link, which overflows around 50k components.
    const depth = 200_000;
    const components: Plain[] = [];
    for (let index = 0; index < depth; index++) {
      components.push(
        new Plain(logger, `c${index}`, index === 0 ? [] : [`c${index - 1}`]),
      );
    }
    Object.assign((manager as unknown as { state: object }).state, {
      componentEntries: components,
      components,
    });

    const result = manager.validateDependencies();

    expect(result.valid).toBe(true);
    expect(result.circularCycles).toEqual([]);
    expect(result.cycleCheckError).toBeUndefined();
  });
});

describe('registration refusal reports', () => {
  test('a refusal after rollback orders components its hooks committed', async () => {
    const { logger, manager } = setup();
    await manager.registerComponent(new Plain(logger, 'x', ['y']));
    const parent = new Plain(logger, 'parent');
    let shutdown: Promise<ShutdownResult> | undefined;
    parent._markRegistered = (): void => {
      void manager.registerComponent(new Plain(logger, 'y'));
      shutdown = manager.stopAllComponents();
    };

    const result = await manager.registerComponent(parent);
    await shutdown;

    expect(result.success).toBe(false);
    expect(result.code).toBe('shutdown_in_progress');
    expect(result.startupOrder).toEqual(['y', 'x']);
    await logger.close();
  });

  test('a removed timeout hook is refused before any dependency list is read', async () => {
    const { logger, manager } = setup();
    let peerReads = 0;
    const peer = new Plain(logger, 'peer');
    await manager.registerComponent(peer);
    peer.getDependencies = (): string[] => {
      peerReads++;
      return [];
    };
    let candidateReads = 0;
    let registeredReads = 0;
    const legacy = new Plain(logger, 'legacy');
    Object.assign(legacy, { onStartupAborted: (): void => {} });
    legacy.getDependencies = (): string[] => {
      candidateReads++;
      return [];
    };
    legacy._isRegisteredWithManager = (): boolean => {
      registeredReads++;
      return false;
    };

    const result = await manager.registerComponent(legacy);

    expect(result.code).toBe('invalid_options');
    expect(result.startupOrder).toEqual([]);
    expect(candidateReads).toBe(0);
    expect(registeredReads).toBe(0);
    expect(peerReads).toBe(0);
    await logger.close();
  });
});

describe('constructor name', () => {
  const logger = (): Logger =>
    new Logger({ sinks: [new ArraySink()], callProcessExit: false });

  test.each([42, '', {}, true])('refuses %p', (name) => {
    expect(
      () =>
        new LifecycleManager({
          logger: logger(),
          name: name as unknown as string,
        }),
    ).toThrow(new TypeError('name must be a non-empty string'));
  });

  test('null or omitted is the default, and the service logger is built from it', () => {
    for (const name of [null, undefined, 'my-app']) {
      const root = logger();
      const service = spyOn(root, 'service');
      new LifecycleManager({
        logger: root,
        name,
      });
      expect(service).toHaveBeenCalledWith(name ?? 'lifecycle-manager');
    }
  });

  test('an invalid option is refused before the service logger is built', () => {
    const root = logger();
    const service = spyOn(root, 'service');
    expect(
      () =>
        new LifecycleManager({
          logger: root,
          messageTimeoutMS: Number.NaN,
        }),
    ).toThrow();
    expect(service).not.toHaveBeenCalled();
  });
});

test('an auto-start is skipped when a sink replaces the registration before it runs', async () => {
  // eslint-disable-next-line prefer-const -- assigned after the sink that reads it
  let manager!: LifecycleManager;
  let isArmed = false;
  const entries: LogEntry[] = [];
  const logger = new Logger({
    sinks: [
      {
        write: (entry): void => {
          entries.push(entry);
          if (isArmed && entry.message === 'Component registered') {
            isArmed = false;
            void manager.unregisterComponent('a', { stopIfRunning: false });
            void manager.registerComponent(replacement);
          }
        },
      },
    ],
    callProcessExit: false,
  });
  manager = new LifecycleManager({ logger, shutdownWarningTimeoutMS: -1 });
  const original = new Plain(logger, 'a');
  const replacement = new Plain(logger, 'a');
  let replacementStarts = 0;
  replacement.start = (): Promise<void> => {
    replacementStarts++;
    return Promise.resolve();
  };

  isArmed = true;
  const result = await manager.registerComponent(original, { autoStart: true });
  await sleep(1);

  // The replacement was registered without autoStart: nothing starts it, and this
  // registration does not report the replacement's start as its own.
  expect(manager.getComponentInstance('a')).toBe(replacement);
  expect(result.autoStartAttempted).toBe(false);
  expect(result.startResult).toBeUndefined();
  expect(replacementStarts).toBe(0);
  expect(manager.isComponentRunning('a')).toBe(false);
  expect(
    entries.some(
      (entry) =>
        entry.message ===
        'AutoStart: skipped, the component was unregistered during its registration',
    ),
  ).toBe(true);
  await logger.close();
});

test('targetFound reports the target found at insertion, even if a hook removes it', async () => {
  const { logger, manager } = setup();
  await manager.registerComponent(new Plain(logger, 'target'));
  const inserted = new Plain(logger, 'inserted');
  const markRegistered = inserted._markRegistered.bind(inserted);
  inserted._markRegistered = (): void => {
    markRegistered();
    void manager.unregisterComponent('target', { stopIfRunning: false });
  };

  const result = await manager.insertComponentAt(inserted, 'after', 'target');

  expect(result.success).toBe(true);
  expect(manager.hasComponent('target')).toBe(false);
  expect(result.targetFound).toBe(true);
});

test('an auto-start is skipped when a sink re-registers the same instance before it runs', async () => {
  // eslint-disable-next-line prefer-const -- assigned after the sink that reads it
  let manager!: LifecycleManager;
  let isArmed = false;
  const logger = new Logger({
    sinks: [
      {
        write: (entry): void => {
          if (isArmed && entry.message === 'Component registered') {
            isArmed = false;
            void manager.unregisterComponent('a', { stopIfRunning: false });
            // The same instance, registered again without autoStart.
            void manager.registerComponent(component);
          }
        },
      },
    ],
    callProcessExit: false,
  });
  manager = new LifecycleManager({ logger, shutdownWarningTimeoutMS: -1 });
  const component = new Plain(logger, 'a');
  let starts = 0;
  component.start = (): Promise<void> => {
    starts++;
    return Promise.resolve();
  };

  isArmed = true;
  const result = await manager.registerComponent(component, {
    autoStart: true,
  });
  await sleep(1);

  // The name holds the same instance, but under the later registration, which asked
  // for no auto-start.
  expect(manager.getComponentInstance('a')).toBe(component);
  expect(result.autoStartAttempted).toBe(false);
  expect(result.startResult).toBeUndefined();
  expect(starts).toBe(0);
  expect(manager.isComponentRunning('a')).toBe(false);
  await logger.close();
});

test('targetFound reports a found target when the candidate getDependencies() throws', async () => {
  const { logger, manager } = setup();
  await manager.registerComponent(new Plain(logger, 'db'));
  const rejected: Array<{ name: string; targetFound?: boolean }> = [];
  manager.on(
    'component:registration-rejected',
    (event: { name: string; targetFound?: boolean }) => {
      rejected.push(event);
    },
  );
  const candidate = new Plain(logger, 'c');
  candidate.getDependencies = (): string[] => {
    throw new Error('dependencies unavailable');
  };

  const { reports, release } = claimReports();
  let result;

  try {
    result = await manager.insertComponentAt(candidate, 'before', 'db');
  } finally {
    release();
  }

  expect(result.success).toBe(false);
  expect(result.code).toBe('operation_crashed');
  expect(result.error?.message).toBe('dependencies unavailable');
  expect(hasReport(reports, 'registerComponent')).toBe(true);
  expect(result.targetFound).toBe(true);
  expect(rejected.find((event) => event.name === 'c')?.targetFound).toBe(true);
});

test('targetFound reports a found target when a shutdown begun in a hook rolls the insert back', async () => {
  const { logger, manager } = setup();
  await manager.registerComponent(new Plain(logger, 'target'));
  const inserted = new Plain(logger, 'inserted');
  const markRegistered = inserted._markRegistered.bind(inserted);
  let shutdown: Promise<unknown> | undefined;
  inserted._markRegistered = (): void => {
    markRegistered();
    shutdown = manager.stopAllComponents();
  };
  const rejected: Array<{ name: string; targetFound?: boolean }> = [];
  manager.on(
    'component:registration-rejected',
    (event: { name: string; targetFound?: boolean }) => {
      rejected.push(event);
    },
  );

  const result = await manager.insertComponentAt(inserted, 'after', 'target');
  await shutdown;

  expect(result.code).toBe('shutdown_in_progress');
  expect(result.registered).toBe(false);
  expect(result.targetFound).toBe(true);
  expect(rejected.find((event) => event.name === 'inserted')?.targetFound).toBe(
    true,
  );
});

test('an auto-start after a shutdown its registration log began is refused, never started', async () => {
  let shutdown: Promise<unknown> | undefined;
  const { logger, manager } = setupWithLogTrigger(
    'Component registered',
    (sinkManager) => {
      if (!sinkManager.hasComponent('a')) {
        return false;
      }
      shutdown = sinkManager.stopAllComponents();
      return true;
    },
  );
  await manager.registerComponent(new Plain(logger, 'other'));
  await manager.startAllComponents();
  const component = new Plain(logger, 'a');
  let starts = 0;
  component.start = (): Promise<void> => {
    starts++;
    return Promise.resolve();
  };

  const result = await manager.registerComponent(component, {
    autoStart: true,
  });
  await shutdown;

  expect(shutdown).toBeDefined();
  expect(result.success).toBe(true);
  expect(result.autoStartAttempted).toBe(true);
  expect(result.autoStartSucceeded).toBe(false);
  expect(result.startResult?.code).toBe('shutdown_in_progress');
  expect(starts).toBe(0);
  await logger.close();
});
