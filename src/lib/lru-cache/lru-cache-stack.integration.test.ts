import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

test('Node sizes a deeply nested array value on a small call stack', async () => {
  // Each nesting level is two calls, so the depth followed has to leave room for a
  // caller already deep in a stack of a third of Node's default. Read from stdin, as a
  // script run that way starts deeper in its stack than a file does.
  const directory = await mkdtemp(join(tmpdir(), 'lru-cache-stack-'));
  try {
    const build = await Bun.build({
      entrypoints: [fileURLToPath(new URL('./index.ts', import.meta.url))],
      target: 'node',
      format: 'cjs',
    });
    expect(build.success).toBe(true);
    const bundle = join(directory, 'lru-cache.cjs');
    await writeFile(bundle, await build.outputs[0].text());
    const child = spawnSync('node', ['--stack-size=250', '-'], {
      input: `
        const assert = require('node:assert/strict');
        const { LRUCache } = require(${JSON.stringify(bundle)});
        let value = 1;
        for (let level = 0; level < 1200; level++) {
          value = [value];
        }
        const cache = new LRUCache(10, { maxSize: 1e9 });
        cache.set('a', value);
        assert.equal(cache.get('a'), value);
      `,
      encoding: 'utf8',
      timeout: 5000,
    });
    expect(child.error).toBeUndefined();
    expect(child.status, child.stderr).toBe(0);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}, 10_000);
