import { expect, test } from 'bun:test';
import { sleep } from '../sleep';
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
