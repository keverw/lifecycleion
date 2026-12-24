// Edge cases of sendMessageToComponent(), broadcastMessage(), getValue() and health checks: handler reads, results and events.
import { describe, test, expect } from 'bun:test';
import { sleep } from '../sleep';
import { Logger } from '../logger';
import { LifecycleManager } from './lifecycle-manager';
import {
  claimReports,
  coreOf,
  deferred,
  hasReport,
  Plain,
  setup,
} from './test-helpers';
import type {
  BroadcastResult,
  ComponentStatus,
  HealthCheckResult,
} from './types';

class Receiver extends Plain {
  public messages = 0;
  public onMessage<TData>(): TData {
    this.messages++;
    return 'reply' as TData;
  }
}

test('options read up front: a throwing getter announces nothing', async () => {
  const { logger, manager } = setup();
  const a = new Plain(logger, 'a');
  (a as unknown as { onMessage: () => string }).onMessage = (): string => 'ok';
  (a as unknown as { getValue: () => string }).getValue = (): string => 'v';
  await manager.registerComponent(a);
  await manager.startComponent('a');

  const events: string[] = [];
  manager.on('component:message-sent', () => {
    events.push('message-sent');
  });
  manager.on('component:value-requested', () => {
    events.push('value-requested');
  });
  const hostileOptions = {
    get timeout(): number {
      throw new Error('options exploded');
    },
    get includeStopped(): boolean {
      throw new Error('options exploded');
    },
  };

  const { release } = claimReports();

  try {
    const message = await manager.sendMessageToComponent(
      'a',
      'hi',
      hostileOptions,
    );
    const value = manager.getValue('a', 'k', hostileOptions);
    expect(message.sent).toBe(false);
    expect(value.found).toBe(false);
  } finally {
    release();
  }

  expect(events).toEqual([]);
});

test('broadcastMessage reads componentNames once', async () => {
  const { logger, manager } = setup();
  await manager.registerComponent(new Plain(logger, 'a'));
  await manager.startAllComponents();

  let reads = 0;
  const options = {
    get componentNames(): string[] {
      reads++;
      return ['a'];
    },
  };

  await manager.broadcastMessage('hi', options);
  expect(reads).toBe(1);
});

test('a broadcast that crashes partway keeps the answers already collected', async () => {
  const { logger, manager } = setup();
  for (const name of ['a', 'b']) {
    const component = new Plain(logger, name);
    (component as unknown as { onMessage: () => string }).onMessage =
      (): string => `from ${name}`;
    await manager.registerComponent(component);
  }
  await manager.startAllComponents();

  const internals = coreOf(manager).messaging as unknown as {
    sendMessageSettled: (...args: unknown[]) => Promise<unknown>;
  };
  const original = internals.sendMessageSettled.bind(internals);
  let calls = 0;
  internals.sendMessageSettled = (...args: unknown[]): Promise<unknown> => {
    calls++;
    if (calls === 2) {
      throw new Error('crash mid-broadcast');
    }
    return original(...args);
  };

  const { release } = claimReports();
  let results;

  try {
    results = await manager.broadcastMessage('hi');
  } finally {
    release();
  }

  expect(results.map((result) => result.name)).toEqual(['a']);
  expect(results[0]?.data).toBe('from a');
});

test('a broadcast target unregistered mid-broadcast answers stopped, not error', async () => {
  const { logger, manager } = setup();
  const a = new Plain(logger, 'a');
  (a as unknown as { onMessage: () => Promise<void> }).onMessage =
    async (): Promise<void> => {
      await manager.unregisterComponent('b');
    };
  const b = new Plain(logger, 'b');
  (b as unknown as { onMessage: () => string }).onMessage = (): string =>
    'from b';
  await manager.registerComponent(a);
  await manager.registerComponent(b);
  await manager.startAllComponents();

  // Included even once stopped, so the send itself finds no component.
  const results = await manager.broadcastMessage('hi', {
    includeStopped: true,
  });

  expect(results[1]).toMatchObject({
    name: 'b',
    sent: false,
    running: false,
    error: null,
    code: 'stopped',
  });
});

