import { expect, test } from 'bun:test';
import { coreOf, Plain, setup } from './test-helpers';

test('a log sink that starts a new cycle as the force threshold is reached keeps the old cycle from forcing', async () => {
  let forceCalls = 0;
  const { logger, manager } = setup({
    repeatedShutdownRequestPolicy: {
      forceAfterCount: 2,
      withinMS: 10_000,
      armedAfterFailureMS: 10_000,
      onForceShutdown: () => {
        forceCalls++;
      },
    },
  });
  await manager.registerComponent(new Plain(logger, 'a'));
  // A post-failure window still armed, one request short of the threshold.
  const now = Date.now();
  Object.assign(coreOf(manager).state.repeatedShutdownRequestState, {
    requestCount: 1,
    firstMethod: 'SIGINT',
    latestMethod: 'SIGINT',
    firstRequestAt: now,
    latestRequestAt: now,
    repeatedWindowStartedAt: now,
    remainsArmedUntil: now + 10_000,
  });
  let startup: Promise<unknown> | undefined;
  logger.addSink({
    write(entry) {
      if (
        startup === undefined &&
        entry.message.startsWith('Repeated shutdown request threshold reached')
      ) {
        startup = manager.startAllComponents();
      }
    },
  });

  try {
    coreOf(manager).shutdownEscalation.handleShutdownRequest('SIGTERM');
    await startup;
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(startup).toBeDefined();
    expect(forceCalls).toBe(0);
  } finally {
    await manager.stopAllComponents();
    await logger.close();
  }
});
