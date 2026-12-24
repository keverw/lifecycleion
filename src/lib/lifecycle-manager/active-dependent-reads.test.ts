import { expect, test } from 'bun:test';
import { sleep } from '../sleep';
import { deferred, Plain, setup } from './test-helpers';

test('a stop finds a dependent activated during a dependency read', async () => {
  const { logger, manager } = setup();
  const database = new Plain(logger, 'db');
  const worker = new Plain(logger, 'worker', ['db']);
  const trigger = new Plain(logger, 'trigger');
  const gate = deferred<void>();
  worker.start = () => gate.promise;
  let shouldActivate = false;
  let starting: ReturnType<typeof manager.startComponent> | undefined;
  trigger.getDependencies = () => {
    if (shouldActivate) {
      shouldActivate = false;
      starting = manager.startComponent('worker');
    }
    return [];
  };
  for (const component of [database, worker, trigger]) {
    await manager.registerComponent(component);
  }
  await manager.startComponent('db');
  await manager.startComponent('trigger');
  shouldActivate = true;
  try {
    const result = await manager.stopComponent('db');
    expect(result.code).toBe('has_running_dependents');
    expect(result.reason).toContain('starting dependents: worker');
    expect(manager.getComponentStatus('db')?.state).toBe('running');
  } finally {
    gate.resolve();
    await starting;
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a stop reads no dependency lists while nothing else is active', async () => {
  const { logger, manager } = setup();
  const dormant = new Plain(logger, 'dormant');
  let dormantReads = 0;
  dormant.getDependencies = () => {
    dormantReads++;
    return [];
  };
  await manager.registerComponent(new Plain(logger, 'db'));
  await manager.registerComponent(dormant);
  await manager.startComponent('db');
  dormantReads = 0;

  expect((await manager.stopComponent('db')).success).toBe(true);
  expect(dormantReads).toBe(0);
  await logger.close();
});

test.each(['running', 'stalled'])(
  'a component is not stopped while a %s one depends on it through a stopped one',
  async (state) => {
    const { logger, manager } = setup();
    const app = new Plain(logger, 'app', ['bridge']);
    if (state === 'stalled') {
      app.stop = () => Promise.reject(new Error('stop failed'));
      Object.defineProperty(app, 'onShutdownForce', { value: undefined });
    }
    await manager.registerComponent(new Plain(logger, 'db'));
    await manager.registerComponent(new Plain(logger, 'bridge', ['db']));
    await manager.registerComponent(app);
    await manager.startAllComponents();
    if (state === 'stalled') {
      await manager.stopComponent('app');
    }
    await manager.stopComponent('bridge', {
      allowStopWithRunningDependents: true,
    });
    expect(String(manager.getComponentStatus('app')?.state)).toBe(state);

    const stop = await manager.stopComponent('db');
    expect(stop.code).toBe('has_running_dependents');
    expect(stop.reason).toContain('app');
    expect((await manager.restartComponent('db')).code).toBe(
      'has_running_dependents',
    );
    expect((await manager.unregisterComponent('db')).code).toBe(
      'component_running',
    );
    expect(manager.isComponentRunning('db')).toBe(true);

    const forced = await manager.stopComponent('db', {
      allowStopWithRunningDependents: true,
    });
    expect(forced.success).toBe(true);
    await manager.stopAllComponents();
    await logger.close();
  },
);

test('a component is not stopped while a running one depends on it through several stopped ones', async () => {
  const { logger, manager } = setup();
  await manager.registerComponent(new Plain(logger, 'db'));
  await manager.registerComponent(new Plain(logger, 'cache', ['db']));
  await manager.registerComponent(new Plain(logger, 'bridge', ['cache']));
  await manager.registerComponent(new Plain(logger, 'app', ['bridge']));
  await manager.startAllComponents();
  try {
    for (const name of ['bridge', 'cache']) {
      const stop = await manager.stopComponent(name, {
        allowStopWithRunningDependents: true,
      });
      expect(stop.success).toBe(true);
    }
    const refused = await manager.stopComponent('db');
    expect(refused.code).toBe('has_running_dependents');
    expect(refused.reason).toContain('app');
    expect((await manager.stopComponent('app')).success).toBe(true);
    expect((await manager.stopComponent('db')).success).toBe(true);
  } finally {
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a component is not stopped while a running one depends on it through one that never started', async () => {
  const { logger, manager } = setup();
  await manager.registerComponent(new Plain(logger, 'db'));
  await manager.registerComponent(new Plain(logger, 'bridge', ['db']));
  await manager.registerComponent(new Plain(logger, 'app', ['bridge']));
  await manager.startComponent('db');
  await manager.startComponent('app', { allowNonRunningDependencies: true });
  try {
    expect(manager.getComponentStatus('bridge')?.state).toBe('registered');
    expect((await manager.stopComponent('db')).code).toBe(
      'has_running_dependents',
    );
    expect((await manager.stopComponent('app')).success).toBe(true);
    expect((await manager.stopComponent('db')).success).toBe(true);
  } finally {
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a dependent whose start() is still running after it reported a stop is described as pending startup work', async () => {
  const { logger, manager } = setup();
  const database = new Plain(logger, 'db');
  const worker = new Plain(logger, 'worker', ['db']);
  const gate = deferred();
  worker.start = () => {
    (
      worker as unknown as { reportUnexpectedStop: () => void }
    ).reportUnexpectedStop();
    return gate.promise;
  };
  await manager.registerComponent(database);
  await manager.registerComponent(worker);
  await manager.startComponent('db');
  const starting = manager.startComponent('worker');
  await sleep(5);
  try {
    const result = await manager.stopComponent('db');
    expect(result.code).toBe('has_running_dependents');
    expect(result.reason).toContain('pending startup work: worker');
    expect(result.reason).not.toContain('running dependents: worker');
  } finally {
    gate.resolve();
    await starting;
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a dependent whose start timed out and never settles does not refuse a stop without keepStuckDependencies', async () => {
  const { logger, manager } = setup({
    shutdownOptions: { keepStuckDependencies: false },
  });
  const database = new Plain(logger, 'db');
  const worker = new Plain(logger, 'worker', ['db']);
  worker.start = () => new Promise(() => {});
  Object.defineProperty(worker, 'startupTimeoutMS', { value: 5 });
  await manager.registerComponent(database);
  await manager.registerComponent(worker);
  await manager.startComponent('db');
  await manager.startComponent('worker');
  try {
    expect((await manager.stopComponent('db')).success).toBe(true);
  } finally {
    await manager.unregisterComponent('worker');
    await manager.stopAllComponents();
    await logger.close();
  }
});
