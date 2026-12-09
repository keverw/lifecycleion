import { expect, test } from 'bun:test';
import { Plain, setup } from './test-helpers';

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
      allowNonRunningDependencies: false,
    });
  });
  try {
    const result = await manager.startComponent('database');
    await workerStart;
    expect(result.code).toBe('signal_attach_failed');
    expect(manager.getComponentStatus('worker')?.state).toBe('running');
    expect(databaseStops).toBe(0);
    expect(manager.getComponentStatus('database')?.state).toBe('running');
  } finally {
    await manager.stopAllComponents();
    await logger.close();
  }
});