test('a throwing getValue getter still pairs value-requested with value-returned', async () => {
  const { logger, manager } = setup();
  const a = new Plain(logger, 'a');
  await manager.registerComponent(a);
  await manager.startComponent('a');
  Object.defineProperty(a, 'getValue', {
    get: (): never => {
      throw new Error('getter exploded');
    },
  });

  const events: string[] = [];
  manager.on('component:value-requested', () => {
    events.push('requested');
  });
  manager.on('component:value-returned', () => {
    events.push('returned');
  });

  const { release } = claimReports();

  try {
    expect(manager.getValue('a', 'k').code).toBe('operation_crashed');
  } finally {
    release();
  }

  expect(events).toEqual(['requested', 'returned']);
});

test('an async getValue handler answers error and its rejection is handled', async () => {
  const { logger, manager } = setup();
  const a = new Plain(logger, 'a');
  (a as unknown as { getValue: () => Promise<never> }).getValue =
    (): Promise<never> => Promise.reject(new Error('x'));
  await manager.registerComponent(a);
  await manager.startComponent('a');

  const rejections: unknown[] = [];
  const onUnhandled = (reason: unknown): void => {
    rejections.push(reason);
  };
  process.on('unhandledRejection', onUnhandled);

  let result;

  try {
    result = manager.getValue('a', 'k');
    await sleep(10);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }

  expect(result.code).toBe('error');
  expect(rejections).toEqual([]);
});

test('onMessage is read once and called as read', async () => {
  const { logger, manager } = setup();
  const a = new Plain(logger, 'a');
  let reads = 0;
  Object.defineProperty(a, 'onMessage', {
    get: (): (() => string) | undefined => {
      reads++;
      return reads === 1 ? (): string => 'pong' : undefined;
    },
  });
  await manager.registerComponent(a);
  await manager.startComponent('a');

  const result = await manager.sendMessageToComponent('a', 'ping');

  expect(result.code).toBe('sent');
  expect(result.data).toBe('pong');
});

test('healthCheck is read once and called as read', async () => {
  const { logger, manager } = setup();
  const a = new Plain(logger, 'a');
  let reads = 0;
  Object.defineProperty(a, 'healthCheck', {
    get: (): (() => boolean) | undefined => {
      reads++;
      return reads === 1 ? (): boolean => true : undefined;
    },
  });
  await manager.registerComponent(a);
  await manager.startComponent('a');

  const report = await manager.checkComponentHealth('a');

  expect(report.healthy).toBe(true);
  expect(report.code).not.toBe('error');
});

test('a throwing healthCheck or onMessage getter still emits the failed event', async () => {
  const { logger, manager } = setup();
  const a = new Plain(logger, 'a');
  await manager.registerComponent(a);
  await manager.startComponent('a');
  for (const hook of ['healthCheck', 'onMessage']) {
    Object.defineProperty(a, hook, {
      get: (): never => {
        throw new Error(`${hook} getter exploded`);
      },
    });
  }

  const failed: string[] = [];
  manager.on('component:health-check-started', () => {
    failed.push('health-started');
  });
  manager.on('component:health-check-failed', () => {
    failed.push('health');
  });
  manager.on('component:message-sent', () => {
    failed.push('message-sent');
  });
  manager.on('component:message-failed', () => {
    failed.push('message');
  });

  const { release } = claimReports();

  try {
    expect((await manager.checkComponentHealth('a')).code).toBe(
      'operation_crashed',
    );
    expect((await manager.sendMessageToComponent('a', 'hi')).code).toBe(
      'operation_crashed',
    );
  } finally {
    release();
  }

  // The health check is paired with its opening event. The message never went out,
  // so it has no `message-sent` - matching its `sent: false` result.
  expect(failed).toEqual(['health-started', 'health', 'message']);
});

test('a message handler that times out emits message-failed', async () => {
  const { logger, manager } = setup({ messageTimeoutMS: 20 });
  const c = new Plain(logger, 'c');
  (c as unknown as { onMessage: () => Promise<void> }).onMessage = () =>
    new Promise<void>(() => {});
  await manager.registerComponent(c);
  await manager.startComponent('c');
  const failures: unknown[] = [];
  manager.on('component:message-failed', (event: unknown) => {
    failures.push(event);
  });

  const result = await manager.sendMessageToComponent('c', 'ping');

  expect(result.code).toBe('timeout');
  expect(failures).toHaveLength(1);
  expect(failures[0]).toMatchObject({ timedOut: true, code: 'timeout' });
});

