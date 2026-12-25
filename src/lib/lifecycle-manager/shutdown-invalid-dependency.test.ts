import { expect, test } from 'bun:test';
import { claimReports, deferred, Plain, setup } from './test-helpers';

test('continuing after invalid component timeout keeps its dependencies running', async () => {
  const { logger, manager } = setup();
  const dependency = new Plain(logger, 'dependency');
  const independent = new Plain(logger, 'independent');
  const refused = new Plain(logger, 'refused', ['dependency']);
  const stops: string[] = [];
  for (const component of [dependency, independent, refused]) {
    component.stop = (): Promise<void> => {
      stops.push(component.getName());
      return Promise.resolve();
    };
    await manager.registerComponent(component);
  }
  expect((await manager.startAllComponents()).success).toBe(true);

  let timeout = NaN;
  Object.defineProperty(refused, 'shutdownGracefulTimeoutMS', {
    configurable: true,
    get: () => timeout,
  });

  const { reports, release } = claimReports();
  try {
    const result = await manager.stopAllComponents({
      keepStuckDependencies: false,
    });
    expect(result.success).toBe(false);
    expect(result.code).toBe('invalid_options');
    expect(result.error?.message).toContain(
      'refused.shutdownGracefulTimeoutMS',
    );
    expect(result.stalledComponents).toEqual([]);
    expect(stops).toEqual(['independent']);
    expect(manager.getComponentStatus('refused')?.state).toBe('running');
    expect(manager.getComponentStatus('dependency')?.state).toBe('running');
    expect(manager.getComponentStatus('independent')?.state).toBe('stopped');
    expect(reports).toEqual([]);

    timeout = 1000;
    const recovered = await manager.stopAllComponents({
      keepStuckDependencies: false,
    });
    expect(recovered.success).toBe(true);
    expect(stops).toEqual(['independent', 'refused', 'dependency']);
  } finally {
    release();
  }
});

test('a stop refused for an invalid timeout keeps up only what its component depends on', async () => {
  const { logger, manager } = setup();
  const independent = new Plain(logger, 'independent');
  const db = new Plain(logger, 'db');
  const refused = new Plain(logger, 'refused', ['db']);
  let independentStops = 0;
  independent.stop = (): Promise<void> => {
    independentStops++;
    return Promise.resolve();
  };
  await manager.registerComponent(independent);
  await manager.registerComponent(db);
  await manager.registerComponent(refused);
  expect((await manager.startAllComponents()).success).toBe(true);
  Object.defineProperty(refused, 'shutdownGracefulTimeoutMS', {
    configurable: true,
    value: NaN,
  });

  const result = await manager.stopAllComponents();
  expect(result.code).toBe('invalid_options');
  expect(independentStops).toBe(1);
  expect(manager.isComponentRunning('db')).toBe(true);
  expect(manager.getComponentStatus('independent')?.state).toBe('stopped');
  Object.defineProperty(refused, 'shutdownGracefulTimeoutMS', { value: 1000 });
  expect((await manager.stopAllComponents()).success).toBe(true);
});

test('continuing after a throwing stop timeout getter protects the still-running component dependencies', async () => {
  const { logger, manager } = setup();
  const dependency = new Plain(logger, 'dependency');
  const independent = new Plain(logger, 'independent');
  const refused = new Plain(logger, 'refused', ['dependency']);
  const stops: string[] = [];
  for (const component of [dependency, independent, refused]) {
    component.stop = () => {
      stops.push(component.getName());
      return Promise.resolve();
    };
    await manager.registerComponent(component);
  }
  await manager.startAllComponents();
  const failure = new Error('cannot read stop timeout');
  Object.defineProperty(refused, 'shutdownGracefulTimeoutMS', {
    configurable: true,
    get() {
      throw failure;
    },
  });
  const { reports, release } = claimReports();
  try {
    const result = await manager.stopAllComponents({
      keepStuckDependencies: false,
    });
    expect(result.success).toBe(false);
    expect(result.stalledComponents).toEqual([]);
    expect(stops).toEqual(['independent']);
    expect(manager.isComponentRunning('refused')).toBe(true);
    expect(manager.isComponentRunning('dependency')).toBe(true);
    expect(reports).toHaveLength(1);
    Object.defineProperty(refused, 'shutdownGracefulTimeoutMS', {
      value: 1000,
    });
    expect(
      (await manager.stopAllComponents({ keepStuckDependencies: false }))
        .success,
    ).toBe(true);
    expect(stops).toEqual(['independent', 'refused', 'dependency']);
  } finally {
    release();
  }
});

