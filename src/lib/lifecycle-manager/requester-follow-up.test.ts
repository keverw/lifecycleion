import { expect, test } from 'bun:test';
import { sleep } from '../sleep';
import { Logger } from '../logger';
import { ArraySink } from '../logger/sinks/array';
import { LifecycleManager } from './lifecycle-manager';
import { claimReports, deferred, Plain, setup } from './test-helpers';

// A component that asks for a shutdown from its own `start()` or `stop()` keeps its
// dependencies up while that pass runs. Once it has settled, a follow-up pass stops them.

test('dependencies a requesting start kept up are stopped once it settles', async () => {
  const { logger, manager } = setup();
  const db = new Plain(logger, 'db');
  const app = new Plain(logger, 'app', ['db']);
  let innerResult: { code?: string } | undefined;
  app.start = async function (this: Plain): Promise<void> {
    innerResult = await this.lifecycle.stopAllComponents();
    throw new Error('bad config');
  };
  await manager.registerComponent(db);
  await manager.registerComponent(app);
  const { release } = claimReports();
  try {
    const result = await manager.startAllComponents();
    expect(result.success).toBe(false);
    // The requested pass left `db` up for `app`.
    expect(innerResult?.code).toBe('cleanup_incomplete');
    await sleep(20);
    expect(manager.getComponentStatus('db')?.state).toBe('stopped');
    expect(manager.getRunningComponentNames()).toEqual([]);
  } finally {
    release();
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('dependencies a requesting stop kept up are stopped once it settles', async () => {
  const { logger, manager } = setup();
  const db = new Plain(logger, 'db');
  const app = new Plain(logger, 'app', ['db']);
  let request: Promise<unknown> | undefined;
  app.stop = async function (this: Plain): Promise<void> {
    request = this.lifecycle.stopAllComponents();
    await request;
  };
  await manager.registerComponent(db);
  await manager.registerComponent(app);
  await manager.startAllComponents();
  try {
    await manager.stopComponent('app');
    await request;
    await sleep(20);
    expect(manager.getComponentStatus('app')?.state).toBe('stopped');
    expect(manager.getComponentStatus('db')?.state).toBe('stopped');
  } finally {
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('no follow-up stops a component started after the requested pass ended', async () => {
  const { logger, manager } = setup();
  const db = new Plain(logger, 'db');
  const app = new Plain(logger, 'app', ['db']);
  const other = new Plain(logger, 'other');
  const appDone = deferred();
  app.start = async function (this: Plain): Promise<void> {
    await this.lifecycle.stopAllComponents();
    // Something else is started before this start settles.
    await appDone.promise;
    throw new Error('bad config');
  };
  for (const component of [db, app, other]) {
    await manager.registerComponent(component);
  }
  await manager.startComponent('db');
  const { release } = claimReports();
  try {
    const appStarting = manager.startComponent('app');
    await sleep(20);
    await manager.startComponent('other');
    appDone.resolve();
    await appStarting;
    await sleep(20);
    expect(manager.getComponentStatus('other')?.state).toBe('running');
    expect(manager.getComponentStatus('db')?.state).toBe('running');
  } finally {
    release();
    appDone.resolve();
    await manager.stopAllComponents();
    await logger.close();
  }
});

for (const how of ['startAllComponents', 'startComponent'] as const) {
  test(`dependencies a requesting start kept up are stopped once it returns normally (${how})`, async () => {
    const { logger, manager } = setup();
    const db = new Plain(logger, 'db');
    const app = new Plain(logger, 'app', ['db']);
    app.start = async function (this: Plain): Promise<void> {
      await this.lifecycle.stopAllComponents();
    };
    await manager.registerComponent(db);
    await manager.registerComponent(app);
    const { release } = claimReports();
    try {
      if (how === 'startAllComponents') {
        await manager.startAllComponents();
      } else {
        await manager.startComponent('db');
        await manager.startComponent('app');
      }
      await sleep(20);
      expect(manager.getComponentStatus('db')?.state).toBe('stopped');
      expect(manager.getRunningComponentNames()).toEqual([]);
    } finally {
      release();
      await manager.stopAllComponents();
      await logger.close();
    }
  });
}

test('no follow-up interrupts a start begun after the requested pass ended and still pending', async () => {
  const { logger, manager } = setup();
  const db = new Plain(logger, 'db');
  const app = new Plain(logger, 'app', ['db']);
  const other = new Plain(logger, 'other');
  const appDone = deferred();
  app.start = async function (this: Plain): Promise<void> {
    await this.lifecycle.stopAllComponents();
    await appDone.promise;
    throw new Error('bad config');
  };
  const otherStart = deferred();
  other.start = () => otherStart.promise;
  for (const component of [db, app, other]) {
    await manager.registerComponent(component);
  }
  await manager.startComponent('db');
  const { release } = claimReports();
  try {
    const appStarting = manager.startComponent('app');
    await sleep(20);
    const otherStarting = manager.startComponent('other');
    await sleep(5);
    appDone.resolve();
    await appStarting;
    await sleep(20);
    otherStart.resolve();
    const otherResult = await otherStarting;
    expect(otherResult.success).toBe(true);
    expect(manager.getComponentStatus('other')?.state).toBe('running');
  } finally {
    release();
    appDone.resolve();
    otherStart.resolve();
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('no follow-up stops a component started after the pass a requesting stop asked for', async () => {
  const { logger, manager } = setup();
  const db = new Plain(logger, 'db');
  const app = new Plain(logger, 'app', ['db']);
  const other = new Plain(logger, 'other');
  const appStop = deferred();
  app.stop = async function (this: Plain): Promise<void> {
    await this.lifecycle.stopAllComponents();
    await appStop.promise;
  };
  for (const component of [db, app, other]) {
    await manager.registerComponent(component);
  }
  await manager.startComponent('db');
  await manager.startComponent('app');
  try {
    const appStopping = manager.stopComponent('app');
    await sleep(20);
    await manager.startComponent('other');
    appStop.resolve();
    await appStopping;
    await sleep(20);
    expect(manager.getComponentStatus('other')?.state).toBe('running');
  } finally {
    appStop.resolve();
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('the follow-up waits for a requesting start the manager gave up on to finish its start()', async () => {
  const { logger, manager } = setup();
  const db = new Plain(logger, 'db');
  const app = new Plain(logger, 'app', ['db']);
  Object.defineProperty(app, 'startupTimeoutMS', { value: 30 });
  const rawDone = deferred();
  let dbStateWhileRunning: string | undefined;
  app.start = async function (this: Plain): Promise<void> {
    await this.lifecycle.stopAllComponents();
    // Times out here, still using `db`.
    await rawDone.promise;
    dbStateWhileRunning = manager.getComponentStatus('db')?.state;
    throw new Error('bad config');
  };
  await manager.registerComponent(db);
  await manager.registerComponent(app);
  await manager.startComponent('db');
  const { release } = claimReports();
  try {
    await manager.startComponent('app');
    await sleep(60);
    rawDone.resolve();
    await sleep(40);
    expect(dbStateWhileRunning).toBe('running');
    expect(manager.getComponentStatus('db')?.state).toBe('stopped');
  } finally {
    release();
    rawDone.resolve();
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a log sink that asks for a shutdown on the follow-up line finds it already running', async () => {
  // Filled in once the logger it takes exists; the sink reads it.
  const created: { manager?: LifecycleManager } = {};
  const sinkRequests: Promise<{ code?: string }>[] = [];
  const sink = new ArraySink();
  const write = sink.write.bind(sink);
  sink.write = (entry) => {
    if (entry.message.includes('component-requested shutdown kept up')) {
      const request = created.manager?.stopAllComponents();
      if (request) {
        sinkRequests.push(request);
      }
    }
    return write(entry);
  };
  const logger = new Logger({ sinks: [sink], callProcessExit: false });
  const manager = new LifecycleManager({
    logger,
    shutdownWarningTimeoutMS: -1,
  });
  created.manager = manager;
  const db = new Plain(logger, 'db');
  const app = new Plain(logger, 'app', ['db']);
  app.start = async function (this: Plain): Promise<void> {
    await this.lifecycle.stopAllComponents();
    throw new Error('bad config');
  };
  await manager.registerComponent(db);
  await manager.registerComponent(app);
  const { release } = claimReports();
  try {
    await manager.startAllComponents();
    await sleep(20);
    expect(sinkRequests.length).toBe(1);
    expect((await sinkRequests[0]).code).toBe('already_in_progress');
    expect(manager.getComponentStatus('db')?.state).toBe('stopped');
  } finally {
    release();
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a follow-up retries a requester left stalled with nothing else running', async () => {
  const { logger, manager } = setup();
  const app = new Plain(logger, 'app');
  app.stop = async function (this: Plain): Promise<void> {
    await this.lifecycle.stopAllComponents();
    throw new Error('stop failed');
  };
  app.onShutdownForce = (): void => {
    app.forceCalls++;
    if (app.forceCalls === 1) {
      throw new Error('force failed');
    }
  };
  await manager.registerComponent(app);
  await manager.startComponent('app');
  const { release } = claimReports();
  try {
    await manager.stopComponent('app');
    await sleep(40);
    expect(app.forceCalls).toBe(2);
    expect(manager.getComponentStatus('app')?.state).toBe('stopped');
  } finally {
    release();
    await manager.stopAllComponents();
    await logger.close();
  }
});