for (const [label, malformed] of [
  ['undefined', undefined],
  ['null', null],
  ['number', 1],
  ['string', 'healthy'],
  ['symbol', Symbol('healthy')],
  ['function', () => {}],
] as const) {
  test(`health checks distinguish an async ${label} return from a thrown failure`, async () => {
    const { logger, manager } = setup();
    const component = new Plain(logger, 'malformed-health');
    Object.defineProperty(component, 'healthCheck', {
      // An async hook can complete normally but forget to return its health result.
      // eslint-disable-next-line @typescript-eslint/require-await
      value: async () => malformed,
    });
    await manager.registerComponent(component);
    await manager.startComponent('malformed-health');
    const events: string[] = [];
    const failures: Error[] = [];
    manager.on('component:health-check-started', () => {
      events.push('started');
    });
    manager.on('component:health-check-completed', () => {
      events.push('completed');
    });
    manager.on<{ error: Error }>(
      'component:health-check-failed',
      ({ error }) => {
        events.push('failed');
        failures.push(error);
      },
    );
    try {
      const result = await manager.checkComponentHealth('malformed-health');
      const message =
        'healthCheck() did not return a boolean or ComponentHealthResult';
      expect(result.code).toBe('error');
      expect(result.healthy).toBe(false);
      expect(result.timedOut).toBe(false);
      expect(result.message).toBe(message);
      expect(result.error).toBeInstanceOf(TypeError);
      expect(result.error?.message).toBe(message);
      expect(events).toEqual(['started', 'failed']);
      expect(failures).toHaveLength(1);
      expect(result.error).toBe(failures[0]);
    } finally {
      await manager.stopAllComponents();
      await logger.close();
    }
  });
}

for (const malformed of [{}, [], { healthy: 'false' }, { status: 'down' }]) {
  test(`health report rejects a malformed object ${JSON.stringify(malformed)}`, async () => {
    const { logger, manager } = setup();
    const component = new Plain(logger, 'malformed-object');
    Object.defineProperty(component, 'healthCheck', { value: () => malformed });
    await manager.registerComponent(component);
    await manager.startComponent('malformed-object');
    const events: string[] = [];
    manager.on('component:health-check-completed', () => {
      events.push('completed');
    });
    manager.on('component:health-check-failed', () => {
      events.push('failed');
    });
    try {
      const report = await manager.checkAllHealth();
      expect(report.healthy).toBe(false);
      expect(report.code).toBe('error');
      expect(events).toEqual(['failed']);
    } finally {
      await manager.stopAllComponents();
      await logger.close();
    }
  });
}

for (const field of ['healthy', 'message', 'details'] as const) {
  test(`health completion snapshots ${field} before notifying listeners`, async () => {
    const { logger, manager } = setup();
    const component = new Plain(logger, 'health-snapshot');
    const expected = {
      healthy: true,
      message: 'ready',
      details: { ready: true },
    };
    let reads = 0;
    const returned = { ...expected };
    Object.defineProperty(returned, field, {
      get() {
        if (++reads > 1) {
          throw new Error('health field read twice');
        }
        return expected[field];
      },
    });
    Object.defineProperty(component, 'healthCheck', { value: () => returned });
    await manager.registerComponent(component);
    await manager.startComponent('health-snapshot');
    const events: string[] = [];
    let completed: typeof expected | undefined;
    manager.on<typeof expected>('component:health-check-completed', (event) => {
      events.push('completed');
      completed = event;
      // Re-entry can mutate the original bag after publication. The returned result
      // must retain the same fields that were just announced to this listener.
      if (field !== 'message') {
        returned.message = 'changed by listener';
      }
    });
    manager.on('component:health-check-failed', () => {
      events.push('failed');
    });
    try {
      const result = await manager.checkComponentHealth('health-snapshot');
      expect(result.code).toBe('ok');
      expect(result.healthy).toBe(expected.healthy);
      expect(result.message).toBe(expected.message);
      expect(result.details).toBe(expected.details);
      expect(completed).toMatchObject(expected);
      expect(events).toEqual(['completed']);
      expect(reads).toBe(1);
    } finally {
      await manager.stopAllComponents();
      await logger.close();
    }
  });
}

