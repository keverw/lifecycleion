import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// `app`'s `start()` asks for a shutdown and awaits it, then throws or returns; `db`
// holds an interval until it stops. The process exits on its own only once the follow-up pass has stopped `db`.
test('Node and Bun exit once a requesting start has settled', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'requester-follow-up-'));
  try {
    const fixture = join(dir, 'fixture.ts');
    await writeFile(
      fixture,
      `
      import { Logger } from ${JSON.stringify(fileURLToPath(new URL('../logger/index.ts', import.meta.url)))};
      import { LifecycleManager } from ${JSON.stringify(fileURLToPath(new URL('./lifecycle-manager.ts', import.meta.url)))};
      import { BaseComponent } from ${JSON.stringify(fileURLToPath(new URL('./base-component.ts', import.meta.url)))};

      const logger = new Logger({ sinks: [], callProcessExit: false });
      const manager = new LifecycleManager({ logger, shutdownWarningTimeoutMS: -1 });
      class Db extends BaseComponent {
        private timer: ReturnType<typeof setInterval> | undefined;
        start() { this.timer = setInterval(() => {}, 1000); }
        stop() { clearInterval(this.timer); }
      }
      const mode = process.argv[2];
      class App extends BaseComponent {
        async start() {
          await this.lifecycle.stopAllComponents();
          if (mode === 'throws') {
            throw new Error('bad config');
          }
        }
        stop() {}
      }
      await manager.registerComponent(new Db(logger, { name: 'db' }));
      await manager.registerComponent(new App(logger, { name: 'app', dependencies: ['db'] }));
      await manager.startAllComponents();
    `,
    );
    const build = await Bun.build({ entrypoints: [fixture], target: 'node' });
    expect(build.success).toBe(true);
    const bundle = join(dir, 'fixture.mjs');
    await writeFile(bundle, await build.outputs[0].text());
    for (const runtime of ['node', process.execPath]) {
      for (const mode of ['throws', 'returns']) {
        const result = spawnSync(runtime, [bundle, mode], {
          encoding: 'utf8',
          timeout: 10_000,
        });
        expect(result.error, `${runtime}: ${mode}`).toBeUndefined();
        expect(result.status, `${runtime}: ${mode}\n${result.stderr}`).toBe(0);
      }
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 30_000);
