import { expect, test } from 'bun:test';
import { sleep } from '../sleep';
import { deferred, Plain, setup } from './test-helpers';

// A shutdown waits for a start in flight before stopping what that start depends on,
// and only for the starts that depend on it: an unrelated start does not hold up a
// dependency it does not use.

test('a shutdown stops a dependency once the start that uses it settles, while an unrelated start is still pending', async () => {
  const { logger, manager } = setup();
  const slowDatabase = new Plain(logger, 'slow-database');
  const slowWorker = new Plain(logger, 'slow-worker', ['slow-database']);
  const database = new Plain(logger, 'database');
  const worker = new Plain(logger, 'worker', ['database']);
  const slowStart = deferred();
  slowWorker.start = () => slowStart.promise;
  const workerStart = deferred();
  worker.start = () => workerStart.promise;
  for (const component of [slowDatabase, slowWorker, database, worker]) {
    await manager.registerComponent(component);
  }
  await manager.startComponent('slow-database');
  await manager.startComponent('database');
  const slowStarting = manager.startComponent('slow-worker');
  const starting = manager.startComponent('worker');
  let databaseStateAtTimeout: string | undefined;
  try {
    const stopping = manager.stopAllComponents({ timeoutMS: 300 });
    await sleep(20);
    workerStart.resolve();
    // Before the shutdown's deadline: `worker`'s own stop is over, so `database` is free.
    await sleep(100);
    databaseStateAtTimeout = manager.getComponentStatus('database')?.state;
    await stopping;
    expect(databaseStateAtTimeout).toBe('stopped');
    expect(manager.getComponentStatus('worker')?.state).toBe('stopped');
    // `slow-worker` still starting keeps what it depends on up.
    expect(manager.getComponentStatus('slow-database')?.state).toBe('running');
  } finally {
    slowStart.resolve();
    workerStart.resolve();
    await slowStarting;
    await starting;
    await manager.stopAllComponents();
    await logger.close();
  }
});
