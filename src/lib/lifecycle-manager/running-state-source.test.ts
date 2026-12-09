import { expect, test } from 'bun:test';
import { Logger } from '../logger';
import { ArraySink } from '../logger/sinks/array';
import { LifecycleManager } from './lifecycle-manager';
import { Plain } from './test-helpers';

// What to stop and whether a component may be unregistered are decided from the
// manager's own record of what is running, not from an overridable method. The override
// is still called, in its usual place.

class HidesAPI extends LifecycleManager {
  public isHiding = false;

  public override isComponentRunning(name: string): boolean {
    if (this.isHiding && name === 'api') {
      return false;
    }
    return super.isComponentRunning(name);
  }
}

function setupHiding(): { logger: Logger; manager: HidesAPI } {
  const logger = new Logger({
    sinks: [new ArraySink()],
    callProcessExit: false,
  });
  return {
    logger,
    manager: new HidesAPI({ logger, shutdownWarningTimeoutMS: -1 }),
  };
}

test('a shutdown stops a running component an isComponentRunning() override hides', async () => {
  const { logger, manager } = setupHiding();
  const api = new Plain(logger, 'api');
  let stops = 0;
  api.stop = () => {
    stops++;
    return Promise.resolve();
  };
  await manager.registerComponent(api);
  await manager.startComponent('api');
  manager.isHiding = true;
  try {
    const result = await manager.stopAllComponents();
    expect(stops).toBe(1);
    expect(result.stoppedComponents).toEqual(['api']);
    expect(manager.getComponentStatus('api')?.state).toBe('stopped');
  } finally {
    manager.isHiding = false;
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('unregister stops a running component an isComponentRunning() override hides before removing it', async () => {
  const { logger, manager } = setupHiding();
  const api = new Plain(logger, 'api');
  let stops = 0;
  api.stop = () => {
    stops++;
    return Promise.resolve();
  };
  await manager.registerComponent(api);
  await manager.startComponent('api');
  manager.isHiding = true;
  try {
    const result = await manager.unregisterComponent('api');
    expect(stops).toBe(1);
    expect(result.success).toBe(true);
    expect(result.wasStopped).toBe(true);
  } finally {
    manager.isHiding = false;
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('unregister with stopIfRunning: false refuses a running component an override hides', async () => {
  const { logger, manager } = setupHiding();
  const api = new Plain(logger, 'api');
  await manager.registerComponent(api);
  await manager.startComponent('api');
  manager.isHiding = true;
  try {
    const result = await manager.unregisterComponent('api', {
      stopIfRunning: false,
    });
    expect(result.success).toBe(false);
    expect(result.code).toBe('component_running');
    expect(manager.getComponentNames()).toEqual(['api']);
  } finally {
    manager.isHiding = false;
    await manager.stopAllComponents();
    await logger.close();
  }
});

class ClaimsRunning extends LifecycleManager {
  public override isComponentRunning(): boolean {
    return true;
  }
}

function setupClaiming(): { logger: Logger; manager: ClaimsRunning } {
  const logger = new Logger({
    sinks: [new ArraySink()],
    callProcessExit: false,
  });
  return {
    logger,
    manager: new ClaimsRunning({ logger, shutdownWarningTimeoutMS: -1 }),
  };
}

test('unregister removes a never-started component an override claims is running', async () => {
  const { logger, manager } = setupClaiming();
  await manager.registerComponent(new Plain(logger, 'api'));
  try {
    const result = await manager.unregisterComponent('api', {
      stopIfRunning: false,
    });
    expect(result.success).toBe(true);
  } finally {
    await logger.close();
  }
});

test('a stall retry runs the force hook even when an override claims the component is running', async () => {
  const { logger, manager } = setupClaiming();
  const api = new Plain(logger, 'api');
  let isForceWorking = false;
  api.stop = () => Promise.reject(new Error('stop failed'));
  api.onShutdownForce = () => {
    api.forceCalls++;
    if (!isForceWorking) {
      throw new Error('force failed');
    }
  };
  await manager.registerComponent(api);
  await manager.startComponent('api');
  try {
    await manager.stopAllComponents();
    expect(manager.getComponentStatus('api')?.state).toBe('stalled');
    isForceWorking = true;
    const forceCallsBefore = api.forceCalls;
    await manager.stopAllComponents({ retryStalled: true });
    expect(api.forceCalls).toBe(forceCallsBefore + 1);
    expect(manager.getComponentStatus('api')?.state).toBe('stopped');
  } finally {
    await logger.close();
  }
});
