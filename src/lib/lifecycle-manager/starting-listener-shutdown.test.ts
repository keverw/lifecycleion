import { expect, test } from 'bun:test';
import { Logger } from '../logger';
import { ArraySink } from '../logger/sinks/array';
import { LifecycleManager } from './lifecycle-manager';
import { Plain, setup } from './test-helpers';

for (const path of ['startComponent', 'startAllComponents'] as const) {
  test(`a shutdown a component:starting listener begins keeps start() from being called (${path})`, async () => {
    const { logger, manager } = setup();
    const app = new Plain(logger, 'app');
    let startCalls = 0;
    app.start = (): Promise<void> => {
      startCalls++;
      return Promise.resolve();
    };
    const events: string[] = [];
    let shutdown: Promise<unknown> | undefined;
    manager.on('component:starting', () => {
      events.push('starting');
      shutdown ??= manager.stopAllComponents();
    });
    manager.on('component:start-skipped', (event: unknown) => {
      events.push(`skipped: ${(event as { reason: string }).reason}`);
    });
    manager.on('component:started', () => {
      events.push('started');
    });
    await manager.registerComponent(app);
    try {
      if (path === 'startComponent') {
        const result = await manager.startComponent('app');
        expect(result.code).toBe('shutdown_in_progress');
      } else {
        const result = await manager.startAllComponents();
        expect(result.success).toBe(false);
      }
      await shutdown;
      expect(startCalls).toBe(0);
      expect(events).toEqual(['starting', 'skipped: Shutdown in progress']);
      expect(manager.getComponentStatus('app')?.state).toBe('registered');
    } finally {
      await manager.stopAllComponents();
      await logger.close();
    }
  });
}

