import { expect, test } from 'bun:test';
import { sleep } from '../sleep';
import { deferred, Plain, setup } from './test-helpers';

// A shutdown waits for a start in flight before stopping what that start uses, and only
// for the starts that use it: an unrelated start does not hold up a dependency it does
// not use, whichever the loop reaches first.

for (const order of ['slow pair first', 'slow pair last'] as const) {
  test(`a shutdown stops a dependency once the start that uses it settles, while an unrelated start is still pending (${order})`, async () => {
    const { logger, manager } = setup();
    const slowDatabase = new Plain(logger, 'slow-database');
    const slowWorker = new Plain(logger, 'slow-worker', ['slow-database']);
    const database = new Plain(logger, 'database');
    const worker = new Plain(logger, 'worker', ['database']);
    const slowStart = deferred();
    slowWorker.start = () => slowStart.promise;
    const workerStart = deferred();
    worker.start = () => workerStart.promise;
    const pairs = [
      [slowDatabase, slowWorker],
      [database, worker],
    ];
    if (order === 'slow pair last') {
      pairs.reverse();
    }
    for (const component of pairs.flat()) {
      await manager.registerComponent(component);
    }
    await manager.startComponent('slow-database');
    await manager.startComponent('database');
    const slowStarting = manager.startComponent('slow-worker');
    const starting = manager.startComponent('worker');
    try {
      const stopping = manager.stopAllComponents({ timeoutMS: 300 });
      await sleep(20);
      workerStart.resolve();
      // Before the shutdown's deadline: `worker`'s own stop is over, so `database` is
      // free.
      await sleep(100);
      const databaseState = manager.getComponentStatus('database')?.state;
      await stopping;
      expect(databaseState).toBe('stopped');
      expect(manager.getComponentStatus('worker')?.state).toBe('stopped');
      // `slow-worker` still starting keeps what it uses up.
      expect(manager.getComponentStatus('slow-database')?.state).toBe(
        'running',
      );
    } finally {
      slowStart.resolve();
      workerStart.resolve();
      await slowStarting;
      await starting;
      await manager.stopAllComponents();
      await logger.close();
    }
  });
}

test('a shutdown reads each dependency list a bounded number of times however many starts are in flight', async () => {
  const { logger, manager } = setup();
  const count = 40;
  let reads = 0;
  const counted = (component: Plain): Plain => {
    const read = component.getDependencies.bind(component);
    component.getDependencies = () => {
      reads++;
      return read();
    };
    return component;
  };
  // A shared chain, and pairs of a database and a worker that uses it and the chain.
  const chain: Plain[] = [];
  for (let index = 0; index < count; index++) {
    chain.push(
      counted(
        new Plain(
          logger,
          `link-${index}`,
          index === 0 ? [] : [`link-${index - 1}`],
        ),
      ),
    );
  }
  const gates: ReturnType<typeof deferred<void>>[] = [];
  const pairs: Plain[] = [];
  for (let index = 0; index < count; index++) {
    const database = counted(new Plain(logger, `database-${index}`));
    const worker = counted(
      new Plain(logger, `worker-${index}`, [
        `database-${index}`,
        `link-${count - 1}`,
      ]),
    );
    const gate = deferred();
    gates.push(gate);
    worker.start = () => gate.promise;
    pairs.push(database, worker);
  }
  for (const component of [...chain, ...pairs]) {
    await manager.registerComponent(component);
  }
  for (const component of [...chain, ...pairs]) {
    if (!component.getName().startsWith('worker-')) {
      await manager.startComponent(component.getName());
    }
  }
  const starts = pairs
    .filter((component) => component.getName().startsWith('worker-'))
    .map((component) => manager.startComponent(component.getName()));
  try {
    reads = 0;
    const stopping = manager.stopAllComponents({ timeoutMS: 2000 });
    for (const gate of gates) {
      gate.reject(new Error('start failed'));
    }
    const result = await stopping;
    expect(result.success).toBe(true);
    const components = chain.length + pairs.length;
    expect(reads).toBeLessThan(components * 20);
  } finally {
    await Promise.all(starts);
    await manager.stopAllComponents();
    await logger.close();
  }
});
