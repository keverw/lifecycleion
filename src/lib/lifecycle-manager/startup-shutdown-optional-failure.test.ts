import { expect, test } from 'bun:test';
import { deferred, Plain, setup } from './test-helpers';

test('a bulk startup a shutdown interrupts still reports an optional component that stopped unexpectedly', async () => {
  const { logger, manager } = setup();
  const cache = new Plain(logger, 'cache');
  Object.defineProperty(cache, 'optional', { value: true });
  const api = new Plain(logger, 'api');
  const gate = deferred();
  api.start = () => gate.promise;
  await manager.registerComponent(cache);
  await manager.registerComponent(api);
  const startup = manager.startAllComponents();
  try {
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(manager.isComponentRunning('cache')).toBe(true);
    (
      cache as unknown as { reportUnexpectedStop: () => void }
    ).reportUnexpectedStop();
    const shutdown = manager.stopAllComponents();
    gate.resolve();
    const result = await startup;
    await shutdown;
    expect(result.code).toBe('shutdown_in_progress');
    expect(result.failedOptionalComponents.map((entry) => entry.name)).toEqual([
      'cache',
    ]);
    expect(result.startedComponents).not.toContain('cache');
  } finally {
    gate.resolve();
    await logger.close();
  }
});
