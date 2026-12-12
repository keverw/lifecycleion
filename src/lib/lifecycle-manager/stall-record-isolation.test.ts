import { expect, test } from 'bun:test';
import { Plain, setup } from './test-helpers';
import type { ComponentStallInfo } from './types';

// The manager's stall record is its own: what a listener or caller is handed is a
// copy, so changing it changes nothing the manager reports.

test('changing the stall info a component:stalled listener receives does not change what the manager reports', async () => {
  const { logger, manager } = setup();
  const a = new Plain(logger, 'a');
  a.stop = (): Promise<void> => Promise.reject(new Error('stuck'));
  Object.assign(a, {
    onShutdownForce: (): Promise<void> => Promise.reject(new Error('stuck')),
  });
  await manager.registerComponent(a);
  await manager.startComponent('a');
  manager.on(
    'component:stalled',
    ({ stallInfo }: { stallInfo: ComponentStallInfo }) => {
      stallInfo.name = 'changed';
      stallInfo.reason = 'timeout';
    },
  );
  try {
    const result = await manager.stopAllComponents();
    expect(result.stalledComponents.map((stall) => stall.name)).toEqual(['a']);
    expect(result.stalledComponents[0]?.reason).not.toBe('timeout');
    expect(result.stoppedComponents).not.toContain('changed');
    const status = manager.getComponentStatus('a');
    expect(status?.stallInfo?.name).toBe('a');
    expect(status?.stallInfo?.reason).not.toBe('timeout');

    // Nor does changing what a status read or a stall listing hands back.
    if (status?.stallInfo) {
      status.stallInfo.name = 'changed';
    }
    const [listed] = manager.getStalledComponents();
    expect(listed?.name).toBe('a');
    if (listed) {
      listed.reason = 'timeout';
    }
    expect(manager.getComponentStatus('a')?.stallInfo?.reason).not.toBe(
      'timeout',
    );
  } finally {
    await logger.close();
  }
});
