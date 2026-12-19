import { expect, test } from 'bun:test';
import { Logger } from '../logger';
import { ArraySink } from '../logger/sinks/array';
import { LifecycleManager } from './lifecycle-manager';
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

function optionalStopLogs(sink: ArraySink): string[] {
  return sink.logs
    .map((entry) => entry.template)
    .filter((template) =>
      template.startsWith('Optional component stopped unexpectedly'),
    );
}

test('a bulk startup a shutdown interrupts reports the optional component still starting that stopped unexpectedly', async () => {
  const sink = new ArraySink();
  const logger = new Logger({ sinks: [sink], callProcessExit: false });
  const manager = new LifecycleManager({
    logger,
    shutdownWarningTimeoutMS: -1,
  });
  const cache = new Plain(logger, 'cache');
  Object.defineProperty(cache, 'optional', { value: true });
  const gate = deferred();
  cache.start = () => gate.promise;
  await manager.registerComponent(cache);
  const startup = manager.startAllComponents();
  try {
    await new Promise((resolve) => setTimeout(resolve, 5));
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
    expect(optionalStopLogs(sink)).toEqual([
      'Optional component stopped unexpectedly during startup: {{error.message}}',
    ]);
  } finally {
    gate.resolve();
    await logger.close();
  }
});

test('a required start failure still reports an optional component that stopped unexpectedly, and does not roll it back', async () => {
  const sink = new ArraySink();
  const logger = new Logger({ sinks: [sink], callProcessExit: false });
  const manager = new LifecycleManager({
    logger,
    shutdownWarningTimeoutMS: -1,
  });
  const cache = new Plain(logger, 'cache');
  Object.defineProperty(cache, 'optional', { value: true });
  const api = new Plain(logger, 'api');
  const gate = deferred();
  api.start = () => gate.promise;
  await manager.registerComponent(cache);
  await manager.registerComponent(api);
  const rolledBack: string[] = [];
  manager.on('component:startup-rollback', (data: { name: string }) => {
    rolledBack.push(data.name);
  });
  const startup = manager.startAllComponents();
  try {
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(manager.isComponentRunning('cache')).toBe(true);
    (
      cache as unknown as { reportUnexpectedStop: () => void }
    ).reportUnexpectedStop();
    gate.reject(new Error('api failed'));
    const result = await startup;
    expect(result.code).toBe('required_component_failed');
    expect(result.failedOptionalComponents.map((entry) => entry.name)).toEqual([
      'cache',
    ]);
    expect(rolledBack).not.toContain('cache');
    expect(optionalStopLogs(sink)).toEqual([
      'Optional component stopped unexpectedly during startup: {{error.message}}',
    ]);
  } finally {
    gate.resolve();
    await logger.close();
  }
});
