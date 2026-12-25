import { expect, test } from 'bun:test';
import { Plain, setup } from './test-helpers';

test('unregister leaves registered a component a stopped listener started again and left stalled', async () => {
  const { logger, manager } = setup();
  const database = new Plain(logger, 'database');
  await manager.registerComponent(database);
  await manager.startComponent('database');
  let isDone = false;
  manager.on('component:stopped', () => {
    if (isDone) {
      return;
    }
    isDone = true;
    // The new run's stop fails with no force handler: stalled at once.
    database.stop = () => Promise.reject(new Error('stuck'));
    Object.assign(database, { onShutdownForce: undefined });
    void manager
      .startComponent('database')
      .then(() => manager.stopComponent('database', { forceImmediate: true }));
  });
  try {
    const result = await manager.unregisterComponent('database', {
      stopIfRunning: true,
    });
    expect(result.success).toBe(false);
    expect(result.code).toBe('stop_failed');
    expect(manager.getComponentNames()).toEqual(['database']);
    expect(manager.getStalledComponents().map((stall) => stall.name)).toEqual([
      'database',
    ]);
  } finally {
    await logger.close();
  }
});
