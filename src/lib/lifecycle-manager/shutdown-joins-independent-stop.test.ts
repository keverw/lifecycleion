import { expect, test } from 'bun:test';
import type { ShutdownResult } from './types';
import { Plain, setup } from './test-helpers';

test('a shutdown waits for an independent stop of a component whose start it found settling, then stops its dependency', async () => {
  const { logger, manager } = setup();
  const database = new Plain(logger, 'database');
  const worker = new Plain(logger, 'worker', ['database']);
  await manager.registerComponent(database);
  await manager.registerComponent(worker);
  await manager.startComponent('database');
  worker.stop = () => new Promise<void>((resolve) => setTimeout(resolve, 40));
  let stopping: Promise<unknown> | undefined;
  let shutdown: Promise<ShutdownResult> | undefined;
  manager.on('component:started', ({ name }: { name: string }) => {
    if (name === 'worker') {
      stopping = manager.stopComponent('worker');
      shutdown = manager.stopAllComponents({ timeoutMS: 1000 });
    }
  });
  try {
    await manager.startComponent('worker');
    const result = await shutdown;
    expect(result?.success).toBe(true);
    expect(manager.isComponentRunning('database')).toBe(false);
    await stopping;
  } finally {
    await logger.close();
  }
});
