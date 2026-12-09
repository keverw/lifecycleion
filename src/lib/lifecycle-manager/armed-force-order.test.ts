import { expect, test } from 'bun:test';
import { sendSignal, setup, Stalls } from './test-helpers';

test('an armed retry delivers its signal:shutdown before the force handler runs', async () => {
  const order: string[] = [];
  const { logger, manager } = setup({
    repeatedShutdownRequestPolicy: {
      forceAfterCount: 1,
      withinMS: 10_000,
      onForceShutdown: () => {
        order.push('force');
      },
    },
  });
  await manager.registerComponent(new Stalls(logger, 'a'));
  await manager.startAllComponents();
  const firstPass = new Promise<void>((resolve) => {
    manager.once('lifecycle-manager:shutdown-completed', () => resolve());
  });
  sendSignal(manager, 'SIGINT');
  await firstPass;
  expect(manager.getLastShutdownResult()?.success).toBe(false);

  manager.on('signal:shutdown', () => {
    order.push('signal');
  });
  try {
    sendSignal(manager, 'SIGINT');
    expect(order).toEqual(['signal', 'force']);
  } finally {
    await new Promise((resolve) => setTimeout(resolve, 10));
    await logger.close();
  }
});
