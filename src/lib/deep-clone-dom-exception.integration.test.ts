import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// A `DOMException` that keeps its state under an own symbol, as jsdom's does, installed
// before deep-clone loads, in a process of its own so this one's is untouched.
test("a DOMException keeping its state under an own symbol, as jsdom's does, clones whole", () => {
  const modulePath = fileURLToPath(new URL('./deep-clone.ts', import.meta.url));
  const script = `
    const impl = Symbol('impl');
    class FakeDOMException extends Error {
      constructor(message = '', name = 'Error') {
        super();
        this[impl] = { message, name };
      }
    }
    for (const key of ['code', 'name', 'message']) {
      Object.defineProperty(FakeDOMException.prototype, key, {
        configurable: true,
        get() {
          if (!this || !this[impl]) throw new TypeError('Illegal invocation');
          return key === 'code'
            ? (this[impl].name === 'AbortError' ? 20 : 0)
            : this[impl][key];
        },
      });
    }
    globalThis.DOMException = FakeDOMException;
    const { deepClone } = await import(${JSON.stringify(modulePath)});
    const clone = deepClone(new FakeDOMException('stopped', 'AbortError'));
    console.log(JSON.stringify([clone.name, clone.message, clone.code]));
  `;

  const child = spawnSync(process.execPath, ['-e', script], {
    encoding: 'utf8',
  });

  expect(child.stderr).toBe('');
  expect(JSON.parse(child.stdout)).toEqual(['AbortError', 'stopped', 20]);
});
