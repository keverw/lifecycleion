import { expect, test } from 'bun:test';
import { sleep } from '../sleep';
import { ArraySink } from '../logger/sinks/array';
import type { LogEntry } from '../logger/types';
import { deferred, Plain, setup } from './test-helpers';

test('rolling back a start for a failed signal attach does not stop a dependency a listener started a dependent on', async () => {
  const { logger, manager } = setup({ attachSignalsOnStart: true });
  const database = new Plain(logger, 'database');
  const worker = new Plain(logger, 'worker', ['database']);
  let databaseStops = 0;
  database.stop = () => {
    databaseStops++;
    return Promise.resolve();
  };
  // Fails once: the database's attach. The worker's, later, succeeds.
  let attaches = 0;
  manager.attachSignals = (): void => {
    attaches++;
    if (attaches === 1) {
      throw new Error('attach failed');
    }
  };
  await manager.registerComponent(database);
  await manager.registerComponent(worker);
  let workerStart: Promise<unknown> | undefined;
  manager.once('component:started', () => {
    workerStart = manager.startComponent('worker', {
      allowNonRunningDependencies: true,
    });
  });
  try {
    const result = await manager.startComponent('database');
    await workerStart;
    expect(result.code).toBe('signal_attach_failed');
    // The database being up does not count as signals having been attached.
    expect(attaches).toBe(2);
    expect(manager.getComponentStatus('worker')?.state).toBe('running');
    expect(databaseStops).toBe(0);
    expect(manager.getComponentStatus('database')?.state).toBe('running');
  } finally {
    await manager.stopAllComponents();
    await logger.close();
  }
});

// A database left up without signals: its attach failed as `app`, which depends on it,
// was starting. `failures` attaches fail; the ones after that are real.
async function leaveUpWithoutSignals(
  failures: number,
  shouldDetachOnStop = true,
) {
  const { logger, manager } = setup({
    attachSignalsOnStart: true,
    detachSignalsOnStop: shouldDetachOnStop,
  });
  const stops: string[] = [];
  const database = new Plain(logger, 'database');
  const app = new Plain(logger, 'app', ['database']);
  const appStart = deferred();
  for (const component of [database, app]) {
    component.stop = () => {
      stops.push(component.getName());
      return Promise.resolve();
    };
  }
  app.start = () => appStart.promise;
  const attach = manager.attachSignals.bind(manager);
  let attaches = 0;
  manager.attachSignals = (): void => {
    if (attaches++ < failures) {
      throw new Error('attach failed');
    }
    attach();
  };
  await manager.registerComponent(database);
  await manager.registerComponent(app);
  let starting: Promise<{ success: boolean; code?: string }> | undefined;
  manager.once('component:started', () => {
    starting = manager.startComponent('app', {
      allowNonRunningDependencies: true,
    });
  });
  expect((await manager.startComponent('database')).code).toBe(
    'signal_attach_failed',
  );
  expect(manager.isComponentRunning('database')).toBe(true);
  return {
    logger,
    manager,
    stops,
    finishApp: () => {
      appStart.resolve();
      return starting;
    },
    end: async (): Promise<void> => {
      appStart.resolve();
      await manager.stopAllComponents();
      manager.detachSignals();
      await logger.close();
    },
  };
}

test('a start that succeeds beside a component left up without signals attaches them', async () => {
  const { manager, stops, finishApp, end } = await leaveUpWithoutSignals(1);
  const shutDown = deferred();
  manager.on('lifecycle-manager:shutdown-completed', () => shutDown.resolve());
  try {
    expect((await finishApp())?.success).toBe(true);
    expect(manager.getSignalStatus().isAttached).toBe(true);
    process.emit('SIGTERM');
    await shutDown.promise;
    expect(stops).toEqual(['app', 'database']);
    expect(manager.getRunningComponentNames()).toEqual([]);
  } finally {
    await end();
  }
});

test('a start whose own attach also fails is rolled back, and frees what it held up', async () => {
  const { manager, stops, finishApp, end } = await leaveUpWithoutSignals(2);
  try {
    expect((await finishApp())?.code).toBe('signal_attach_failed');
    for (
      let waited = 0;
      manager.isComponentRunning('database') && waited < 2000;
      waited += 10
    ) {
      await sleep(10);
    }
    expect(stops).toEqual(['app', 'database']);
  } finally {
    await end();
  }
});

