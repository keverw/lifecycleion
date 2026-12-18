import { expect, test } from 'bun:test';
import { Plain, setup } from './test-helpers';

for (const path of ['startComponent', 'startAllComponents'] as const) {
  test(`a shutdown a component:starting listener begins keeps start() from being called (${path})`, async () => {
    const { logger, manager } = setup();
    const app = new Plain(logger, 'app');
    let startCalls = 0;
    app.start = (): Promise<void> => {
      startCalls++;
      return Promise.resolve();
    };
    const events: string[] = [];
    let shutdown: Promise<unknown> | undefined;
    manager.on('component:starting', () => {
      events.push('starting');
      shutdown ??= manager.stopAllComponents();
    });
    manager.on('component:start-skipped', (event: unknown) => {
      events.push(`skipped: ${(event as { reason: string }).reason}`);
    });
    manager.on('component:started', () => {
      events.push('started');
    });
    await manager.registerComponent(app);
    try {
      if (path === 'startComponent') {
        const result = await manager.startComponent('app');
        expect(result.code).toBe('shutdown_in_progress');
      } else {
        const result = await manager.startAllComponents();
        expect(result.success).toBe(false);
      }
      await shutdown;
      expect(startCalls).toBe(0);
      expect(events).toEqual(['starting', 'skipped: Shutdown in progress']);
      expect(manager.getComponentStatus('app')?.state).toBe('registered');
    } finally {
      await manager.stopAllComponents();
      await logger.close();
    }
  });
}
