import { afterEach, expect, test } from 'bun:test';
import { sharedGlobal, sharedGlobalPerDependencies } from './shared-global';

let keyCount = 0;
const keys: symbol[] = [];

/** A key of the test's own, so nothing leaks into the library's slots or between tests. */
function testKey(): symbol {
  const key = Symbol.for(
    `lifecycleion.sharedGlobal.test.${String(++keyCount)}`,
  );
  keys.push(key);
  return key;
}

function isBox(value: unknown): value is { box: true } {
  return (
    typeof value === 'object' &&
    value !== null &&
    Object.getOwnPropertyDescriptor(value, 'box')?.value === true
  );
}

afterEach(() => {
  for (const key of keys.splice(0)) {
    // Fails quietly for a key a test made non-configurable.
    Reflect.deleteProperty(globalThis, key);
  }
});

test('copies share the value the first one installs', () => {
  const key = testKey();
  const first = sharedGlobal(key, isBox, () => ({ box: true as const }));
  const second = sharedGlobal(key, isBox, () => ({ box: true as const }));

  expect(second).toBe(first);
  expect(Object.getOwnPropertyDescriptor(globalThis, key)?.value).toBe(first);
});

test('a value it refuses is replaced', () => {
  const key = testKey();
  (globalThis as Record<symbol, unknown>)[key] = { box: 'no' };

  const value = sharedGlobal(key, isBox, () => ({ box: true as const }));

  expect(value).toEqual({ box: true });
  expect(Object.getOwnPropertyDescriptor(globalThis, key)?.value).toBe(value);
});

test('an accessor in the slot is never invoked, and is replaced', () => {
  const key = testKey();
  let reads = 0;
  Object.defineProperty(globalThis, key, {
    get: () => {
      reads++;
      return { box: true };
    },
    configurable: true,
  });

  const value = sharedGlobal(key, isBox, () => ({ box: true as const }));

  expect(reads).toBe(0);
  expect(Object.getOwnPropertyDescriptor(globalThis, key)?.value).toBe(value);
});

test('a slot the global refuses leaves the copy a value of its own', () => {
  const key = testKey();
  Object.defineProperty(globalThis, key, { value: 'taken' });

  const first = sharedGlobal(key, isBox, () => ({ box: true as const }));
  const second = sharedGlobal(key, isBox, () => ({ box: true as const }));

  expect(first).toEqual({ box: true });
  expect(second).not.toBe(first);
});

test('per dependencies, copies share a value only when every dependency is the same', () => {
  const key = testKey();
  const parse = (): void => undefined;
  const convert = (): void => undefined;
  const otherConvert = (): void => undefined;
  const create = (): { box: true } => ({ box: true });

  const first = sharedGlobalPerDependencies(
    key,
    [parse, convert],
    isBox,
    create,
  );
  const same = sharedGlobalPerDependencies(
    key,
    [parse, convert],
    isBox,
    create,
  );
  const other = sharedGlobalPerDependencies(
    key,
    [parse, otherConvert],
    isBox,
    create,
  );

  expect(same).toBe(first);
  expect(other).not.toBe(first);
  expect(
    sharedGlobalPerDependencies(key, [parse, otherConvert], isBox, create),
  ).toBe(other);
});

test('per dependencies, a value it refuses at any level is replaced', () => {
  const key = testKey();
  const parse = (): void => undefined;
  const convert = (): void => undefined;
  const create = (): { box: true } => ({ box: true });

  const outer = new WeakMap<object, unknown>([[parse, 'not a map']]);
  Object.defineProperty(globalThis, key, { value: outer, configurable: true });
  const first = sharedGlobalPerDependencies(
    key,
    [parse, convert],
    isBox,
    create,
  );
  expect(isBox(first)).toBe(true);

  (outer.get(parse) as WeakMap<object, unknown>).set(convert, 'not a box');
  const second = sharedGlobalPerDependencies(
    key,
    [parse, convert],
    isBox,
    create,
  );
  expect(second).not.toBe(first);
  expect(isBox(second)).toBe(true);
});