test('startAllComponents() with everything running attaches the signals an earlier start could not', async () => {
  const { manager, finishApp, end } = await leaveUpWithoutSignals(3);
  try {
    // Kept by the caller, so it stays up once `app` fails to attach and is stopped.
    expect((await manager.startComponent('database')).code).toBe(
      'component_already_running',
    );
    expect((await finishApp())?.code).toBe('signal_attach_failed');
    expect((await manager.unregisterComponent('app')).success).toBe(true);
    const refused = await manager.startAllComponents();
    expect(refused.success).toBe(false);
    expect(refused.code).toBe('signal_attach_failed');
    expect(refused.startedComponents).toEqual(['database']);
    expect((await manager.startAllComponents()).success).toBe(true);
    expect(manager.getSignalStatus().isAttached).toBe(true);
  } finally {
    await end();
  }
});

test('signals detached on purpose are not attached again by a later start', async () => {
  const { manager, finishApp, end } = await leaveUpWithoutSignals(1);
  try {
    manager.detachSignals();
    expect((await finishApp())?.success).toBe(true);
    expect(manager.getSignalStatus().isAttached).toBe(false);
    expect((await manager.startAllComponents()).success).toBe(true);
    expect(manager.getSignalStatus().isAttached).toBe(false);
  } finally {
    await end();
  }
});

test('a log sink told that signals could not be attached finds the component stopping', async () => {
  let onFailure = (): void => {};
  class CallingSink extends ArraySink {
    public override write(entry: LogEntry): void {
      super.write(entry);
      if (entry.template.startsWith('Could not attach process signals')) {
        onFailure();
      }
    }
  }
  const { logger, manager } = setup({ attachSignalsOnStart: true });
  logger.addSink(new CallingSink());
  const database = new Plain(logger, 'database');
  Object.assign(database, { getValue: () => ({ found: true, value: 1 }) });
  const codes: string[] = [];
  onFailure = () => {
    codes.push(manager.getValue('database', 'connection').code);
  };
  manager.attachSignals = () => {
    throw new Error('attach failed');
  };
  await manager.registerComponent(database);
  try {
    expect((await manager.startComponent('database')).code).toBe(
      'signal_attach_failed',
    );
    expect(codes).toEqual(['stopped']);
  } finally {
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('startAllComponents() does not attach signals once a shutdown has begun', async () => {
  const { logger, manager, finishApp, end } = await leaveUpWithoutSignals(
    2,
    false,
  );
  let shutdown: Promise<unknown> | undefined;
  class StoppingSink extends ArraySink {
    public override write(entry: LogEntry): void {
      super.write(entry);
      if (entry.template === 'All components already running') {
        shutdown ??= manager.stopAllComponents();
      }
    }
  }
  try {
    await manager.startComponent('database');
    await finishApp();
    await manager.unregisterComponent('app');
    logger.addSink(new StoppingSink());
    expect((await manager.startAllComponents()).code).toBe('partial_state');
    expect(shutdown).toBeDefined();
    await shutdown;
    expect(manager.getSignalStatus().isAttached).toBe(false);
  } finally {
    await end();
  }
});

test('a start refused as signals could not be attached ahead of it does not undo a deliberate detach', async () => {
  const { logger, manager } = setup({
    attachSignalsBeforeStartup: true,
    attachSignalsOnStart: true,
  });
  const attach = manager.attachSignals.bind(manager);
  let shouldFail = false;
  manager.attachSignals = (): void => {
    if (shouldFail) {
      throw new Error('attach failed');
    }
    attach();
  };
  await manager.registerComponent(new Plain(logger, 'database'));
  await manager.registerComponent(new Plain(logger, 'other'));
  try {
    expect((await manager.startComponent('database')).success).toBe(true);
    manager.detachSignals();
    shouldFail = true;
    expect((await manager.startComponent('other')).code).toBe(
      'signal_attach_failed',
    );
    shouldFail = false;
    await manager.unregisterComponent('other');
    expect((await manager.startAllComponents()).success).toBe(true);
    expect(manager.getSignalStatus().isAttached).toBe(false);
  } finally {
    await manager.stopAllComponents();
    manager.detachSignals();
    await logger.close();
  }
});