test.each([{ doesStopWork: true }, { doesStopWork: false }])(
  'a force handler getter that throws matters only once stop() has failed (stop() works: $doesStopWork)',
  async ({ doesStopWork }) => {
    const { logger, manager } = setup();
    const app = new Plain(logger, 'app');
    let stops = 0;
    app.stop = () => {
      stops++;
      return doesStopWork
        ? Promise.resolve()
        : Promise.reject(new Error('stop failed'));
    };
    Object.defineProperty(app, 'onShutdownForce', {
      get() {
        throw new Error('cannot read force handler');
      },
    });
    await manager.registerComponent(app);
    await manager.startComponent('app');
    const { release } = claimReports();
    try {
      const result = await manager.stopComponent('app');
      expect(result.success).toBe(doesStopWork);
      expect(result.code).toBe(doesStopWork ? undefined : 'error');
      expect(stops).toBe(1);
      expect(manager.getComponentStatus('app')?.state).toBe(
        doesStopWork ? 'stopped' : 'stalled',
      );
    } finally {
      release();
      await logger.close();
    }
  },
);

test('a stop() that finishes as its timeout is announced still counts beside a force handler getter that throws', async () => {
  const { logger, manager } = setup();
  const app = new Plain(logger, 'app', ['db']);
  const stop = deferred();
  app.stop = async () => {
    await stop.promise;
  };
  Object.defineProperty(app, 'shutdownGracefulTimeoutMS', { value: 20 });
  Object.defineProperty(app, 'onShutdownForce', {
    get() {
      throw new Error('cannot read force handler');
    },
  });
  await manager.registerComponent(new Plain(logger, 'db'));
  await manager.registerComponent(app);
  await manager.startAllComponents();
  manager.on('component:stop-timeout', () => stop.resolve());
  const { release } = claimReports();
  try {
    expect((await manager.stopAllComponents()).success).toBe(true);
    expect(manager.getRunningComponentNames()).toEqual([]);
    expect(manager.getComponentStatus('app')?.state).toBe('stopped');
  } finally {
    release();
    await logger.close();
  }
});

test('pending startup cleanup outranks an invalid stop timeout in the pass result', async () => {
  const { logger, manager } = setup();
  const database = new Plain(logger, 'database');
  const api = new Plain(logger, 'api', ['database']);
  const refused = new Plain(logger, 'refused');
  const gate = deferred();
  api.start = () => gate.promise;
  Object.defineProperty(api, 'startupTimeoutMS', { value: 5 });
  for (const component of [database, api, refused]) {
    await manager.registerComponent(component);
  }
  await manager.startComponent('database');
  await manager.startComponent('refused');
  await manager.startComponent('api');
  Object.defineProperty(refused, 'shutdownGracefulTimeoutMS', {
    configurable: true,
    value: NaN,
  });

  const { reports, release } = claimReports();
  try {
    const result = await manager.stopAllComponents({
      keepStuckDependencies: false,
    });
    expect(result.success).toBe(false);
    expect(result.code).toBe('cleanup_incomplete');
    // The refusal is still on the result, unreported as a crash.
    expect(result.error?.message).toContain(
      'refused.shutdownGracefulTimeoutMS',
    );
    expect(result.reason).toContain('refused.shutdownGracefulTimeoutMS');
    expect(manager.getComponentStatus('database')?.state).toBe('stopped');
    expect(reports).toEqual([]);
  } finally {
    release();
    gate.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
    Object.defineProperty(refused, 'shutdownGracefulTimeoutMS', {
      value: 1000,
    });
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('restart abandoned for an invalid stop timeout does not call it a crash', async () => {
  const { logger, manager } = setup();
  const refused = new Plain(logger, 'refused');
  await manager.registerComponent(refused);
  expect((await manager.startAllComponents()).success).toBe(true);
  Object.defineProperty(refused, 'shutdownGracefulTimeoutMS', {
    configurable: true,
    value: NaN,
  });

  const { reports, release } = claimReports();
  try {
    const result = await manager.restartAllComponents();
    expect(result.success).toBe(false);
    expect(result.shutdownResult.code).toBe('invalid_options');
    expect(result.startupResult.code).toBe('invalid_options');
    // Refused by the restart's preflight, before its stop phase stopped anything.
    expect(result.startupResult.reason).toContain(
      'restartAllComponents() refused',
    );
    expect(manager.isComponentRunning('refused')).toBe(true);
    expect(result.startupResult.reason).not.toContain('unexpectedly');
    expect(reports).toEqual([]);
  } finally {
    release();
    Object.defineProperty(refused, 'shutdownGracefulTimeoutMS', {
      value: 1000,
    });
    await manager.stopAllComponents();
    await logger.close();
  }
});
