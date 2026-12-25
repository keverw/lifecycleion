import { expect, test } from 'bun:test';
import { Logger } from '../logger';
import { ArraySink } from '../logger/sinks/array';
import { LifecycleManager } from './lifecycle-manager';
import { deferred, Plain, setup } from './test-helpers';

// A dispatch is bound to the registration it selected: the same instance registered
// again is a new registration, and a failing check for one recipient fails that
// recipient alone.

class Recipient extends Plain {
  public received = 0;
  public reply: () => Promise<string> | string;

  constructor(logger: Logger, name: string) {
    super(logger, name);
    this.reply = () => {
      this.received++;
      return 'ok';
    };
    Object.assign(this, { onMessage: () => this.reply() });
  }
}

test('a broadcast does not deliver to a recipient registered again mid-broadcast', async () => {
  const { logger, manager } = setup();
  const a = new Recipient(logger, 'a');
  const b = new Recipient(logger, 'b');
  a.reply = async (): Promise<string> => {
    a.received++;
    await manager.unregisterComponent('b');
    await manager.registerComponent(b);
    await manager.startComponent('b');
    return 'ok';
  };
  await manager.registerComponent(a);
  await manager.registerComponent(b);
  await manager.startComponent('a');
  await manager.startComponent('b');
  try {
    const results = await manager.broadcastMessage('hi', {
      componentNames: ['a', 'b'],
    });
    expect(a.received).toBe(1);
    expect(b.received).toBe(0);
    expect(results.find((result) => result.name === 'b')?.sent).toBe(false);
  } finally {
    await manager.stopAllComponents();
    await logger.close();
  }
});

// The sent or requested listener unregisters the target and registers the same
// instance again before the dispatch's final check: the new registration was never
// the one addressed.
function registerAgainOnce(
  manager: LifecycleManager,
  recipient: Recipient,
): () => void {
  let isDone = false;
  return () => {
    if (isDone) {
      return;
    }
    isDone = true;
    void manager.unregisterComponent(recipient.getName());
    void manager.registerComponent(recipient);
  };
}

for (const via of ['broadcastMessage', 'sendMessageToComponent'] as const) {
  test(`${via} does not deliver to a stopped recipient registered again by its sent listener`, async () => {
    const { logger, manager } = setup();
    const b = new Recipient(logger, 'b');
    await manager.registerComponent(b);
    manager.on('component:message-sent', registerAgainOnce(manager, b));
    try {
      const wasSent =
        via === 'broadcastMessage'
          ? (await manager.broadcastMessage('hi', { includeStopped: true }))[0]
              ?.sent
          : (
              await manager.sendMessageToComponent('b', 'hi', {
                includeStopped: true,
              })
            ).sent;
      expect(wasSent).toBe(false);
      expect(b.received).toBe(0);
      expect(manager.getComponentNames()).toEqual(['b']);
    } finally {
      await logger.close();
    }
  });
}

test('getValue does not read from a stopped component registered again by its requested listener', async () => {
  const { logger, manager } = setup();
  const b = new Recipient(logger, 'b');
  let reads = 0;
  Object.assign(b, {
    getValue: () => {
      reads++;
      return { found: true, value: 1 };
    },
  });
  await manager.registerComponent(b);
  manager.on('component:value-requested', registerAgainOnce(manager, b));
  try {
    const result = manager.getValue('b', 'key', { includeStopped: true });
    expect(result.found).toBe(false);
    expect(reads).toBe(0);
  } finally {
    await logger.close();
  }
});

class ThrowsForB extends LifecycleManager {
  public isThrowing = false;

  public override isComponentRunning(name: string): boolean {
    if (this.isThrowing && name === 'b') {
      throw new Error('check failed');
    }
    return super.isComponentRunning(name);
  }
}

test('a broadcast recipient whose eligibility check throws fails alone', async () => {
  const logger = new Logger({
    sinks: [new ArraySink()],
    callProcessExit: false,
  });
  const manager = new ThrowsForB({ logger, shutdownWarningTimeoutMS: -1 });
  const recipients = ['a', 'b', 'c'].map((name) => new Recipient(logger, name));
  for (const recipient of recipients) {
    await manager.registerComponent(recipient);
    await manager.startComponent(recipient.getName());
  }
  const reports: unknown[] = [];
  const onError = (event: Event): void => {
    event.preventDefault();
    reports.push(event);
  };
  globalThis.addEventListener('error', onError);
  manager.isThrowing = true;
  try {
    for (const componentNames of [['a', 'b', 'c'], undefined]) {
      for (const recipient of recipients) {
        recipient.received = 0;
      }
      const results = await manager.broadcastMessage('hi', { componentNames });
      expect(results.map((result) => result.name)).toEqual(['a', 'b', 'c']);
      expect(results.find((result) => result.name === 'b')?.code).toBe(
        'operation_crashed',
      );
      expect(recipients[0].received).toBe(1);
      expect(recipients[2].received).toBe(1);
    }
    expect(reports.length).toBeGreaterThan(0);
  } finally {
    globalThis.removeEventListener('error', onError);
    manager.isThrowing = false;
    await manager.stopAllComponents();
    await logger.close();
  }
});