test('a deferred auto-start a starting listener skips for a shutdown is reported as not attempted', async () => {
  const sink = new ArraySink();
  const logger = new Logger({ sinks: [sink], callProcessExit: false });
  const manager = new LifecycleManager({
    logger,
    shutdownWarningTimeoutMS: -1,
  });
  const root = new Plain(logger, 'root');
  const first = new Plain(logger, 'first');
  const second = new Plain(logger, 'second');
  let starts = 0;
  for (const component of [first, second]) {
    component.start = (): Promise<void> => {
      starts++;
      return Promise.resolve();
    };
  }
  root.start = async (): Promise<void> => {
    await manager.registerComponent(first, { autoStart: true });
    await manager.registerComponent(second, { autoStart: true });
  };
  await manager.registerComponent(root);
  let shutdown: Promise<unknown> | undefined;
  manager.on('component:starting', (event: unknown) => {
    if ((event as { name: string }).name === 'first') {
      shutdown ??= manager.stopAllComponents();
    }
  });

  try {
    // No bulk deadline: the shutdown alone keeps `first` from starting.
    await manager.startAllComponents({ timeoutMS: 0 });
    await shutdown;
    expect(starts).toBe(0);
    const warning = sink.logs.find((entry) =>
      entry.message.includes('deferred auto-starts were not attempted'),
    );
    const components = (warning?.params as { components?: string[] })
      .components;
    expect([...(components ?? [])].sort()).toEqual(['first', 'second']);
  } finally {
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a handle request the running shutdown refused does not let start() run', async () => {
  const { logger, manager } = setup();
  const app = new Plain(logger, 'app');
  let startCalls = 0;
  app.start = (): Promise<void> => {
    startCalls++;
    return Promise.resolve();
  };
  let shutdown: Promise<unknown> | undefined;
  let refused: Promise<{ code?: string }> | undefined;
  manager.once('component:starting', () => {
    shutdown = manager.stopAllComponents();
    // The component's own handle asks too, and is refused: a shutdown is running.
    refused = (
      app as unknown as { lifecycle: LifecycleManager }
    ).lifecycle.stopAllComponents();
  });
  await manager.registerComponent(app);
  try {
    const result = await manager.startComponent('app');
    expect((await refused)?.code).toBe('already_in_progress');
    expect(result.code).toBe('shutdown_in_progress');
    await shutdown;
    expect(startCalls).toBe(0);
  } finally {
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a handle request refused for its options leaves no mark for a later shutdown to count', async () => {
  const { logger, manager } = setup();
  const app = new Plain(logger, 'app');
  let startCalls = 0;
  app.start = (): Promise<void> => {
    startCalls++;
    return Promise.resolve();
  };
  let refused: Promise<{ code?: string }> | undefined;
  let shutdown: Promise<unknown> | undefined;
  manager.once('component:starting', () => {
    refused = (
      app as unknown as { lifecycle: LifecycleManager }
    ).lifecycle.stopAllComponents({ timeoutMS: -1 });
    shutdown = manager.stopAllComponents();
  });
  await manager.registerComponent(app);
  try {
    const result = await manager.startComponent('app');
    expect((await refused)?.code).toBe('invalid_options');
    await shutdown;
    expect(result.code).toBe('shutdown_in_progress');
    expect(startCalls).toBe(0);
  } finally {
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a deferred auto-start whose own setting read begins a shutdown is reported as not attempted', async () => {
  const sink = new ArraySink();
  const logger = new Logger({ sinks: [sink], callProcessExit: false });
  const manager = new LifecycleManager({
    logger,
    shutdownWarningTimeoutMS: -1,
  });
  const root = new Plain(logger, 'root');
  const first = new Plain(logger, 'first');
  const second = new Plain(logger, 'second');
  let starts = 0;
  for (const component of [first, second]) {
    component.start = (): Promise<void> => {
      starts++;
      return Promise.resolve();
    };
  }
  let shutdown: Promise<unknown> | undefined;
  let isArmed = false;
  Object.defineProperty(first, 'startupTimeoutMS', {
    get(): number {
      if (isArmed) {
        shutdown ??= manager.stopAllComponents();
      }
      return 1_000;
    },
  });
  root.start = async (): Promise<void> => {
    await manager.registerComponent(first, { autoStart: true });
    await manager.registerComponent(second, { autoStart: true });
    isArmed = true;
  };
  await manager.registerComponent(root);
  try {
    await manager.startAllComponents({ timeoutMS: 0 });
    await shutdown;
    expect(shutdown).toBeDefined();
    expect(starts).toBe(0);
    const warning = sink.logs.find((entry) =>
      entry.message.includes('deferred auto-starts were not attempted'),
    );
    const components = (warning?.params as { components?: string[] })
      .components;
    expect([...(components ?? [])].sort()).toEqual(['first', 'second']);
  } finally {
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a handle restart refused for its options leaves no mark for a later shutdown to count', async () => {
  const { logger, manager } = setup();
  const app = new Plain(logger, 'app');
  let startCalls = 0;
  app.start = (): Promise<void> => {
    startCalls++;
    return Promise.resolve();
  };
  let refused: Promise<{ success: boolean }> | undefined;
  let shutdown: Promise<unknown> | undefined;
  manager.once('component:starting', () => {
    refused = (
      app as unknown as { lifecycle: LifecycleManager }
    ).lifecycle.restartAllComponents({ shutdownTimeoutMS: -1 });
    shutdown = manager.stopAllComponents();
  });
  await manager.registerComponent(app);
  try {
    const result = await manager.startComponent('app');
    expect((await refused)?.success).toBe(false);
    await shutdown;
    expect(result.code).toBe('shutdown_in_progress');
    expect(startCalls).toBe(0);
  } finally {
    await manager.stopAllComponents();
    await logger.close();
  }
});

test("a handle restart's marks do not reach a shutdown begun during its startup phase", async () => {
  const { logger, manager } = setup();
  const app = new Plain(logger, 'app');
  let startCalls = 0;
  app.start = (): Promise<void> => {
    startCalls++;
    return Promise.resolve();
  };
  await manager.registerComponent(app);
  await manager.startAllComponents();
  expect(startCalls).toBe(1);
  let shutdown: Promise<unknown> | undefined;
  manager.on('component:starting', () => {
    shutdown ??= manager.stopAllComponents();
  });
  try {
    await (
      app as unknown as { lifecycle: LifecycleManager }
    ).lifecycle.restartAllComponents();
    await shutdown;
    expect(shutdown).toBeDefined();
    // The restart's start of `app` is skipped for that shutdown, not run.
    expect(startCalls).toBe(1);
  } finally {
    await manager.stopAllComponents();
    await logger.close();
  }
});
