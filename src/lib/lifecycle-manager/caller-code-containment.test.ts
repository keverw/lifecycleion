import { expect, test } from 'bun:test';
import { Logger } from '../logger';
import { ArraySink } from '../logger/sinks/array';
import { DependencyCycleError } from './errors';
import { LifecycleManager } from './lifecycle-manager';
import { coreOf, Plain, setup } from './test-helpers';
import type { ShutdownResult } from './types';

function captureReports(): { reports: unknown[]; stop: () => void } {
  const reports: unknown[] = [];
  const onError = (event: Event): void => {
    event.preventDefault();
    reports.push((event as ErrorEvent).error);
  };
  globalThis.addEventListener('error', onError);
  return {
    reports,
    stop: () => globalThis.removeEventListener('error', onError),
  };
}

test('a shutdown-completed listener that edits its lists does not change the result', async () => {
  const { logger, manager } = setup();
  await manager.registerComponent(new Plain(logger, 'a'));
  await manager.registerComponent(new Plain(logger, 'b'));
  await manager.startAllComponents();
  manager.once('lifecycle-manager:shutdown-completed', (event: unknown) => {
    (event as ShutdownResult).stoppedComponents.length = 0;
  });
  try {
    const result = await manager.stopAllComponents();
    expect(result.stoppedComponents).toEqual(['b', 'a']);
    expect(manager.getLastShutdownResult()?.stoppedComponents).toEqual([
      'b',
      'a',
    ]);
  } finally {
    await logger.close();
  }
});

test('a hole in a componentNames list does not read an entry from its prototype', async () => {
  const { logger, manager } = setup();
  const received: string[] = [];
  for (const name of ['a', 'b']) {
    const component = new Plain(logger, name);
    Object.assign(component, {
      onMessage: () => {
        received.push(name);
      },
    });
    await manager.registerComponent(component);
    await manager.startComponent(name);
  }
  const prototype: unknown[] = Object.create(Array.prototype) as unknown[];
  Object.defineProperty(prototype, 0, { value: 'b' });
  const componentNames: string[] = [];
  componentNames.length = 1;
  Object.setPrototypeOf(componentNames, prototype);
  try {
    await manager.broadcastMessage('hi', { componentNames });
    expect(received).toEqual([]);
  } finally {
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a DependencyCycleError thrown by component code is a crash, not a cycle in this registry', async () => {
  const { logger, manager } = setup();
  const component = new Plain(logger, 'a');
  component.getDependencies = () => {
    throw new DependencyCycleError({ cycle: ['x', 'y', 'x'] });
  };
  const capture = captureReports();
  try {
    const result = await manager.registerComponent(component);
    expect(result.success).toBe(false);
    expect(result.code).toBe('operation_crashed');
    expect(capture.reports.length).toBeGreaterThan(0);
  } finally {
    capture.stop();
    await logger.close();
  }
});

test('a rejection from an async emit() override is reported, not left unhandled', async () => {
  const logger = new Logger({
    sinks: [new ArraySink()],
    callProcessExit: false,
  });
  const manager = new LifecycleManager({
    logger,
    shutdownWarningTimeoutMS: -1,
  });
  // An `async emit()` override, as TypeScript allows against its `void` return.
  Object.defineProperty(manager, 'emit', {
    value: () => Promise.reject(new Error('emit failed')),
  });
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => {
    unhandled.push(reason);
  };
  process.on('unhandledRejection', onUnhandled);
  const capture = captureReports();
  try {
    await manager.registerComponent(new Plain(logger, 'a'));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(unhandled).toEqual([]);
    expect(
      capture.reports.some(
        (report) =>
          report instanceof Error &&
          report.cause instanceof Error &&
          report.cause.message === 'emit failed',
      ),
    ).toBe(true);
  } finally {
    capture.stop();
    process.off('unhandledRejection', onUnhandled);
    await logger.close();
  }
});

class OwnThenStopAll extends LifecycleManager {
  public override stopAllComponents(
    ...args: Parameters<LifecycleManager['stopAllComponents']>
  ): ReturnType<LifecycleManager['stopAllComponents']> {
    const pending = super.stopAllComponents(...args);
    // The pass itself is awaited by nobody here; its outcome is not what is tested.
    pending.catch(() => undefined);
    // A native promise with a no-op own `then`.
    Reflect.defineProperty(pending, 'then', { value: () => undefined });
    return pending;
  }
}

test("a component's shutdown request is released when an override's promise has a no-op own then", async () => {
  const logger = new Logger({
    sinks: [new ArraySink()],
    callProcessExit: false,
  });
  const manager = new OwnThenStopAll({ logger, shutdownWarningTimeoutMS: -1 });
  const component = new Plain(logger, 'a');
  await manager.registerComponent(component);
  try {
    void (
      component as unknown as {
        lifecycle: { stopAllComponents: () => unknown };
      }
    ).lifecycle.stopAllComponents();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(coreOf(manager).state.requestingComponents.size).toBe(0);
  } finally {
    await logger.close();
  }
});

class RejectsAfterStopAll extends LifecycleManager {
  public override async stopAllComponents(
    ...args: Parameters<LifecycleManager['stopAllComponents']>
  ): Promise<ShutdownResult> {
    await super.stopAllComponents(...args);
    throw new Error('override failed after the pass');
  }
}

test('a lifecycle-handle request fired without awaiting it leaves no unhandled rejection when the override rejects', async () => {
  const logger = new Logger({
    sinks: [new ArraySink()],
    callProcessExit: false,
  });
  const manager = new RejectsAfterStopAll({
    logger,
    shutdownWarningTimeoutMS: -1,
  });
  const component = new Plain(logger, 'a');
  await manager.registerComponent(component);
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => {
    unhandled.push(reason);
  };
  process.on('unhandledRejection', onUnhandled);
  try {
    void (
      component as unknown as {
        lifecycle: { stopAllComponents: () => Promise<unknown> };
      }
    ).lifecycle.stopAllComponents();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(unhandled).toEqual([]);
  } finally {
    process.off('unhandledRejection', onUnhandled);
    await logger.close();
  }
});

class ThrowsFromStopAll extends LifecycleManager {
  public override stopAllComponents(): Promise<ShutdownResult> {
    throw new Error('override threw before returning a promise');
  }
}

test('a lifecycle-handle request answers an override that throws synchronously with a rejection', async () => {
  const logger = new Logger({
    sinks: [new ArraySink()],
    callProcessExit: false,
  });
  const manager = new ThrowsFromStopAll({
    logger,
    shutdownWarningTimeoutMS: -1,
  });
  const component = new Plain(logger, 'a');
  await manager.registerComponent(component);
  const { lifecycle } = component as unknown as {
    lifecycle: { stopAllComponents: () => Promise<unknown> };
  };
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => {
    unhandled.push(reason);
  };
  process.on('unhandledRejection', onUnhandled);
  try {
    let request: Promise<unknown> = Promise.resolve();
    expect(() => {
      request = lifecycle.stopAllComponents();
    }).not.toThrow();
    expect(request).toBeInstanceOf(Promise);
    const failure = await request.then(
      () => undefined,
      (error: unknown) => error,
    );
    expect((failure as Error).message).toBe(
      'override threw before returning a promise',
    );
    // Fired without awaiting it, the rejection is contained.
    void lifecycle.stopAllComponents();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(unhandled).toEqual([]);
  } finally {
    process.off('unhandledRejection', onUnhandled);
    await logger.close();
  }
});
