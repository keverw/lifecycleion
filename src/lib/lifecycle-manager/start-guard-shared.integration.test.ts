import { expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type * as ManagerModule from './lifecycle-manager';

// Each package entry point - ESM and CommonJS alike - carries its own copy of the
// manager's modules. The one-start-at-a-time guard is shared by every copy, so a
// manager from one copy refuses an instance whose start() still runs under another.

test('a manager from another bundled copy refuses an instance whose start() still runs', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'start-guard-'));
  try {
    const entry = fileURLToPath(
      new URL('./lifecycle-manager.ts', import.meta.url),
    );
    const copies: (typeof ManagerModule)[] = [];
    for (const name of ['first', 'second']) {
      const build = await Bun.build({
        entrypoints: [entry],
        outdir: join(directory, name),
        target: 'node',
      });
      expect(build.success).toBe(true);
      copies.push(
        (await import(
          join(directory, name, 'lifecycle-manager.js')
        )) as typeof ManagerModule,
      );
    }
    const { BaseComponent } = await import('./base-component');
    const loggerModule = await import('../logger');
    const { ArraySink } = await import('../logger/sinks/array');
    const logger = new loggerModule.Logger({
      sinks: [new ArraySink()],
      callProcessExit: false,
    });
    const [first, second] = copies;

    let releaseFirst!: () => void;
    let starts = 0;
    class Worker extends BaseComponent {
      public start(): Promise<void> {
        starts++;
        return starts === 1
          ? new Promise<void>((resolve) => {
              releaseFirst = resolve;
            })
          : Promise.resolve();
      }
      public stop(): void {}
    }
    const worker = new Worker(logger, { name: 'worker', startupTimeoutMS: 10 });
    const managerA = new first.LifecycleManager({ logger });
    const managerB = new second.LifecycleManager({ logger });
    try {
      await managerA.registerComponent(worker);
      expect((await managerA.startComponent('worker')).code).toBe(
        'component_startup_timeout',
      );
      expect((await managerA.unregisterComponent('worker')).success).toBe(true);
      expect((await managerB.registerComponent(worker)).code).toBe(
        'component_already_starting',
      );
      expect(starts).toBe(1);
    } finally {
      releaseFirst();
      await managerB.stopAllComponents();
      await logger.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
