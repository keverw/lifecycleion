import { heapStats } from 'bun:jsc';
import { expect, test } from 'bun:test';
import { REDACTION_FAILED_MARKER } from './default-redact-function';
import { normalizeAlongRedactPaths } from './redact-normalization';
import { parseRedactPaths } from './redact-paths';

test('many paths into one shared array keep nothing for each slot they revisit', () => {
  const shared = new Array<object>(20_000).fill({ x: { y: 1 } });
  const bag: Record<string, unknown> = {};
  const entries = ['probe.last.x'];
  let objectsAtEnd = 0;
  // Reached after the arrays, since the walk takes the containers of the bag last to first.
  bag.probe = {
    get last() {
      Bun.gc(true);
      objectsAtEnd = heapStats().objectCount;
      return {};
    },
  };
  for (let index = 0; index < 20; index++) {
    bag[`list${index}`] = shared;
    entries.push(`list${index}[*].x`);
  }
  Bun.gc(true);
  const before = heapStats().objectCount;
  normalizeAlongRedactPaths(
    bag,
    parseRedactPaths(entries) ?? [],
    new WeakMap(),
    () => {},
  );
  // The one copy of the array has a getter for each of its 20,000 slots. The other 380,000
  // visits must not leave anything behind.
  expect(objectsAtEnd).toBeGreaterThan(before);
  expect(objectsAtEnd - before).toBeLessThan(200_000);
});

/** Normalize `items` along `entries` with room for `maxContainers` of them. */
function normalize(
  items: unknown[],
  entries: string[],
  maxContainers: number,
): { bag: { items: unknown }; failures: string[] } {
  const bag = { items };
  const failures: string[] = [];
  normalizeAlongRedactPaths(
    bag,
    parseRedactPaths(entries) ?? [],
    new WeakMap(),
    (error) => {
      failures.push((error as Error).message);
    },
    undefined,
    maxContainers,
  );
  return { bag, failures };
}

// The `items` array takes one of the containers.
test('a value that needs exactly the budget is not withheld', () => {
  const items = Array.from({ length: 9 }, () => ({ x: 1 }));
  const { bag, failures } = normalize(items, ['items[*].x.y'], 10);
  expect(bag.items).toEqual(items);
  expect(failures).toEqual([]);
});

test('one container more stops, reports and withholds', () => {
  const items = Array.from({ length: 10 }, () => ({ x: 1 }));
  const { bag, failures } = normalize(items, ['items[*].x.y'], 10);
  expect(bag.items).toBe(REDACTION_FAILED_MARKER);
  expect(failures).toHaveLength(1);
  expect(failures[0]).toContain('stopped after 10 containers');
});

test('an object held in two slots is withheld in both when the budget runs out', () => {
  const shared = { inner: { password: 'hunter2secret' } };
  const big = Array.from({ length: 10 }, () => ({ a: {} }));
  // The walk takes the last slot first, so it runs out in `big` with `shared` waiting.
  const { bag, failures } = normalize(
    [shared, shared, { big }],
    ['items[*].inner.password', 'items[*].big[*].a.b'],
    10,
  );
  expect(failures).toHaveLength(1);
  const items = bag.items as unknown[];
  expect(items[0]).toBe(REDACTION_FAILED_MARKER);
  expect(items[1]).toBe(REDACTION_FAILED_MARKER);
});
