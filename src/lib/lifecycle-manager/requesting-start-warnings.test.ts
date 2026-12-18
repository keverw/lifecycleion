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

// The pass stops `db` all the same in these, so it is warned first.
for (const mode of [
  'allowStopWithPendingStarts',
  'a start that rejects at once',
] as const) {
  test(`a requesting start's dependency the pass stops is warned first (${mode})`, async () => {
    const { logger, manager } = setup({ shutdownWarningTimeoutMS: 100 });
    const db = new Plain(logger, 'db');
    const app = new Plain(logger, 'app', ['db']);
    const events: string[] = [];
    db.onShutdownWarning = () => {
      events.push('warn');
    };
    db.stop = (): Promise<void> => {
      events.push('stop');
      return Promise.resolve();
    };
    let request: Promise<unknown> | undefined;
    app.start = function (this: Plain): Promise<void> {
      if (mode === 'allowStopWithPendingStarts') {
        request = this.lifecycle.stopAllComponents({
          allowStopWithPendingStarts: true,
        });
        return request.then(() => undefined);
      }
      request = this.lifecycle.stopAllComponents();
      return Promise.reject(new Error('bad config'));
    };
    await manager.registerComponent(db);
    await manager.registerComponent(app);
    try {
      await manager.startAllComponents();
      await request;
      expect(events).toEqual(['warn', 'stop']);
    } finally {
      await manager.stopAllComponents();
      await logger.close();
    }
  });
}

test('a dependency a requesting stop keeps up is not sent the shutdown warning', async () => {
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
  app.stop = async function (this: Plain): Promise<void> {
    await this.lifecycle.stopAllComponents();
    dbStateInCleanup = manager.getComponentStatus('db')?.state;
  };
  await manager.registerComponent(db);
  await manager.registerComponent(unrelated);
  await manager.registerComponent(app);
  await manager.startAllComponents();
  try {
    await manager.stopComponent('app');
    expect(dbStateInCleanup).toBe('running');
    expect(warned).toEqual(['unrelated']);
  } finally {
    await manager.stopAllComponents();
    await logger.close();
  }
});
