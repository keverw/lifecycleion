import { heapStats } from 'bun:jsc';
import { expect, test } from 'bun:test';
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