for (const field of ['healthy', 'message', 'details'] as const) {
  test(`an unreadable health ${field} is a return-contract failure`, async () => {
    const { logger, manager } = setup();
    const component = new Plain(logger, 'unreadable-health');
    const cause = new Error(`unreadable ${field}`);
    const returned = { healthy: true };
    Object.defineProperty(returned, field, {
      get() {
        throw cause;
      },
    });
    Object.defineProperty(component, 'healthCheck', { value: () => returned });
    await manager.registerComponent(component);
    await manager.startComponent('unreadable-health');
    const events: string[] = [];
    const failures: Error[] = [];
    const messages: string[] = [];
    manager.on('component:health-check-completed', () => {
      events.push('completed');
    });
    manager.on<{ error: Error }>(
      'component:health-check-failed',
      ({ error }) => {
        events.push('failed');
        failures.push(error);
      },
    );
    logger.on<{ eventType: string; message?: string }>('logger', (event) => {
      if (event.eventType === 'log' && event.message !== undefined) {
        messages.push(event.message);
      }
    });
    try {
      const result = await manager.checkComponentHealth('unreadable-health');
      expect(result.code).toBe('error');
      expect(result.healthy).toBe(false);
      expect(result.timedOut).toBe(false);
      expect(result.message).toBe(
        'healthCheck() returned a ComponentHealthResult whose fields could not be read',
      );
      expect(result.error).toBeInstanceOf(TypeError);
      expect(result.error?.cause).toBe(cause);
      expect(events).toEqual(['failed']);
      expect(failures).toHaveLength(1);
      expect(result.error).toBe(failures[0]);
      expect(
        messages.some((message) =>
          message.startsWith('Health check returned an invalid result:'),
        ),
      ).toBe(true);
      expect(
        messages.some((message) => message.startsWith('Health check failed:')),
      ).toBe(false);
    } finally {
      await manager.stopAllComponents();
      await logger.close();
    }
  });
}

test('a callable health result with boolean healthy is accepted without invocation', async () => {
  const { logger, manager } = setup();
  const component = new Plain(logger, 'callable-health');
  let calls = 0;
  const resultObject = Object.assign(
    () => {
      calls++;
    },
    { healthy: true, message: 'ready' },
  );
  Object.defineProperty(component, 'healthCheck', {
    value: () => resultObject,
  });
  await manager.registerComponent(component);
  await manager.startComponent('callable-health');
  const completed: boolean[] = [];
  manager.on<{ healthy: boolean }>(
    'component:health-check-completed',
    ({ healthy: isHealthy }) => {
      completed.push(isHealthy);
    },
  );
  try {
    const result = await manager.checkComponentHealth('callable-health');
    expect(result.code).toBe('ok');
    expect(result.healthy).toBe(true);
    expect(result.message).toBe('ready');
    expect(completed).toEqual([true]);
    expect(calls).toBe(0);
  } finally {
    await manager.stopAllComponents();
    await logger.close();
  }
});

for (const [field, invalid] of [
  ['message', 42],
  [
    'message',
    {
      toString() {
        throw new Error('must not render invalid metadata');
      },
    },
  ],
  ['details', 'metrics'],
  ['details', []],
  ['details', () => 1],
] as const) {
  test(`health metadata validates ${field}: ${typeof invalid}`, async () => {
    const { logger, manager } = setup();
    const component = new Plain(logger, 'invalid-health-metadata');
    Object.defineProperty(component, 'healthCheck', {
      value: () => ({ healthy: true, [field]: invalid }),
    });
    await manager.registerComponent(component);
    await manager.startComponent('invalid-health-metadata');
    const events: string[] = [];
    manager.on('component:health-check-completed', () => {
      events.push('completed');
    });
    manager.on('component:health-check-failed', () => {
      events.push('failed');
    });
    try {
      const result = await manager.checkComponentHealth(
        'invalid-health-metadata',
      );
      expect(result.code).toBe('error');
      expect(result.healthy).toBe(false);
      expect(result.error).toBeInstanceOf(TypeError);
      expect(result.message).toContain(field);
      expect(events).toEqual(['failed']);
    } finally {
      await manager.stopAllComponents();
      await logger.close();
    }
  });
}

