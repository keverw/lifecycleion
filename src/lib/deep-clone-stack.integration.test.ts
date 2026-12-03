import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Each case on a small stack, under a third of Node's default, so one that recursed past
// what it holds overflows here.
test.each([
  [
    'deep JSON mixing objects and arrays',
    250,
    `
      const depth = 1500;
      const original = JSON.parse('{"a":['.repeat(depth) + '1' + ']}'.repeat(depth));
      const cloned = deepClone(original);

      let node = cloned;
      for (let level = 0; level < depth; level++) {
        node = node.a[0];
      }
      assert.equal(node, 1);
      assert.notEqual(cloned, original);
    `,
  ],
  [
    'objects holding arrays whose arrayKeys entry holds the next',
    250,
    `
      let original = 0;
      for (let level = 0; level < 1500; level++) {
        original = { items: Object.assign([], { meta: original }) };
      }
      let node = deepClone(original, { arrayKeys: ['meta'] });
      for (let level = 0; level < 1500; level++) {
        node = node.items.meta;
      }
      assert.equal(node, 0);
    `,
  ],
  [
    'arrays whose arrayKeys entry holds an object holding the next',
    250,
    `
      let original = 0;
      for (let level = 0; level < 10000; level++) {
        original = Object.assign([], { meta: { value: original } });
      }
      let node = deepClone(original, { arrayKeys: ['meta'] });
      for (let level = 0; level < 10000; level++) {
        node = node.meta.value;
      }
      assert.equal(node, 0);
    `,
  ],
  [
    'match results whose indices.groups holds the next',
    250,
    `
      let original = 0;
      for (let level = 0; level < 1500; level++) {
        const match = /a/d.exec('a');
        match.indices.groups = { inner: original };
        original = match;
      }
      let node = deepClone(original);
      for (let level = 0; level < 1500; level++) {
        node = node.indices.groups.inner;
      }
      assert.equal(node, 0);
    `,
  ],
  [
    "patterns each held in the last one's lastIndex",
    250,
    `
      let original = /a/y;
      for (let level = 0; level < 10000; level++) {
        const pattern = /a/y;
        pattern.lastIndex = original;
        original = pattern;
      }
      let node = deepClone(original);
      for (let level = 0; level < 10000; level++) {
        assert.notEqual(node, node.lastIndex);
        node = node.lastIndex;
      }
      assert.equal(node.lastIndex, 0);
    `,
  ],
  [
    'patterns each holding in lastIndex an object that holds the next',
    250,
    `
      let original = 0;
      for (let level = 0; level < 1500; level++) {
        const pattern = /a/y;
        pattern.lastIndex = { next: original };
        original = pattern;
      }
      let node = deepClone(original);
      for (let level = 0; level < 1500; level++) {
        node = node.lastIndex.next;
      }
      assert.equal(node, 0);
    `,
  ],
  [
    'objects each held as a Map value holding the next',
    250,
    `
      let original = 0;
      for (let level = 0; level < 1500; level++) {
        original = { map: new Map([['next', original]]) };
      }
      let node = deepClone(original);
      for (let level = 0; level < 1500; level++) {
        node = node.map.get('next');
      }
      assert.equal(node, 0);
    `,
  ],
  [
    'objects each held in a Set holding the next',
    250,
    `
      let original = 0;
      for (let level = 0; level < 1500; level++) {
        original = { set: new Set([original]) };
      }
      let node = deepClone(original);
      for (let level = 0; level < 1500; level++) {
        node = [...node.set][0];
      }
      assert.equal(node, 0);
    `,
  ],
  [
    'objects each held as an error cause holding the next',
    250,
    `
      let original = 0;
      for (let level = 0; level < 1500; level++) {
        original = { error: new Error('x', { cause: original }) };
      }
      let node = deepClone(original);
      for (let level = 0; level < 1500; level++) {
        node = node.error.cause;
      }
      assert.equal(node, 0);
    `,
  ],
])(
  'Node clones %s on a small call stack',
  async (_label, stackSize, body) => {
    // An array between each object and the next adds calls of its own between the two, so
    // the depth filled by recursion has to leave room for them: a caller already deep in
    // its stack - here, a stack of a third of Node's default - must not overflow it.
    const directory = await mkdtemp(join(tmpdir(), 'deep-clone-stack-'));
    try {
      const build = await Bun.build({
        entrypoints: [
          fileURLToPath(new URL('./deep-clone.ts', import.meta.url)),
        ],
        target: 'node',
        format: 'cjs',
      });
      expect(build.success).toBe(true);
      await writeFile(
        join(directory, 'deep-clone.cjs'),
        await build.outputs[0].text(),
      );
      // Run from stdin, which starts deeper in the stack than a file does, so less of it
      // is left for the clone.
      const child = spawnSync('node', [`--stack-size=${stackSize}`, '-'], {
        input: `
        const assert = require('node:assert/strict');
        const { deepClone } = require(${JSON.stringify(join(directory, 'deep-clone.cjs'))});
        ${body}
      `,
        encoding: 'utf8',
        timeout: 5000,
      });
      expect(child.error).toBeUndefined();
      expect(child.status, child.stderr).toBe(0);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
  10_000,
);
