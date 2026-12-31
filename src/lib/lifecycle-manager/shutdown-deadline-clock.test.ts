import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import { testMS } from '../internal/test-time-utils';
import { deferred, Plain, setup, Stalls } from './test-helpers';

// The shutdown budget is counted from when the pass is accepted, and read from the
// clock at each stop: synchronous caller code can spend it before the timer ever runs.

// Synchronous caller code that takes `ms`, by the clock alone: the tests pay no real time for
// it, and no timer comes due, so only a clock read can notice it.
const realNow = Date.now;
let spentMS = 0;
beforeEach(() => {
  spentMS = 0;
  Date.now = () => realNow() + spentMS;
});
afterEach(() => {
  Date.now = realNow;
});
function spend(ms: number): void {
  spentMS += ms;
}

// The same in real time, for a test that needs a timer to be overdue afterward.
function block(ms: number): void {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    // busy wait: synchronous caller code
  }
}

test('time spent in shutdown-initiated listeners counts against the budget', async () => {
  const { logger, manager } = setup();
  const api = new Plain(logger, 'api');
  let stops = 0;
  api.stop = () => {
    stops++;
    return Promise.resolve();
  };
  await manager.registerComponent(api);
  await manager.startComponent('api');
  manager.once('lifecycle-manager:shutdown-initiated', () => spend(testMS(30)));
  try {
    const result = await manager.stopAllComponents({ timeoutMS: testMS(5) });
    expect(result.code).toBe('shutdown_timeout');
    expect(stops).toBe(0);
  } finally {
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a stop that spends the budget synchronously keeps the next stop from starting', async () => {
  const { logger, manager } = setup();
  const first = new Plain(logger, 'first');
  const second = new Plain(logger, 'second');
  const stopped: string[] = [];
  // Stopped in reverse registration order: `second` first.
  second.stop = () => {
    stopped.push('second');
    spend(testMS(150));
    return Promise.resolve();
  };
  first.stop = () => {
    stopped.push('first');
    return Promise.resolve();
  };
  await manager.registerComponent(first);
  await manager.registerComponent(second);
  await manager.startComponent('first');
  await manager.startComponent('second');
  try {
    // A budget that the pass's setup cannot spend, so `second` always starts, and that
    // its synchronous `stop()` always spends.
    const result = await manager.stopAllComponents({ timeoutMS: testMS(100) });
    expect(result.code).toBe('shutdown_timeout');
    expect(stopped).toEqual(['second']);
  } finally {
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a stop whose option reads spend the budget does not call stop()', async () => {
  const { logger, manager } = setup();
  const slow = new Plain(logger, 'slow');
  let stops = 0;
  slow.stop = () => {
    stops++;
    return Promise.resolve();
  };
  await manager.registerComponent(slow);
  await manager.startComponent('slow');
  // Read as the stop prepares, before it claims the component.
  Object.defineProperty(slow, 'shutdownGracefulTimeoutMS', {
    get: () => {
      spend(testMS(60));
      return 1000;
    },
    configurable: true,
  });

  try {
    const result = await manager.stopAllComponents({ timeoutMS: testMS(30) });
    expect(result.code).toBe('shutdown_timeout');
    expect(stops).toBe(0);
    expect(manager.isComponentRunning('slow')).toBe(true);
  } finally {
    Object.defineProperty(slow, 'shutdownGracefulTimeoutMS', { value: 1000 });
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a warning hook read that spends the budget keeps the hook from being called', async () => {
  const { logger, manager } = setup({
    shutdownWarningTimeoutMS: 10_000,
  });
  const slow = new Plain(logger, 'slow');
  let warnings = 0;
  Object.defineProperty(slow, 'onShutdownWarning', {
    configurable: true,
    get: () => {
      spend(testMS(60));
      return () => {
        warnings++;
        return new Promise(() => {});
      };
    },
  });
  await manager.registerComponent(slow);
  await manager.startComponent('slow');
  const timedOut: string[][] = [];
  manager.on(
    'lifecycle-manager:shutdown-warning-timeout',
    ({ pending }: { pending: string[] }) => {
      timedOut.push(pending);
    },
  );

  try {
    const startedAt = Date.now();
    const result = await manager.stopAllComponents({ timeoutMS: testMS(30) });
    expect(result.code).toBe('shutdown_timeout');
    expect(warnings).toBe(0);
    expect(timedOut).toEqual([['slow']]);
    // Not another warning budget past the pass's deadline.
    expect(Date.now() - startedAt).toBeLessThan(testMS(500));
  } finally {
    Object.defineProperty(slow, 'onShutdownWarning', { value: undefined });
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a warning hook whose turn comes after an earlier hook spent the budget is not called', async () => {
  // Longer than the hook's own time, so only the shutdown's budget can make it late.
  const { logger, manager } = setup({ shutdownWarningTimeoutMS: testMS(400) });
  const first = new Plain(logger, 'first');
  const second = new Plain(logger, 'second');
  // Whichever is warned first spends the budget.
  const warned: string[] = [];
  Object.assign(first, {
    onShutdownWarning: () => {
      warned.push('first');
      spend(testMS(250));
    },
  });
  Object.assign(second, {
    onShutdownWarning: () => {
      warned.push('second');
      spend(testMS(250));
    },
  });
  await manager.registerComponent(first);
  await manager.registerComponent(second);
  await manager.startComponent('first');
  await manager.startComponent('second');
  const timeouts: Array<{ name: string; timeoutMS: number }> = [];
  manager.on(
    'component:shutdown-warning-timeout',
    (event: { name: string; timeoutMS: number }) => {
      timeouts.push({ name: event.name, timeoutMS: event.timeoutMS });
    },
  );
  const phaseTimeouts: string[][] = [];
  manager.on(
    'lifecycle-manager:shutdown-warning-timeout',
    ({ pending }: { pending: string[] }) => {
      phaseTimeouts.push(pending);
    },
  );

  try {
    const result = await manager.stopAllComponents({ timeoutMS: testMS(100) });
    expect(result.code).toBe('shutdown_timeout');
    expect(warned).toHaveLength(1);
    // The hook called returned past the deadline: late, so timed out as well.
    expect(phaseTimeouts).toHaveLength(1);
    expect([...phaseTimeouts[0]].sort()).toEqual(['first', 'second']);
    // The budget the phase had, not the configured warning timeout.
    expect(timeouts).toHaveLength(2);
    expect(timeouts[0].timeoutMS).toBeLessThanOrEqual(testMS(100));
  } finally {
    // Cleanup warns both again: without this, each would spend it once more.
    for (const component of [first, second]) {
      Object.assign(component, { onShutdownWarning: undefined });
    }
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a fire-and-forget warning hook read that spends the budget keeps the hook from being called', async () => {
  const { logger, manager } = setup({ shutdownWarningTimeoutMS: 0 });
  const slow = new Plain(logger, 'slow');
  let warnings = 0;
  Object.defineProperty(slow, 'onShutdownWarning', {
    get: () => {
      spend(testMS(60));
      return () => {
        warnings++;
      };
    },
  });
  await manager.registerComponent(slow);
  await manager.startComponent('slow');
  const timedOut: string[][] = [];
  manager.on(
    'lifecycle-manager:shutdown-warning-timeout',
    ({ pending }: { pending: string[] }) => {
      timedOut.push(pending);
    },
  );
  let completed = 0;
  manager.on('lifecycle-manager:shutdown-warning-completed', () => {
    completed++;
  });

  try {
    const result = await manager.stopAllComponents({ timeoutMS: testMS(30) });
    expect(result.code).toBe('shutdown_timeout');
    expect(warnings).toBe(0);
    expect(timedOut).toEqual([['slow']]);
    expect(completed).toBe(0);
  } finally {
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a stalled retry whose option reads spend the budget does not call onShutdownForce()', async () => {
  const { logger, manager } = setup();
  const stuck = new Stalls(logger, 'stuck');
  await manager.registerComponent(stuck);
  await manager.startComponent('stuck');
  await manager.stopComponent('stuck');
  expect(manager.getStalledComponents().map(({ name }) => name)).toEqual([
    'stuck',
  ]);
  const forceCallsBefore = stuck.forceCalls;
  // Read as the retry prepares its force phase, before it claims the component.
  Object.defineProperty(stuck, 'shutdownForceTimeoutMS', {
    get: () => {
      spend(testMS(60));
      return 1000;
    },
    configurable: true,
  });

  try {
    const result = await manager.stopAllComponents({
      timeoutMS: testMS(30),
      retryStalled: true,
    });
    expect(result.code).toBe('shutdown_timeout');
    expect(stuck.forceCalls).toBe(forceCallsBefore);
    expect(manager.getStalledComponents().map(({ name }) => name)).toEqual([
      'stuck',
    ]);
  } finally {
    Object.defineProperty(stuck, 'shutdownForceTimeoutMS', { value: 1000 });
    await logger.close();
  }
});

test('a fire-and-forget warning hook that was called reports its own outcome when a later hook is skipped for the deadline', async () => {
  const { logger, manager } = setup({ shutdownWarningTimeoutMS: 0 });
  const first = new Plain(logger, 'first');
  const second = new Plain(logger, 'second');
  // Whichever is warned first spends the budget, and settles later.
  const called: string[] = [];
  const settleHook = deferredVoid();
  for (const component of [first, second]) {
    Object.assign(component, {
      onShutdownWarning: () => {
        called.push(component.getName());
        spend(testMS(150));
        return settleHook.promise;
      },
    });
  }
  await manager.registerComponent(first);
  await manager.registerComponent(second);
  await manager.startComponent('first');
  await manager.startComponent('second');
  const timedOut: string[] = [];
  const reportedBudgets: number[] = [];
  manager.on(
    'component:shutdown-warning-timeout',
    ({ name, timeoutMS }: { name: string; timeoutMS: number }) => {
      timedOut.push(name);
      reportedBudgets.push(timeoutMS);
    },
  );
  const completed: string[] = [];
  manager.on(
    'component:shutdown-warning-completed',
    ({ name }: { name: string }) => {
      completed.push(name);
    },
  );
  const phaseTimeouts: string[][] = [];
  manager.on(
    'lifecycle-manager:shutdown-warning-timeout',
    ({ pending }: { pending: string[] }) => {
      phaseTimeouts.push(pending);
    },
  );

  try {
    const result = await manager.stopAllComponents({ timeoutMS: testMS(100) });
    expect(result.code).toBe('shutdown_timeout');
    expect(called).toHaveLength(1);
    const skipped = called[0] === 'first' ? 'second' : 'first';
    expect(timedOut).toEqual([skipped]);
    expect(phaseTimeouts).toEqual([[skipped]]);
    // The pass's budget that ran out, not the disabled warning timeout.
    expect(reportedBudgets[0]).toBeGreaterThan(0);
    expect(reportedBudgets[0]).toBeLessThanOrEqual(testMS(100));
    settleHook.resolve();
    await new Promise((resolve) => setTimeout(resolve, testMS(10)));
    expect(completed).toEqual([called[0]]);
  } finally {
    settleHook.resolve();
    // Cleanup warns both again: without this, each would spend it once more.
    for (const component of [first, second]) {
      Object.assign(component, { onShutdownWarning: undefined });
    }
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('no further warning hook is read once a hook read has spent the budget', async () => {
  const { logger, manager } = setup({ shutdownWarningTimeoutMS: testMS(200) });
  const first = new Plain(logger, 'first');
  const second = new Plain(logger, 'second');
  let reads = 0;
  for (const component of [first, second]) {
    Object.defineProperty(component, 'onShutdownWarning', {
      get: () => {
        reads++;
        spend(testMS(60));
        return () => {};
      },
    });
  }
  await manager.registerComponent(first);
  await manager.registerComponent(second);
  await manager.startComponent('first');
  await manager.startComponent('second');

  try {
    const result = await manager.stopAllComponents({ timeoutMS: testMS(30) });
    expect(result.code).toBe('shutdown_timeout');
    expect(reads).toBe(1);
  } finally {
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a warning timeout reports the budget its hooks had after the hook reads', async () => {
  const { logger, manager } = setup({ shutdownWarningTimeoutMS: testMS(110) });
  const slow = new Plain(logger, 'slow');
  Object.defineProperty(slow, 'onShutdownWarning', {
    get: () => {
      spend(testMS(90));
      return () => new Promise(() => {});
    },
  });
  await manager.registerComponent(slow);
  await manager.startComponent('slow');
  const reportedBudgets: number[] = [];
  manager.on(
    'component:shutdown-warning-timeout',
    ({ timeoutMS }: { timeoutMS: number }) => {
      reportedBudgets.push(timeoutMS);
    },
  );

  try {
    await manager.stopAllComponents({ timeoutMS: testMS(155) });
    expect(reportedBudgets).toHaveLength(1);
    expect(reportedBudgets[0]).toBeGreaterThan(0);
    expect(reportedBudgets[0]).toBeLessThanOrEqual(testMS(65));
  } finally {
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a component whose warning hook is left unread at the deadline is reported as timed out', async () => {
  const { logger, manager } = setup({ shutdownWarningTimeoutMS: testMS(200) });
  const first = new Plain(logger, 'first');
  const second = new Plain(logger, 'second');
  // Whichever is read first spends the budget and has no hook to call.
  for (const component of [first, second]) {
    Object.defineProperty(component, 'onShutdownWarning', {
      get: () => {
        spend(testMS(60));
        return undefined;
      },
    });
  }
  await manager.registerComponent(first);
  await manager.registerComponent(second);
  await manager.startComponent('first');
  await manager.startComponent('second');
  const timedOut: string[] = [];
  manager.on(
    'component:shutdown-warning-timeout',
    ({ name }: { name: string }) => {
      timedOut.push(name);
    },
  );
  const phaseTimeouts: string[][] = [];
  manager.on(
    'lifecycle-manager:shutdown-warning-timeout',
    ({ pending }: { pending: string[] }) => {
      phaseTimeouts.push(pending);
    },
  );

  try {
    const result = await manager.stopAllComponents({ timeoutMS: testMS(30) });
    expect(result.code).toBe('shutdown_timeout');
    expect(timedOut).toHaveLength(1);
    expect(phaseTimeouts).toEqual([timedOut]);
  } finally {
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a warning announcement listener does not spend the warning timeout of the hook after it', async () => {
  const { logger, manager } = setup({ shutdownWarningTimeoutMS: testMS(700) });
  const quick = new Plain(logger, 'quick');
  const events: string[] = [];
  Object.assign(quick, {
    onShutdownWarning: () =>
      new Promise<void>((resolve) => setTimeout(resolve, 20)),
    stop: () => {
      events.push('stop');
      return Promise.resolve();
    },
  });
  await manager.registerComponent(quick);
  await manager.startComponent('quick');
  // The listener spends no real time, so a timer armed before it is looked for instead.
  // The only other one by then is the shutdown's own, far longer.
  const timers = spyOn(globalThis, 'setTimeout');
  let wasTimerArmed: boolean | undefined;
  manager.on('component:shutdown-warning', () => {
    wasTimerArmed = timers.mock.calls.some(
      ([, ms]) => ms !== undefined && ms <= testMS(700),
    );
    spend(testMS(800));
  });
  manager.on('component:shutdown-warning-completed', () => {
    events.push('completed');
  });
  manager.on('component:shutdown-warning-timeout', () => {
    events.push('timeout');
  });

  try {
    const result = await manager.stopAllComponents({
      timeoutMS: testMS(5000),
    });
    expect(result.success).toBe(true);
    expect(events).toEqual(['completed', 'stop']);
    expect(wasTimerArmed).toBe(false);
  } finally {
    timers.mockRestore();
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a warning timeout reports the budget left once the announcement listeners ran', async () => {
  const { logger, manager } = setup({ shutdownWarningTimeoutMS: testMS(200) });
  const slow = new Plain(logger, 'slow');
  Object.assign(slow, { onShutdownWarning: () => new Promise(() => {}) });
  await manager.registerComponent(slow);
  await manager.startComponent('slow');
  manager.on('component:shutdown-warning', () => spend(testMS(60)));
  const reportedBudgets: number[] = [];
  manager.on(
    'component:shutdown-warning-timeout',
    ({ timeoutMS }: { timeoutMS: number }) => {
      reportedBudgets.push(timeoutMS);
    },
  );

  try {
    await manager.stopAllComponents({ timeoutMS: testMS(100) });
    expect(reportedBudgets).toHaveLength(1);
    expect(reportedBudgets[0]).toBeLessThanOrEqual(testMS(40));
  } finally {
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a warning hook whose own timer is due after the warning timeout is reported as timed out', async () => {
  const { logger, manager } = setup({ shutdownWarningTimeoutMS: testMS(30) });
  const first = new Plain(logger, 'first');
  const second = new Plain(logger, 'second');
  // The first hook called sets a timer past the warning timeout; the next one then
  // blocks past both, so both timers are due when the phase next gets a turn.
  let calls = 0;
  const calledFirst: string[] = [];
  for (const component of [first, second]) {
    Object.assign(component, {
      onShutdownWarning: (): Promise<void> | void => {
        calls++;
        if (calls === 1) {
          calledFirst.push(component.getName());
          return new Promise<void>((resolve) =>
            setTimeout(resolve, testMS(65)),
          );
        }
        block(testMS(105));
      },
    });
  }
  await manager.registerComponent(first);
  await manager.registerComponent(second);
  await manager.startComponent('first');
  await manager.startComponent('second');
  const timedOut: string[] = [];
  manager.on(
    'component:shutdown-warning-timeout',
    ({ name }: { name: string }) => {
      timedOut.push(name);
    },
  );

  try {
    await manager.stopAllComponents({ timeoutMS: testMS(5000) });
    // The blocking hook returned past the deadline too: both are late.
    expect(timedOut).toHaveLength(2);
    expect(timedOut).toContain(calledFirst[0]);
  } finally {
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a warning hook whose turn comes after the warning timeout is not called', async () => {
  const { logger, manager } = setup({ shutdownWarningTimeoutMS: testMS(100) });
  const first = new Plain(logger, 'first');
  const second = new Plain(logger, 'second');
  // Whichever is warned first spends the warning timeout.
  const warned: string[] = [];
  for (const component of [first, second]) {
    Object.assign(component, {
      onShutdownWarning: () => {
        warned.push(component.getName());
        spend(testMS(300));
      },
    });
  }
  await manager.registerComponent(first);
  await manager.registerComponent(second);
  await manager.startComponent('first');
  await manager.startComponent('second');
  const timedOut: string[] = [];
  manager.on(
    'component:shutdown-warning-timeout',
    ({ name }: { name: string }) => {
      timedOut.push(name);
    },
  );

  try {
    const result = await manager.stopAllComponents({ timeoutMS: testMS(2000) });
    expect(result.success).toBe(true);
    expect(warned).toHaveLength(1);
    // The one called returned past the deadline, so both are timed out.
    expect([...timedOut].sort()).toEqual(['first', 'second']);
  } finally {
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a warning hook that settles in a continuation past the warning timeout is reported as timed out', async () => {
  const { logger, manager } = setup({ shutdownWarningTimeoutMS: testMS(20) });
  const first = new Plain(logger, 'first');
  const second = new Plain(logger, 'second');
  // The first hook called stays pending until the second, which blocks past the
  // warning timeout, has returned: it then settles in a continuation, ahead of the
  // phase's timer.
  let calls = 0;
  let release: () => void = () => {};
  const calledFirst: string[] = [];
  for (const component of [first, second]) {
    Object.assign(component, {
      onShutdownWarning: (): Promise<void> | void => {
        calls++;
        if (calls === 1) {
          calledFirst.push(component.getName());
          return new Promise<void>((resolve) => {
            release = resolve;
          });
        }
        spend(testMS(80));
        release();
      },
    });
  }
  await manager.registerComponent(first);
  await manager.registerComponent(second);
  await manager.startComponent('first');
  await manager.startComponent('second');
  const timedOut: string[] = [];
  manager.on(
    'component:shutdown-warning-timeout',
    ({ name }: { name: string }) => {
      timedOut.push(name);
    },
  );
  let phaseCompleted = 0;
  manager.on('lifecycle-manager:shutdown-warning-completed', () => {
    phaseCompleted++;
  });

  try {
    await manager.stopAllComponents({ timeoutMS: testMS(500) });
    expect(timedOut).toContain(calledFirst[0]);
    expect(phaseCompleted).toBe(0);
  } finally {
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a warning hook that returns in time is completed even when a later hook blocks past the warning timeout', async () => {
  const { logger, manager } = setup({ shutdownWarningTimeoutMS: testMS(20) });
  const first = new Plain(logger, 'first');
  const second = new Plain(logger, 'second');
  // The first hook called returns at once; the next one blocks past the timeout.
  let calls = 0;
  const calledFirst: string[] = [];
  for (const component of [first, second]) {
    Object.assign(component, {
      onShutdownWarning: (): void => {
        calls++;
        if (calls === 1) {
          calledFirst.push(component.getName());
          return;
        }
        spend(testMS(80));
      },
    });
  }
  await manager.registerComponent(first);
  await manager.registerComponent(second);
  await manager.startComponent('first');
  await manager.startComponent('second');
  const completed: string[] = [];
  manager.on(
    'component:shutdown-warning-completed',
    ({ name }: { name: string }) => {
      completed.push(name);
    },
  );
  const timedOut: string[] = [];
  manager.on(
    'component:shutdown-warning-timeout',
    ({ name }: { name: string }) => {
      timedOut.push(name);
    },
  );

  try {
    await manager.stopAllComponents({ timeoutMS: testMS(500) });
    expect(calls).toBe(2);
    expect(calledFirst).toHaveLength(1);
    expect(completed).toEqual(calledFirst);
    // The blocking hook returned past the timeout.
    expect(timedOut).toEqual([calledFirst[0] === 'first' ? 'second' : 'first']);
  } finally {
    await manager.stopAllComponents();
    await logger.close();
  }
});

test.each([['a plain object', (): unknown => new Map().set('key', 'value')]])(
  'a warning hook that returns %s in time keeps its own outcome when a later hook blocks past the warning timeout',
  async (_label, returnValue) => {
    const { logger, manager } = setup({ shutdownWarningTimeoutMS: testMS(20) });
    const first = new Plain(logger, 'first');
    const second = new Plain(logger, 'second');
    let calls = 0;
    const calledFirst: string[] = [];
    for (const component of [first, second]) {
      Object.assign(component, {
        onShutdownWarning: (): unknown => {
          calls++;
          if (calls === 1) {
            calledFirst.push(component.getName());
            return returnValue();
          }
          spend(testMS(80));
          return undefined;
        },
      });
    }
    await manager.registerComponent(first);
    await manager.registerComponent(second);
    await manager.startComponent('first');
    await manager.startComponent('second');
    const outcomes: string[] = [];
    for (const event of [
      'component:shutdown-warning-completed',
      'component:shutdown-warning-failed',
      'component:shutdown-warning-timeout',
    ] as const) {
      manager.on(event, ({ name }: { name: string }) => {
        outcomes.push(
          `${event.slice('component:shutdown-warning-'.length)}:${name}`,
        );
      });
    }

    try {
      await manager.stopAllComponents({ timeoutMS: testMS(500) });
      expect(calls).toBe(2);
      const blocking = calledFirst[0] === 'first' ? 'second' : 'first';
      expect([...outcomes].sort()).toEqual(
        [`completed:${calledFirst[0]}`, `timeout:${blocking}`].sort(),
      );
    } finally {
      await manager.stopAllComponents();
      await logger.close();
    }
  },
);

test.each([
  ['completed', true],
  ['failed', false],
] as const)(
  'a warning hook whose promise settles in time is %s when a microtask blocks before the phase resumes',
  async (outcome, shouldFulfill) => {
    const { logger, manager } = setup({
      shutdownWarningTimeoutMS: testMS(100),
    });
    const quick = new Plain(logger, 'quick');
    // Settles at once; a microtask queued right after it spends more than the timeout,
    // between the reaction that observes the settlement and the phase's continuation.
    Object.assign(quick, {
      onShutdownWarning: (): Promise<void> =>
        new Promise<void>((resolve, reject) => {
          queueMicrotask(() => {
            if (shouldFulfill) {
              resolve();
            } else {
              reject(new Error('warning failed'));
            }
            queueMicrotask(() => spend(testMS(120)));
          });
        }),
    });
    await manager.registerComponent(quick);
    await manager.startComponent('quick');
    const outcomes: string[] = [];
    for (const event of [
      'component:shutdown-warning-completed',
      'component:shutdown-warning-failed',
      'component:shutdown-warning-timeout',
    ] as const) {
      manager.on(event, () => {
        outcomes.push(event.slice('component:shutdown-warning-'.length));
      });
    }

    try {
      await manager.stopAllComponents({ timeoutMS: testMS(700) });
      expect(outcomes).toEqual([outcome]);
    } finally {
      await manager.stopAllComponents();
      await logger.close();
    }
  },
);

/** The terminal warning events of a single-component pass. */
async function warnOnce(
  hookReturn: () => unknown,
): Promise<{ outcomes: string[]; errors: string[] }> {
  const { logger, manager } = setup({ shutdownWarningTimeoutMS: testMS(20) });
  const only = new Plain(logger, 'only');
  Object.assign(only, { onShutdownWarning: hookReturn });
  await manager.registerComponent(only);
  await manager.startComponent('only');
  const outcomes: string[] = [];
  const errors: string[] = [];
  for (const event of [
    'component:shutdown-warning-completed',
    'component:shutdown-warning-failed',
    'component:shutdown-warning-timeout',
  ] as const) {
    manager.on(event, (data: { error?: Error }) => {
      outcomes.push(event.slice('component:shutdown-warning-'.length));
      if (data.error) {
        errors.push(data.error.message);
      }
    });
  }
  try {
    await manager.stopAllComponents({ timeoutMS: testMS(500) });
  } finally {
    await manager.stopAllComponents();
    await logger.close();
  }
  return { outcomes, errors };
}

test('a warning hook whose rejected promise has an own then of undefined is reported as failed', async () => {
  const { outcomes, errors } = await warnOnce(() => {
    const rejected = Promise.reject(new Error('warning failed'));
    void Object.defineProperty(rejected, 'then', { value: undefined });
    return rejected;
  });
  expect(outcomes).toEqual(['failed']);
  expect(errors).toEqual(['warning failed']);
});

test('a warning hook whose rejected promise has a throwing then getter is reported as failed', async () => {
  const { outcomes, errors } = await warnOnce(() => {
    const rejected = Promise.reject(new Error('warning failed'));
    void Object.defineProperty(rejected, 'then', {
      get: () => {
        throw new Error('then exploded');
      },
    });
    return rejected;
  });
  expect(outcomes).toEqual(['failed']);
  expect(errors).toEqual(['warning failed']);
});

test("a warning hook that returns in time is completed even when its value's then getter runs past the timeout", async () => {
  const { outcomes } = await warnOnce(() => ({
    get then(): undefined {
      block(testMS(40));
      return undefined;
    },
  }));
  expect(outcomes).toEqual(['completed']);
});

test('a warning hook whose promise cannot be observed is failed when a microtask blocks before the phase resumes', async () => {
  const { outcomes } = await warnOnce(() => {
    const fulfilled = Promise.resolve();
    void Object.defineProperty(fulfilled, 'constructor', {
      get: () => {
        throw new Error('constructor exploded');
      },
    });
    queueMicrotask(() => block(testMS(80)));
    return fulfilled;
  });
  expect(outcomes).toEqual(['failed']);
});

test("a warning hook whose value's then getter throws in time is failed even when the error is slow to describe", async () => {
  const { outcomes } = await warnOnce(() => ({
    get then(): never {
      const error = new Error('then exploded');
      Object.defineProperty(error, 'message', {
        get: () => {
          block(testMS(40));
          return 'then exploded';
        },
      });
      throw error;
    },
  }));
  expect(outcomes).toEqual(['failed']);
});

function deferredVoid(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

test('a dependency read that spends the shutdown budget is the last one the pass makes to order it', async () => {
  const { logger, manager } = setup();
  const names = ['first', 'second', 'third'];
  const components = names.map((name) => new Plain(logger, name));
  for (const component of components) {
    await manager.registerComponent(component);
  }
  await manager.startAllComponents();
  const reads: string[] = [];
  for (const [index, component] of components.entries()) {
    Object.defineProperty(component, 'dependencies', {
      configurable: true,
      get: () => {
        reads.push(names[index]);
        spend(testMS(60));
        return [];
      },
    });
  }

  try {
    const result = await manager.stopAllComponents({ timeoutMS: testMS(30) });
    expect(result.code).toBe('shutdown_timeout');
    expect(reads).toEqual(['first']);
  } finally {
    for (const component of components) {
      Object.defineProperty(component, 'dependencies', { value: [] });
    }
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a shutdown whose budget is spent reads no more dependency lists to protect a pending start', async () => {
  const { logger, manager } = setup();
  const database = new Plain(logger, 'database');
  const worker = new Plain(logger, 'worker', ['database']);
  const gate = deferred();
  await manager.registerComponent(database);
  await manager.registerComponent(worker);
  await manager.startComponent('database');
  worker.start = () => gate.promise;
  const starting = manager.startComponent('worker');
  const reads: string[] = [];
  for (const component of [database, worker]) {
    const name = component === database ? 'database' : 'worker';
    const dependencies = name === 'worker' ? ['database'] : [];
    Object.defineProperty(component, 'dependencies', {
      configurable: true,
      get: () => {
        reads.push(name);
        spend(testMS(60));
        return dependencies;
      },
    });
  }

  try {
    const startedAt = Date.now();
    const result = await manager.stopAllComponents({
      timeoutMS: testMS(30),
      allowStopWithPendingStarts: true,
    });
    expect(result.code).toBe('shutdown_timeout');
    // The first read spends the budget: no list is read after it.
    expect(reads).toHaveLength(1);
    expect(Date.now() - startedAt).toBeLessThan(testMS(1000));
  } finally {
    Object.defineProperty(database, 'dependencies', { value: [] });
    Object.defineProperty(worker, 'dependencies', { value: ['database'] });
    gate.resolve();
    await starting;
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a shutdown whose budget is spent reads no more dependency lists to protect a concurrent stop', async () => {
  const { logger, manager } = setup();
  // A chain under a component whose own stop is already running: the stop candidate
  // at its far end is checked against it by walking every link.
  const chain: [string, string[]][] = [
    ['database', []],
    ['cache', ['database']],
    ['api', ['cache']],
    ['worker', ['api']],
  ];
  const components = chain.map(
    ([name, dependencies]) => new Plain(logger, name, dependencies),
  );
  for (const component of components) {
    await manager.registerComponent(component);
  }
  await manager.startAllComponents();
  // Only the ends stay up, so the one stop candidate is reached through the whole chain.
  for (const name of ['api', 'cache']) {
    await manager.stopComponent(name, { allowStopWithRunningDependents: true });
  }
  const gate = deferred();
  const worker = components[3];
  worker.stop = () => gate.promise;
  const stopping = manager.stopComponent('worker', {
    timeout: testMS(5000),
  });
  const reads: string[] = [];
  for (const [index, component] of components.entries()) {
    const [name, dependencies] = chain[index];
    Object.defineProperty(component, 'dependencies', {
      configurable: true,
      get: () => {
        reads.push(name);
        // The pass's ordering reads come first and are quick, the later ones slow.
        if (reads.length > chain.length) {
          spend(testMS(300));
        }
        return dependencies;
      },
    });
  }

  try {
    const result = await manager.stopAllComponents({ timeoutMS: testMS(150) });
    expect(result.code).toBe('shutdown_timeout');
    // The first slow read spends the budget: no list is read after it.
    expect(reads).toHaveLength(chain.length + 1);
  } finally {
    for (const [index, component] of components.entries()) {
      Object.defineProperty(component, 'dependencies', {
        value: chain[index][1],
      });
    }
    gate.resolve();
    await stopping;
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a pass whose budget is spent before it classifies stalls reads no force handlers', async () => {
  const { logger, manager } = setup();
  const names = ['one', 'two', 'three'];
  let reads = 0;
  for (const name of names) {
    const stuck = new Stalls(logger, name);
    const onShutdownForce = stuck.onShutdownForce.bind(stuck);
    Object.defineProperty(stuck, 'onShutdownForce', {
      get: () => {
        reads++;
        return onShutdownForce;
      },
      configurable: true,
    });
    await manager.registerComponent(stuck);
    await manager.startComponent(name);
    await manager.stopComponent(name);
  }
  expect(manager.getStalledComponents()).toHaveLength(names.length);
  manager.once('lifecycle-manager:shutdown-initiated', () => spend(testMS(60)));
  const readsBefore = reads;

  try {
    const result = await manager.stopAllComponents({
      timeoutMS: testMS(20),
      retryStalled: true,
      keepStuckDependencies: true,
    });
    expect(result.code).toBe('shutdown_timeout');
    expect(reads).toBe(readsBefore);
  } finally {
    await logger.close();
  }
});
