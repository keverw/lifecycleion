import { expect, test } from 'bun:test';
import { Logger } from '../logger';
import { ArraySink } from '../logger/sinks/array';
import { LifecycleManager } from './lifecycle-manager';
import { Plain } from './test-helpers';
import type { ComponentOperationResult, StopComponentOptions } from './types';

// Unregister's stop goes through the public stopComponent(), so an override runs. An
// override that awaits before handing the call on must not stop a replacement that took
// the name meanwhile.

class AwaitsBeforeStop extends LifecycleManager {
  public beforeForward: (() => Promise<void>) | undefined;

  public override async stopComponent(
    name: string,
    options?: StopComponentOptions,
  ): Promise<ComponentOperationResult> {
    const hook = this.beforeForward;
    this.beforeForward = undefined;
    if (hook) {
      await hook();
    }
    return await super.stopComponent(name, options);
  }
}

test("unregister's stop does not stop a replacement registered while an override awaited", async () => {
  const logger = new Logger({
    sinks: [new ArraySink()],
    callProcessExit: false,
  });
  const manager = new AwaitsBeforeStop({
    logger,
    shutdownWarningTimeoutMS: -1,
  });
  const original = new Plain(logger, 'api');
  const replacement = new Plain(logger, 'api');
  let replacementStops = 0;
  replacement.stop = () => {
    replacementStops++;
    return Promise.resolve();
  };
  await manager.registerComponent(original);
  await manager.startComponent('api');
  manager.beforeForward = async () => {
    await manager.stopComponent('api');
    await manager.unregisterComponent('api');
    await manager.registerComponent(replacement);
    await manager.startComponent('api');
  };
  try {
    const result = await manager.unregisterComponent('api');
    expect(result.success).toBe(false);
    expect(replacementStops).toBe(0);
    expect(manager.getComponentStatus('api')?.state).toBe('running');
  } finally {
    await manager.stopAllComponents();
    await logger.close();
  }
});
