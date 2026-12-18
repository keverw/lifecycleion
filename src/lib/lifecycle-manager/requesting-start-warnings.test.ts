import { expect, test } from 'bun:test';
import { sleep } from '../sleep';
import { Plain, setup } from './test-helpers';

// `app` depends on `db`. Its `start()` asks for a shutdown through its own handle and
// still uses `db` once that returns, so the pass keeps `db` up.
for (const timing of ['synchronously', 'after an await'] as const) {
  test(`a dependency a requesting start keeps up is not sent the shutdown warning (${timing})`, async () => {
    const { logger, manager } = setup({ shutdownWarningTimeoutMS: 100 });
    const db = new Plain(logger, 'db');
    const unrelated = new Plain(logger, 'unrelated');
    const app = new Plain(logger, 'app', ['db']);
    const warned: string[] = [];
    for (const component of [db, unrelated]) {
      component.onShutdownWarning = () => {
        warned.push(component.getName());
      };
    }
    let dbStateInCleanup: string | undefined;
    app.start = async function (this: Plain): Promise<void> {
      if (timing === 'after an await') {
        await sleep(1);
      }
      await this.lifecycle.stopAllComponents();
      dbStateInCleanup = manager.getComponentStatus('db')?.state;
      throw new Error('bad config');
    };
    await manager.registerComponent(db);
    await manager.registerComponent(unrelated);
    await manager.registerComponent(app);
    try {
      const result = await manager.startAllComponents();
      expect(result.success).toBe(false);
      expect(dbStateInCleanup).toBe('running');
      expect(warned).toEqual(['unrelated']);
    } finally {
      await manager.stopAllComponents();
      await logger.close();
    }
  });
}