class ThrowsAfterAnnouncement extends LifecycleManager {
  public isThrowing = false;

  public override isComponentRunning(name: string): boolean {
    if (this.isThrowing) {
      throw new Error('check failed');
    }
    return super.isComponentRunning(name);
  }
}

test('a message whose final availability check throws ends with a failed event', async () => {
  const logger = new Logger({
    sinks: [new ArraySink()],
    callProcessExit: false,
  });
  const manager = new ThrowsAfterAnnouncement({
    logger,
    shutdownWarningTimeoutMS: -1,
  });
  const api = new Recipient(logger, 'api');
  await manager.registerComponent(api);
  await manager.startComponent('api');
  const events: string[] = [];
  manager.on('component:message-sent', () => {
    events.push('sent');
    manager.isThrowing = true;
  });
  manager.on('component:message-failed', () => {
    events.push('failed');
  });
  const onError = (event: Event): void => {
    event.preventDefault();
  };
  globalThis.addEventListener('error', onError);
  try {
    const result = await manager.sendMessageToComponent('api', 'hi');
    expect(result.sent).toBe(false);
    expect(api.received).toBe(0);
    expect(events).toEqual(['sent', 'failed']);
  } finally {
    globalThis.removeEventListener('error', onError);
    manager.isThrowing = false;
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a signal broadcast whose eligibility check throws for one component still reaches the others', async () => {
  const logger = new Logger({
    sinks: [new ArraySink()],
    callProcessExit: false,
  });
  const manager = new ThrowsForB({ logger, shutdownWarningTimeoutMS: -1 });
  const reloaded: string[] = [];
  for (const name of ['a', 'b']) {
    const component = new Plain(logger, name);
    Object.assign(component, {
      onReload: () => {
        reloaded.push(name);
      },
    });
    await manager.registerComponent(component);
    await manager.startComponent(name);
  }
  const onError = (event: Event): void => {
    event.preventDefault();
  };
  globalThis.addEventListener('error', onError);
  manager.isThrowing = true;
  try {
    const result = await manager.triggerReload();
    expect(reloaded).toEqual(['a']);
    expect(result.results.find((entry) => entry.name === 'b')?.code).toBe(
      'operation_crashed',
    );
  } finally {
    globalThis.removeEventListener('error', onError);
    manager.isThrowing = false;
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('checkAllHealth() reports the others when one eligibility check throws', async () => {
  const logger = new Logger({
    sinks: [new ArraySink()],
    callProcessExit: false,
  });
  const manager = new ThrowsForB({ logger, shutdownWarningTimeoutMS: -1 });
  for (const name of ['a', 'b']) {
    await manager.registerComponent(new Plain(logger, name));
    await manager.startComponent(name);
  }
  const onError = (event: Event): void => {
    event.preventDefault();
  };
  globalThis.addEventListener('error', onError);
  manager.isThrowing = true;
  try {
    const report = await manager.checkAllHealth();
    expect(report.components.map((entry) => entry.name).sort()).toEqual([
      'a',
      'b',
    ]);
    expect(report.components.find((entry) => entry.name === 'b')?.code).toBe(
      'operation_crashed',
    );
  } finally {
    globalThis.removeEventListener('error', onError);
    manager.isThrowing = false;
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a health check whose final availability check throws is answered operation_crashed', async () => {
  const logger = new Logger({
    sinks: [new ArraySink()],
    callProcessExit: false,
  });
  const manager = new ThrowsAfterAnnouncement({
    logger,
    shutdownWarningTimeoutMS: -1,
  });
  const api = new Plain(logger, 'api');
  let checks = 0;
  Object.assign(api, {
    healthCheck: () => {
      checks++;
      return true;
    },
  });
  await manager.registerComponent(api);
  await manager.startComponent('api');
  manager.on('component:health-check-started', () => {
    manager.isThrowing = true;
  });
  const onError = (event: Event): void => {
    event.preventDefault();
  };
  globalThis.addEventListener('error', onError);
  try {
    const result = await manager.checkComponentHealth('api');
    expect(checks).toBe(0);
    expect(result.code).toBe('operation_crashed');
  } finally {
    globalThis.removeEventListener('error', onError);
    manager.isThrowing = false;
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a reload broadcast does not dispatch to a target registered again by an earlier handler', async () => {
  const { logger, manager } = setup();
  const a = new Plain(logger, 'a');
  const b = new Plain(logger, 'b');
  let bReloads = 0;
  Object.assign(a, {
    onReload: async (): Promise<void> => {
      await manager.unregisterComponent('b');
      await manager.registerComponent(b);
      await manager.startComponent('b');
    },
  });
  Object.assign(b, {
    onReload: (): void => {
      bReloads++;
    },
  });
  await manager.registerComponent(a);
  await manager.registerComponent(b);
  await manager.startComponent('a');
  await manager.startComponent('b');
  try {
    const result = await manager.triggerReload();
    expect(bReloads).toBe(0);
    expect(
      result.results.find((entry) => entry.name === 'b')?.called ?? false,
    ).toBe(false);
  } finally {
    await manager.stopAllComponents();
    await logger.close();
  }
});

// Checking a later candidate's eligibility unregisters an earlier, already eligible
// candidate and registers the same instance again.
class ReRegistersAOnCheckingB extends LifecycleManager {
  public recipient: Recipient | undefined;

  public override isComponentRunning(name: string): boolean {
    const recipient = this.recipient;
    if (name === 'b' && recipient !== undefined) {
      this.recipient = undefined;
      void this.unregisterComponent('a');
      void this.registerComponent(recipient);
    }
    return super.isComponentRunning(name);
  }
}

test('an implicit broadcast delivers once to a candidate a later eligibility check registers again', async () => {
  const logger = new Logger({
    sinks: [new ArraySink()],
    callProcessExit: false,
  });
  const manager = new ReRegistersAOnCheckingB({
    logger,
    shutdownWarningTimeoutMS: -1,
  });
  const a = new Recipient(logger, 'a');
  const b = new Recipient(logger, 'b');
  await manager.registerComponent(a);
  await manager.registerComponent(b);
  manager.recipient = a;
  try {
    // Recipients are selected from the manager's own state, so the override first runs
    // at `a`'s own recheck - delivered as registered then - and `b`'s re-registers `a`
    // only after that delivery.
    await manager.broadcastMessage('hi', { includeStopped: true });
    expect(a.received).toBe(1);
    expect(b.received).toBe(1);
  } finally {
    await logger.close();
  }
});

test('a start whose option getter replaces the component is refused as component_not_found', async () => {
  const { logger, manager } = setup();
  const original = new Plain(logger, 'a');
  const replacement = new Plain(logger, 'a');
  let starts = 0;
  replacement.start = (): Promise<void> => {
    starts++;
    return Promise.resolve();
  };
  await manager.registerComponent(original);

  let replaced: Promise<unknown> | undefined;
  const result = await manager.startComponent('a', {
    get forceStalled(): boolean {
      // Both take effect before they first await, so the start reads on after the swap.
      replaced ??= Promise.all([
        manager.unregisterComponent('a'),
        manager.registerComponent(replacement),
      ]);
      return false;
    },
  });
  await replaced;
  expect(manager.getComponentInstance('a')).toBe(replacement);

  expect(result.success).toBe(false);
  expect(result.code).toBe('component_not_found');
  expect(starts).toBe(0);
});

test("a start whose logger's isFinishingExit getter replaces the component is refused as component_not_found", async () => {
  let onRead: (() => void) | undefined;
  class ReplacingLogger extends Logger {
    public override get isFinishingExit(): boolean {
      const run = onRead;
      onRead = undefined;
      run?.();
      return false;
    }
  }

  const logger = new ReplacingLogger({
    sinks: [new ArraySink()],
    callProcessExit: false,
  });
  const manager = new LifecycleManager({
    logger,
    shutdownWarningTimeoutMS: -1,
  });
  const original = new Plain(logger, 'a');
  const replacement = new Plain(logger, 'a');
  let starts = 0;
  replacement.start = (): Promise<void> => {
    starts++;
    return Promise.resolve();
  };
  await manager.registerComponent(original);

  let replaced: Promise<unknown> | undefined;
  onRead = (): void => {
    replaced = Promise.all([
      manager.unregisterComponent('a'),
      manager.registerComponent(replacement),
    ]);
  };
  const result = await manager.startComponent('a');
  await replaced;

  expect(replaced).toBeDefined();
  expect(result.success).toBe(false);
  expect(result.code).toBe('component_not_found');
  expect(starts).toBe(0);
  expect(manager.getComponentInstance('a')).toBe(replacement);
});

test("a start whose option getter replaces the component is refused before the replacement's settings are read", async () => {
  const { logger, manager } = setup();
  const original = new Plain(logger, 'a');
  // Read before the refusal, this missing dependency would answer missing_dependency.
  const replacement = new Plain(logger, 'a', ['missing']);
  await manager.registerComponent(original);

  let replaced: Promise<unknown> | undefined;
  const result = await manager.startComponent('a', {
    get forceStalled(): boolean {
      replaced ??= Promise.all([
        manager.unregisterComponent('a'),
        manager.registerComponent(replacement),
      ]);
      return false;
    },
  });
  await replaced;

  expect(result.code).toBe('component_not_found');
  expect(manager.getComponentInstance('a')).toBe(replacement);
});

test("a start whose option getter registers an auto-starting replacement is refused without the replacement's state", async () => {
  const { logger, manager } = setup();
  const original = new Plain(logger, 'a');
  const replacement = new Plain(logger, 'a');
  const replacementStart = deferred();
  replacement.start = (): Promise<void> => replacementStart.promise;
  await manager.registerComponent(original);

  let replaced: Promise<unknown> | undefined;
  const result = await manager.startComponent('a', {
    get forceStalled(): boolean {
      replaced ??= Promise.all([
        manager.unregisterComponent('a'),
        manager.registerComponent(replacement, { autoStart: true }),
      ]);
      return false;
    },
  });

  expect(result.code).toBe('component_not_found');
  replacementStart.resolve();
  await replaced;
});
