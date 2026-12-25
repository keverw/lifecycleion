import { expect, test } from 'bun:test';
import { LifecycleManager } from './lifecycle-manager';
import type {
  ComponentOperationResult,
  HealthCheckResult,
  StartupResult,
} from './types';
import { claimReports, Plain, setup } from './test-helpers';

// The manager calls its own overridable public methods - a restart calls
// `stopComponent()`, `checkAllHealth()` calls `checkComponentHealth()` - and adopts what
// they answer as it adopts every caller-supplied promise: a native promise carrying its
// own no-op `then` still settles the call rather than hang it.

class Subclassed<T> extends Promise<T> {}

/**
 * `answer` as a native promise of a subclass whose own `then` does nothing: a plain
 * `await` resolves a subclass through that `then`, and hangs.
 */
function withNoOpThen<T>(answer: Promise<T>): Promise<T> {
  const subclassed = new Subclassed<T>((resolve, reject) => {
    answer.then(resolve, reject);
  });
  void Object.defineProperty(subclassed, 'then', { value: () => {} });
  return subclassed;
}

test('a restart adopts a stopComponent() override answer with its own no-op then', async () => {
  class Overriding extends LifecycleManager {
    public override stopComponent(
      ...args: Parameters<LifecycleManager['stopComponent']>
    ): Promise<ComponentOperationResult> {
      return withNoOpThen(super.stopComponent(...args));
    }
  }
  const { logger } = setup();
  const manager = new Overriding({ logger, shutdownWarningTimeoutMS: -1 });
  await manager.registerComponent(new Plain(logger, 'a'));
  await manager.startComponent('a');

  try {
    const result = await Promise.race([
      manager.restartComponent('a'),
      new Promise<'hung'>((resolve) => setTimeout(() => resolve('hung'), 1000)),
    ]);
    expect(result).not.toBe('hung');
    expect((result as ComponentOperationResult).success).toBe(true);
  } finally {
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('checkAllHealth() adopts a checkComponentHealth() override answer with its own no-op then', async () => {
  class Overriding extends LifecycleManager {
    public override checkComponentHealth(
      name: string,
    ): Promise<HealthCheckResult> {
      return withNoOpThen(super.checkComponentHealth(name));
    }
  }
  const { logger } = setup();
  const manager = new Overriding({ logger, shutdownWarningTimeoutMS: -1 });
  await manager.registerComponent(new Plain(logger, 'a'));
  await manager.startComponent('a');

  try {
    const report = await Promise.race([
      manager.checkAllHealth(),
      new Promise<'hung'>((resolve) => setTimeout(() => resolve('hung'), 1000)),
    ]);
    expect(report).not.toBe('hung');
  } finally {
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a restart whose startAllComponents() override answers a result with a throwing success getter answers a crashed startup', async () => {
  class Overriding extends LifecycleManager {
    public override async startAllComponents(
      ...args: Parameters<LifecycleManager['startAllComponents']>
    ): Promise<StartupResult> {
      const result = await super.startAllComponents(...args);
      return Object.defineProperty({ ...result }, 'success', {
        get: (): never => {
          throw new Error('success exploded');
        },
      });
    }
  }
  const { logger } = setup();
  const manager = new Overriding({ logger, shutdownWarningTimeoutMS: -1 });
  await manager.registerComponent(new Plain(logger, 'a'));
  await manager.startComponent('a');

  // The crash is reported on the global channel; claimed so it is asserted, not printed.
  const { reports, release } = claimReports();
  try {
    const result = await manager.restartAllComponents();
    expect(result.success).toBe(false);
    expect(result.startupResult.success).toBe(false);
    expect(result.shutdownResult.success).toBe(true);
    expect(reports.length).toBeGreaterThan(0);
  } finally {
    release();
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('checkAllHealth() does not resolve a checkComponentHealth() override result a second time', async () => {
  let thenReads = 0;
  class Overriding extends LifecycleManager {
    public override checkComponentHealth(
      name: string,
    ): Promise<HealthCheckResult> {
      return super.checkComponentHealth(name).then((result) =>
        Object.defineProperty({ ...result }, 'then', {
          get: (): undefined => {
            thenReads++;
            return undefined;
          },
        }),
      );
    }
  }
  const { logger } = setup();
  const manager = new Overriding({ logger, shutdownWarningTimeoutMS: -1 });
  await manager.registerComponent(new Plain(logger, 'a'));
  await manager.startComponent('a');

  try {
    const report = await manager.checkAllHealth();
    expect(report.healthy).toBe(true);
    // Once, by the override's own promise as it fulfilled; never by the manager.
    expect(thenReads).toBe(1);
  } finally {
    await manager.stopAllComponents();
    await logger.close();
  }
});