for (const fields of [
  { message: null },
  { details: null },
  { message: null, details: null },
]) {
  test(`null health metadata is absent: ${Object.keys(fields).join(', ')}`, async () => {
    const { logger, manager } = setup();
    const component = new Plain(logger, 'null-health-metadata');
    Object.defineProperty(component, 'healthCheck', {
      value: () => ({ healthy: true, ...fields }),
    });
    await manager.registerComponent(component);
    await manager.startComponent('null-health-metadata');
    const events: unknown[] = [];
    manager.on('component:health-check-completed', (event) => {
      events.push(event);
    });
    try {
      const result = await manager.checkComponentHealth('null-health-metadata');
      expect(result.code).toBe('ok');
      expect(result.healthy).toBe(true);
      expect(result.message).toBeUndefined();
      expect(result.details).toBeUndefined();
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        healthy: true,
        message: undefined,
        details: undefined,
      });
    } finally {
      await manager.stopAllComponents();
      await logger.close();
    }
  });
}

test('health timeout getter failure is a configuration failure before invocation', async () => {
  const { logger, manager } = setup();
  const component = new Plain(logger, 'unreadable-health-timeout');
  const cause = new Error('timeout getter failed');
  let calls = 0;
  Object.defineProperty(component, 'healthCheck', {
    value: () => {
      calls++;
      return true;
    },
  });
  Object.defineProperty(component, 'healthCheckTimeoutMS', {
    get() {
      throw cause;
    },
  });
  await manager.registerComponent(component);
  await manager.startComponent('unreadable-health-timeout');
  const events: string[] = [];
  manager.on('component:health-check-started', () => {
    events.push('started');
  });
  manager.on('component:health-check-failed', () => {
    events.push('failed');
  });
  try {
    const result = await manager.checkComponentHealth(
      'unreadable-health-timeout',
    );
    expect(result.code).toBe('operation_crashed');
    expect(result.message).toBe('Health check timeout could not be read');
    expect(result.error).toBe(cause);
    expect(result.timedOut).toBe(false);
    expect(calls).toBe(0);
    expect(events).toEqual(['started', 'failed']);
  } finally {
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a refusal error handed back in a result and rethrown by caller code is a crash, not a refusal', async () => {
  const { logger, manager } = setup();
  const a = new Plain(logger, 'a');
  Object.assign(a, { onMessage: () => 'ok', healthCheck: () => true });
  await manager.registerComponent(a);
  await manager.startComponent('a');

  const refused = await manager.sendMessageToComponent('a', 'ping', {
    timeout: Number.NaN,
  });
  expect(refused.code).toBe('invalid_options');
  expect(refused.error).toBeInstanceOf(Error);

  // The caller's own getter now throws that error: its failure, not the manager's
  // option refusal, so it is reported and answered as a crash.
  const refusal = refused.error as Error;
  Object.defineProperty(a, 'healthCheckTimeoutMS', {
    get: () => {
      throw refusal;
    },
  });
  const { reports, release } = claimReports();
  try {
    const health = await manager.checkComponentHealth('a');
    expect(health.code).toBe('operation_crashed');
    expect(reports.length).toBe(1);
  } finally {
    release();
  }
  await manager.stopAllComponents();
  await logger.close();
});

test('a broadcast selects its targets after its option getters run', async () => {
  const { logger, manager } = setup();
  const kept = new Receiver(logger, 'kept');
  const removed = new Receiver(logger, 'removed');
  const added = new Receiver(logger, 'added');
  await manager.registerComponent(kept);
  await manager.registerComponent(removed);
  await manager.startComponent('kept');

  try {
    const results = await manager.broadcastMessage('payload', {
      includeStopped: true,
      get timeout() {
        void manager.unregisterComponent('removed');
        void manager.registerComponent(added);
        return 100;
      },
    });

    // No row for the component the getter removed, and the one it added is sent to.
    expect(results.map(({ name, code }) => [name, code])).toEqual([
      ['kept', 'sent'],
      ['added', 'sent'],
    ]);
    expect(removed.messages).toBe(0);
    expect(added.messages).toBe(1);
  } finally {
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a componentNames filter Array.isArray cannot classify is refused, not reported', async () => {
  const warnings: string[] = [];
  const logger = new Logger({
    callProcessExit: false,
    sinks: [
      {
        write(entry) {
          if (entry.type === 'warn') {
            warnings.push(entry.message);
          }
        },
      },
    ],
  });
  const manager = new LifecycleManager({
    logger,
    shutdownWarningTimeoutMS: -1,
  });
  const component = new Receiver(logger, 'target');
  await manager.registerComponent(component);
  await manager.startComponent('target');
  const { proxy, revoke } = Proxy.revocable<string[]>([], {});
  revoke();
  const { reports, release } = claimReports();

  try {
    expect(
      await manager.broadcastMessage('payload', { componentNames: proxy }),
    ).toEqual([]);
    expect(reports).toEqual([]);
    expect(warnings).toEqual([
      'Broadcast refused: broadcastMessage componentNames must be an array',
    ]);
    expect(component.messages).toBe(0);
  } finally {
    release();
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a value read that crashes after value-requested still emits value-returned', async () => {
  const { logger, manager } = setup();
  await manager.registerComponent(new Receiver(logger, 'target'));
  await manager.startComponent('target');
  const events: Array<[string, unknown]> = [];
  manager.on('component:value-requested', () => {
    events.push(['requested', undefined]);
  });
  manager.on('component:value-returned', (data) => {
    events.push(['returned', (data as { code: string }).code]);
  });
  // A seam the availability read forwards to, failing only after the requested event.
  const internals = manager as unknown as {
    isComponentRunning: (name: string) => boolean;
  };
  const original = internals.isComponentRunning;
  internals.isComponentRunning = (): never => {
    throw new Error('availability exploded');
  };
  const { reports, release } = claimReports();

  try {
    const result = manager.getValue('target', 'key');

    expect(result.code).toBe('operation_crashed');
    expect(result.componentFound).toBe(true);
    expect(result.error?.message).toBe('availability exploded');
    expect(events).toEqual([
      ['requested', undefined],
      ['returned', 'operation_crashed'],
    ]);
    // Reported once, as the safety net would have.
    expect(reports).toHaveLength(1);
    expect(hasReport(reports, 'lifecycle-manager getValue')).toBe(true);
    expect((reports[0] as Error).cause).toBe(result.error);
  } finally {
    internals.isComponentRunning = original;
    release();
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a timeout refusal a health-check-failed listener rethrows from another getter is a crash', async () => {
  const { logger, manager } = setup();
  const invalid = new Receiver(logger, 'invalid');
  const rethrows = new Receiver(logger, 'rethrows');
  const healthy = (): boolean => true;
  Object.assign(invalid, { healthCheck: healthy });
  Object.assign(rethrows, { healthCheck: healthy });
  Object.defineProperty(invalid, 'healthCheckTimeoutMS', { value: -1 });
  let captured: unknown;
  Object.defineProperty(rethrows, 'healthCheckTimeoutMS', {
    get(): never {
      throw captured;
    },
  });
  await manager.registerComponent(invalid);
  await manager.registerComponent(rethrows);
  await manager.startAllComponents();
  manager.on('component:health-check-failed', (data) => {
    const { name, error } = data as { name: string; error: Error };
    if (name === 'invalid') {
      captured = error;
    }
  });
  const { reports, release } = claimReports();

  try {
    const report = await manager.checkAllHealth();
    const codes = report.components.map(({ name, code }) => [name, code]);

    // The refusal is still the invalid component's own; rethrown by another
    // component's getter, it is that getter's failure.
    expect(codes).toEqual([
      ['invalid', 'invalid_options'],
      ['rethrows', 'operation_crashed'],
    ]);
    expect(reports).toHaveLength(1);
    expect((reports[0] as Error).cause).toBe(captured);
  } finally {
    release();
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a timeout refusal a reload-failed listener rethrows from another getter is a crash', async () => {
  const { logger, manager } = setup();
  const invalid = new Receiver(logger, 'invalid');
  const rethrows = new Receiver(logger, 'rethrows');
  const onReload = (): void => {};
  Object.assign(invalid, { onReload });
  Object.assign(rethrows, { onReload });
  Object.defineProperty(invalid, 'signalTimeoutMS', { value: -1 });
  let captured: unknown;
  Object.defineProperty(rethrows, 'signalTimeoutMS', {
    get(): never {
      throw captured;
    },
  });
  await manager.registerComponent(invalid);
  await manager.registerComponent(rethrows);
  await manager.startAllComponents();
  manager.on('component:reload-failed', (data) => {
    const { name, error } = data as { name: string; error: Error };
    if (name === 'invalid') {
      captured = error;
    }
  });
  const { reports, release } = claimReports();

  try {
    const result = await manager.triggerReload();
    const codes = result.results.map(({ name, code }) => [name, code]);

    expect(codes).toEqual([
      ['invalid', 'invalid_options'],
      ['rethrows', 'operation_crashed'],
    ]);
    expect(reports).toHaveLength(1);
    expect((reports[0] as Error).cause).toBe(captured);
  } finally {
    release();
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a broadcast-completed listener cannot change the results the broadcast returns', async () => {
  const { logger, manager } = setup();
  await manager.registerComponent(new Receiver(logger, 'first'));
  await manager.registerComponent(new Receiver(logger, 'second'));
  await manager.startAllComponents();

  manager.on('component:broadcast-completed', (data) => {
    const { results } = data as { results: BroadcastResult[] };
    results[0].code = 'error';
    results.length = 0;
  });

  try {
    const results = await manager.broadcastMessage('payload');

    expect(results.map(({ name, code }) => [name, code])).toEqual([
      ['first', 'sent'],
      ['second', 'sent'],
    ]);
  } finally {
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('getAllComponentStatuses() reads each entry through getComponentStatus()', async () => {
  const { logger, manager } = setup();
  await manager.registerComponent(new Plain(logger, 'api'));
  await manager.registerComponent(new Plain(logger, 'hidden'));
  await manager.registerComponent(new Plain(logger, 'broken'));
  const status = manager.getComponentStatus.bind(manager);
  const failure = new Error('status override failed');
  manager.getComponentStatus = (name): ComponentStatus | undefined => {
    if (name === 'hidden') {
      return undefined;
    }
    if (name === 'broken') {
      throw failure;
    }
    const current = status(name);
    return current && { ...current, lastError: new Error('decorated') };
  };
  const { reports, release } = claimReports();
  try {
    const statuses = manager.getAllComponentStatuses();
    expect(statuses.map((entry) => entry.name)).toEqual(['api']);
    expect(statuses[0]?.lastError?.message).toBe('decorated');
    expect(reports).toHaveLength(1);
    expect((reports[0] as Error).cause).toBe(failure);
  } finally {
    manager.getComponentStatus = status;
    release();
    await logger.close();
  }
});

describe('availability rechecks follow the isComponentRunning() override', () => {
  for (const stopOnCall of [1, 2, 3, 4]) {
    test(`a message never enters a component the override stopped (call ${stopOnCall})`, async () => {
      const logger = new Logger({ sinks: [], callProcessExit: false });
      let calls = 0;
      let isArmed = false;
      class Manager extends LifecycleManager {
        public override isComponentRunning(name: string): boolean {
          if (isArmed && ++calls === stopOnCall) {
            void this.stopComponent(name);
          }
          return super.isComponentRunning(name);
        }
      }
      const manager = new Manager({ logger, shutdownWarningTimeoutMS: -1 });
      const gate = deferred();
      const component = new Plain(logger, 'a');
      component.stop = (): Promise<void> => gate.promise;
      const seen: Array<string | undefined> = [];
      (component as unknown as { onMessage: () => number }).onMessage = () => {
        seen.push(manager.getComponentStatus('a')?.state);
        return 1;
      };
      await manager.registerComponent(component);
      await manager.startComponent('a');

      isArmed = true;
      const result = await manager.sendMessageToComponent('a', 'hi');
      isArmed = false;

      for (const state of seen) {
        expect(state).toBe('running');
      }
      if (calls >= stopOnCall) {
        expect(result.sent).toBe(false);
        expect(seen).toEqual([]);
      }
      gate.resolve();
      await sleep(0);
    });

    test(`a health check never enters a component the override stopped (call ${stopOnCall})`, async () => {
      const logger = new Logger({ sinks: [], callProcessExit: false });
      let calls = 0;
      let isArmed = false;
      class Manager extends LifecycleManager {
        public override isComponentRunning(name: string): boolean {
          if (isArmed && ++calls === stopOnCall) {
            void this.stopComponent(name);
          }
          return super.isComponentRunning(name);
        }
      }
      const manager = new Manager({ logger, shutdownWarningTimeoutMS: -1 });
      const gate = deferred();
      const component = new Plain(logger, 'a');
      component.stop = (): Promise<void> => gate.promise;
      const seen: Array<string | undefined> = [];
      (component as unknown as { healthCheck: () => boolean }).healthCheck =
        () => {
          seen.push(manager.getComponentStatus('a')?.state);
          return true;
        };
      await manager.registerComponent(component);
      await manager.startComponent('a');

      isArmed = true;
      const result = await manager.checkComponentHealth('a');
      isArmed = false;

      for (const state of seen) {
        expect(state).toBe('running');
      }
      if (calls >= stopOnCall) {
        expect(result.code).toBe('stopped');
        expect(seen).toEqual([]);
      }
      gate.resolve();
      await sleep(0);
    });
  }
});

test('checkAllHealth() contains a malformed checkComponentHealth() answer to its own entry', async () => {
  const logger = new Logger({ sinks: [], callProcessExit: false });
  const healthyReads = { count: 0 };
  class Manager extends LifecycleManager {
    public override checkComponentHealth(
      name: string,
    ): Promise<HealthCheckResult> {
      if (name === 'missing') {
        return Promise.resolve(undefined as unknown as HealthCheckResult);
      }
      if (name === 'throwing') {
        return Promise.resolve(
          Object.defineProperty({}, 'healthy', {
            get: () => {
              throw new Error('healthy getter');
            },
          }) as HealthCheckResult,
        );
      }
      return super.checkComponentHealth(name).then((result) =>
        Object.defineProperty({ ...result }, 'healthy', {
          get: () => {
            healthyReads.count++;
            return true;
          },
          enumerable: true,
        }),
      );
    }
  }
  const manager = new Manager({ logger, shutdownWarningTimeoutMS: -1 });
  for (const name of ['missing', 'throwing', 'fine']) {
    await manager.registerComponent(new Plain(logger, name));
  }
  await manager.startAllComponents();
  const { reports, release } = claimReports();

  try {
    const report = await manager.checkAllHealth();

    expect(report.code).toBe('error');
    expect(report.components.map((entry) => [entry.name, entry.code])).toEqual([
      ['missing', 'operation_crashed'],
      ['throwing', 'operation_crashed'],
      ['fine', 'no_handler'],
    ]);
    expect(report.components[2]?.healthy).toBe(true);
    expect(healthyReads.count).toBe(1);
    expect(reports).toHaveLength(2);
  } finally {
    release();
    await manager.stopAllComponents();
  }
});

test.each([
  { value: true, code: 'operation_crashed' },
  { value: { healthy: true }, code: 'operation_crashed' },
  { value: null, code: 'no_handler' },
  { value: false, code: 'no_handler' },
])(
  'a healthCheck set to $value instead of a function answers $code',
  async ({ value, code }) => {
    const { logger, manager } = setup();
    const component = new Plain(logger, 'a');
    Object.assign(component, { healthCheck: value });
    await manager.registerComponent(component);
    await manager.startComponent('a');
    const { release } = claimReports();

    try {
      const isHealthy = code === 'no_handler';
      const result = await manager.checkComponentHealth('a');

      expect(result.code as string).toBe(code);
      expect(result.healthy).toBe(isHealthy);
      expect((await manager.checkAllHealth()).healthy).toBe(isHealthy);
    } finally {
      release();
      await manager.stopAllComponents();
    }
  },
);

for (const unset of [0, '', false, null]) {
  test(`a component whose healthCheck is ${JSON.stringify(unset)} has no health check`, async () => {
    const { logger, manager } = setup();
    const component = new Plain(logger, 'worker');
    Object.defineProperty(component, 'healthCheck', { value: unset });
    await manager.registerComponent(component);
    await manager.startComponent('worker');
    try {
      const result = await manager.checkComponentHealth('worker');
      expect(result.code).toBe('no_handler');
      expect(result.healthy).toBe(true);
    } finally {
      await manager.stopAllComponents();
      await logger.close();
    }
  });
}
