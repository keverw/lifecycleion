import { test, expect, describe, beforeEach, mock } from 'bun:test';
import { runInNewContext } from 'node:vm';
import {
  LRUCache,
  type LRUCacheChangeEvent,
  type LRUCacheChangeReason,
} from '.';

function getFirstReportedError(
  errorHandler: ReturnType<typeof mock>,
): ErrorEvent {
  const [errorEvent] = errorHandler.mock.calls.at(0) ?? [];
  expect(errorEvent).toBeDefined();
  return errorEvent as ErrorEvent;
}

describe('LRUCache', () => {
  describe('Basic operations', () => {
    let cache: LRUCache<string, string>;

    beforeEach(() => {
      cache = new LRUCache<string, string>(3);
    });

    test('should store and retrieve values', () => {
      cache.set('key1', 'value1');
      expect(cache.get('key1')).toBe('value1');
    });

    test('should return undefined for non-existent keys', () => {
      expect(cache.get('nonexistent')).toBeUndefined();
    });

    test('should update existing keys', () => {
      cache.set('key1', 'value1');
      cache.set('key1', 'updated');
      expect(cache.get('key1')).toBe('updated');
    });

    test('should track size correctly', () => {
      expect(cache.size).toBe(0);
      cache.set('key1', 'value1');
      expect(cache.size).toBe(1);
      cache.set('key2', 'value2');
      expect(cache.size).toBe(2);
    });

    test('should clear all entries', () => {
      cache.set('key1', 'value1');
      cache.set('key2', 'value2');
      cache.clear();
      expect(cache.size).toBe(0);
      expect(cache.get('key1')).toBeUndefined();
    });

    test('should check if keys exist with has()', () => {
      cache.set('key1', 'value1');
      cache.set('key2', 'value2');

      expect(cache.has('key1')).toBe(true);
      expect(cache.has('key2')).toBe(true);
      expect(cache.has('nonexistent')).toBe(false);
    });

    test('should delete specific entries', () => {
      cache.set('key1', 'value1');
      cache.set('key2', 'value2');
      cache.set('key3', 'value3');

      expect(cache.size).toBe(3);

      // Delete an existing key
      const wasDeleted = cache.delete('key2');
      expect(wasDeleted).toBe(true);
      expect(cache.size).toBe(2);
      expect(cache.has('key2')).toBe(false);
      expect(cache.get('key1')).toBe('value1');
      expect(cache.get('key3')).toBe('value3');

      // Try to delete a non-existent key
      const wasFound = cache.delete('nonexistent');
      expect(wasFound).toBe(false);
      expect(cache.size).toBe(2);
    });

    test('should update byte size when deleting entries', () => {
      const cache = new LRUCache<string, string>(10, { maxSize: 1000 });

      cache.set('key1', 'a'.repeat(10));
      cache.set('key2', 'b'.repeat(20));

      const initialSize = cache.byteSize;
      expect(initialSize).toBeGreaterThan(0);

      // Delete one entry
      cache.delete('key1');

      // Byte size should decrease
      expect(cache.byteSize).toBeLessThan(initialSize);
      expect(cache.byteSize).toBeGreaterThan(0);

      // Delete the last entry
      cache.delete('key2');
      expect(cache.byteSize).toBe(0);
    });
  });

  describe('LRU eviction', () => {
    test('should evict least recently used items when max entries is reached', () => {
      const cache = new LRUCache<string, string>(3);

      cache.set('key1', 'value1');
      cache.set('key2', 'value2');
      cache.set('key3', 'value3');

      // All keys should be present
      expect(cache.get('key1')).toBe('value1');
      expect(cache.get('key2')).toBe('value2');
      expect(cache.get('key3')).toBe('value3');

      // Access key1 to make it most recently used
      cache.get('key1');

      // Add a new key, which should evict key2 (least recently used)
      cache.set('key4', 'value4');

      expect(cache.get('key1')).toBe('value1'); // Still present (was accessed)
      expect(cache.get('key2')).toBeUndefined(); // Evicted (least recently used)
      expect(cache.get('key3')).toBe('value3'); // Still present
      expect(cache.get('key4')).toBe('value4'); // Newly added
    });
  });

  describe('TTL expiration', () => {
    test("a get() whose periodic cleanup runs as the clock passes the entry's expiry returns it and does not expire it", () => {
      const originalNow = Date.now;

      try {
        Date.now = () => 1000;
        const events: string[] = [];
        const cache = new LRUCache<string, string>(10, {
          defaultTtl: 120_000,
          onChange: (event) => {
            events.push(`${event.reason}:${String(event.key)}`);
          },
        });
        cache.set('a', 'A');

        // The first read is the entry's expiry, which it is not past; every later one is a
        // millisecond on. The periodic cleanup is due.
        let reads = 0;
        Date.now = () => (++reads === 1 ? 121_000 : 121_001);

        expect(cache.get('a')).toBe('A');
        expect(events).toEqual(['set:a']);
      } finally {
        Date.now = originalNow;
      }
    });

    test("the periodic cleanup a get() starts runs through cleanupExpired(), a subclass's override included", () => {
      const originalNow = Date.now;

      try {
        Date.now = () => 1000;
        let sweeps = 0;
        class CountingCache extends LRUCache<string, string> {
          public override cleanupExpired(): number {
            sweeps++;
            return super.cleanupExpired();
          }
        }
        const cache = new CountingCache(10);
        cache.set('short', 'S', 1_000);
        cache.set('long', 'L', 600_000);
        // `set` resets the cleanup timer, and runs none of its own through the method.
        sweeps = 0;

        Date.now = () => 120_000;
        expect(cache.get('long')).toBe('L');
        expect(sweeps).toBe(1);
        expect(cache.size).toBe(1);
      } finally {
        Date.now = originalNow;
      }
    });

    test('a cleanupExpired() override that reads the cache does not start the periodic cleanup again', () => {
      const originalNow = Date.now;

      try {
        Date.now = () => 1000;
        let sweeps = 0;
        class ReadingCache extends LRUCache<string, string> {
          public override cleanupExpired(): number {
            sweeps++;
            // Capped, so a cleanup that starts itself again ends rather than overflowing.
            if (sweeps < 50) {
              this.get('long');
            }
            return super.cleanupExpired();
          }
        }
        const cache = new ReadingCache(10);
        cache.set('short', 'S', 1_000);
        cache.set('long', 'L', 600_000);

        Date.now = () => 120_000;
        expect(cache.get('long')).toBe('L');
        expect(sweeps).toBe(1);
        expect(cache.size).toBe(1);
      } finally {
        Date.now = originalNow;
      }
    });

    test('the expiry heap rebuilt from its live nodes still reclaims entries soonest first', () => {
      const originalNow = Date.now;
      let currentTime = 1000;

      try {
        Date.now = () => currentTime;
        const expired: string[] = [];
        const cache = new LRUCache<string, number>(1000, {
          onChange: (event) => {
            if (event.reason === 'expired') {
              expired.push(String(event.key));
            }
          },
        });
        const ttlOf = (index: number): number => ((index * 37) % 200) + 1;

        // Expiries out of the order they are set in, then most of them deleted, so the
        // heap is rebuilt from what is left as the deletes go.
        for (let index = 0; index < 200; index++) {
          cache.set(`key${index}`, index, ttlOf(index));
        }

        for (let index = 0; index < 200; index++) {
          if (index % 10 !== 0) {
            cache.delete(`key${index}`);
          }
        }

        const { expiryHeap } = cache as unknown as { expiryHeap: unknown[] };
        expect(expiryHeap.length).toBeLessThan(200);

        // A write once each live entry is past its expiry reclaims it, and only it.
        const live = Array.from({ length: 20 }, (_, n) => n * 10).sort(
          (a, b) => ttlOf(a) - ttlOf(b),
        );

        for (const index of live) {
          currentTime = 1001 + ttlOf(index);
          cache.set('write', 0, 100_000);
          expect(expired).toEqual([`key${index}`]);
          expired.length = 0;
        }
      } finally {
        Date.now = originalNow;
      }
    });

    test('a write reclaims expired entries without scanning the live ones, under steady writes too', () => {
      const originalNow = Date.now;
      let currentTime = 1000;

      try {
        Date.now = () => currentTime;
        const cache = new LRUCache<string, string>(100_000, {
          defaultTtl: 1000,
        });
        const internal = cache as unknown as {
          map: Map<string, unknown>;
        };
        const entries = internal.map.entries.bind(internal.map);
        let scans = 0;
        internal.map.entries = () => {
          scans++;
          return entries();
        };

        cache.set('short', 'value', 10);
        currentTime += 11;
        cache.set('after', 'value');

        expect(cache.has('short')).toBe(false);

        // Ten writes a millisecond for three seconds: an entry expires every millisecond
        // once the first second has passed, each reclaimed by a later write.
        for (let tick = 0; tick < 3000; tick++) {
          currentTime++;

          for (let index = 0; index < 10; index++) {
            cache.set(`key${tick}-${index}`, 'value');
          }
        }

        expect(scans).toBe(0);
        // The last second's writes and the one at its edge, which is still live: an entry
        // expires once past its time, not at it.
        expect(cache.size).toBe(10_010);
        expect(cache.has('key1999-0')).toBe(true);
        expect(cache.has('key1998-9')).toBe(false);
      } finally {
        Date.now = originalNow;
      }
    });

    test('cleanupExpired() and the periodic cleanup a read starts remove the expired entries without scanning the live ones', () => {
      const originalNow = Date.now;
      let currentTime = 1000;

      try {
        Date.now = () => currentTime;
        const cache = new LRUCache<string, string>(10_000);
        const internal = cache as unknown as {
          map: Map<string, unknown>;
        };
        const entries = internal.map.entries.bind(internal.map);
        let scans = 0;
        internal.map.entries = () => {
          scans++;
          return entries();
        };

        for (let index = 0; index < 5000; index++) {
          cache.set(`live${index}`, 'value');
        }

        cache.set('a', 'value', 10);
        cache.set('b', 'value', 10);
        cache.set('c', 'value', 10);
        currentTime += 11;

        expect(cache.cleanupExpired()).toBe(3);
        expect(cache.size).toBe(5000);

        cache.set('d', 'value', 10);
        // Past the cleanup interval: the next read cleans up, 'd' with it.
        currentTime += 61_000;
        expect(cache.get('live0')).toBe('value');
        expect(cache.size).toBe(5000);
        expect(scans).toBe(0);
      } finally {
        Date.now = originalNow;
      }
    });

    test('entries that could expire, removed before they do, do not leave the expiry heap large', () => {
      const cache = new LRUCache<string, number>(100_000, {
        defaultTtl: 24 * 60 * 60 * 1000,
      });

      for (let index = 0; index < 10_000; index++) {
        cache.set(`key${index}`, index);
      }

      for (let index = 0; index < 9990; index++) {
        cache.delete(`key${index}`);
      }

      const { expiryHeap } = cache as unknown as { expiryHeap: unknown[] };
      expect(expiryHeap.length).toBeLessThanOrEqual(2 * 10 + 32);
      expect(cache.get('key9999')).toBe(9999);
    });

    test('an entry overwritten again and again before it expires keeps the expiry heap small', () => {
      const cache = new LRUCache<string, number>(10, { defaultTtl: 60_000 });

      for (let index = 0; index < 10_000; index++) {
        cache.set('same', index);
      }

      const { expiryHeap } = cache as unknown as { expiryHeap: unknown[] };
      expect(expiryHeap.length).toBeLessThanOrEqual(34);
      expect(cache.get('same')).toBe(9999);
    });

    test('a write in a cache holding no entry that can expire scans nothing', () => {
      const cache = new LRUCache<string, string>(1000);
      const internal = cache as unknown as {
        map: Map<string, unknown>;
      };
      const entries = internal.map.entries.bind(internal.map);
      let scans = 0;
      internal.map.entries = () => {
        scans++;
        return entries();
      };

      for (let index = 0; index < 100; index++) {
        cache.set(`key${index}`, 'value');
      }

      expect(scans).toBe(0);
      expect(cache.size).toBe(100);
    });

    test('should support manual cleanup of expired entries', () => {
      const originalNow = Date.now;
      let currentTime = 1000;

      try {
        Date.now = mock(() => currentTime);

        const cache = new LRUCache<string, string>(10, { defaultTtl: 100 });

        cache.set('key1', 'value1');
        cache.set('key2', 'value2', 50);

        currentTime += 75;

        expect(cache.size).toBe(2);
        expect(cache.cleanupExpired()).toBe(1);
        expect(cache.size).toBe(1);
        expect(cache.get('key1')).toBe('value1');
        expect(cache.get('key2')).toBeUndefined();

        currentTime += 50;

        expect(cache.cleanupExpired()).toBe(1);
        expect(cache.size).toBe(0);
        expect(cache.byteSize).toBe(0);
      } finally {
        Date.now = originalNow;
      }
    });

    test('should return false from has() for expired items', () => {
      // Mock Date.now to control time
      const originalNow = Date.now;
      let currentTime = 1000;

      try {
        Date.now = mock(() => currentTime);

        const cache = new LRUCache<string, string>(10, { defaultTtl: 100 });

        cache.set('key1', 'value1');
        expect(cache.has('key1')).toBe(true);

        // Advance time past TTL
        currentTime += 150;

        // Item should be expired
        expect(cache.has('key1')).toBe(false);
        expect(cache.get('key1')).toBeUndefined();
      } finally {
        // Restore original Date.now
        Date.now = originalNow;
      }
    });

    test('should expire items after TTL', () => {
      // Mock Date.now to control time
      const originalNow = Date.now;
      let currentTime = 1000;

      try {
        Date.now = mock(() => currentTime);

        const cache = new LRUCache<string, string>(10, { defaultTtl: 100 });

        cache.set('key1', 'value1');
        expect(cache.get('key1')).toBe('value1');

        // Advance time past TTL
        currentTime += 150;

        // Item should be expired
        expect(cache.get('key1')).toBeUndefined();
      } finally {
        // Restore original Date.now
        Date.now = originalNow;
      }
    });

    test('should respect custom TTL for specific entries', () => {
      // Mock Date.now to control time
      const originalNow = Date.now;
      let currentTime = 1000;

      try {
        Date.now = mock(() => currentTime);

        const cache = new LRUCache<string, string>(10, { defaultTtl: 100 });

        cache.set('key1', 'default ttl');
        cache.set('key2', 'custom ttl', 50); // Shorter TTL

        expect(cache.get('key1')).toBe('default ttl');
        expect(cache.get('key2')).toBe('custom ttl');

        // Advance time past custom TTL but before default TTL
        currentTime += 75;

        expect(cache.get('key1')).toBe('default ttl'); // Still valid
        expect(cache.get('key2')).toBeUndefined(); // Expired (custom TTL)

        // Advance time past default TTL
        currentTime += 50;

        expect(cache.get('key1')).toBeUndefined(); // Now expired
      } finally {
        // Restore original Date.now
        Date.now = originalNow;
      }
    });

    test('should keep an entry valid at the exact expiration boundary', () => {
      const originalNow = Date.now;
      let currentTime = 1000;

      try {
        Date.now = mock(() => currentTime);

        const cache = new LRUCache<string, string>(10, { defaultTtl: 100 });

        cache.set('key1', 'value1');

        currentTime += 100;
        expect(cache.get('key1')).toBe('value1');

        currentTime += 1;
        expect(cache.get('key1')).toBeUndefined();
      } finally {
        Date.now = originalNow;
      }
    });

    test('should not expire when customTtl is 0 even with defaultTtl set', () => {
      // Mock Date.now to control time
      const originalNow = Date.now;
      let currentTime = 1000;

      try {
        Date.now = mock(() => currentTime);

        const cache = new LRUCache<string, string>(10, { defaultTtl: 100 });

        cache.set('key1', 'default ttl');
        cache.set('key2', 'no expiration', 0); // Explicitly set TTL to 0 (no expiration)

        expect(cache.get('key1')).toBe('default ttl');
        expect(cache.get('key2')).toBe('no expiration');

        // Advance time past default TTL
        currentTime += 150;

        expect(cache.get('key1')).toBeUndefined(); // Expired (default TTL)
        expect(cache.get('key2')).toBe('no expiration'); // Should NOT expire

        // Advance time significantly further
        currentTime += 10000;

        expect(cache.get('key2')).toBe('no expiration'); // Still should not expire
      } finally {
        // Restore original Date.now
        Date.now = originalNow;
      }
    });

    test('should allow manual cleanup for custom TTL entries without defaultTtl', () => {
      const originalNow = Date.now;
      let currentTime = 1000;

      try {
        Date.now = mock(() => currentTime);

        const cache = new LRUCache<string, string>(10);

        cache.set('key1', 'value1', 100);
        currentTime += 150;

        expect(cache.size).toBe(1);
        expect(cache.cleanupExpired()).toBe(1);
        expect(cache.size).toBe(0);
      } finally {
        Date.now = originalNow;
      }
    });

    test('should run throttled cleanup on successful get() when only per-entry TTLs are used', () => {
      const originalNow = Date.now;
      let currentTime = 1000;

      try {
        Date.now = mock(() => currentTime);

        const cache = new LRUCache<string, string>(10);

        cache.set('expired', 'value', 100);
        cache.set('live', 'value', 120000);

        currentTime += 150;
        expect(cache.size).toBe(2);

        currentTime += 60 * 1000 + 1;

        expect(cache.get('live')).toBe('value');
        expect(cache.size).toBe(1);
        expect(cache.has('expired')).toBe(false);
      } finally {
        Date.now = originalNow;
      }
    });

    test('should reclaim expired entries before evicting live entries on set()', () => {
      const originalNow = Date.now;
      let currentTime = 1000;

      try {
        Date.now = mock(() => currentTime);

        const cache = new LRUCache<string, string>(2, { defaultTtl: 100 });

        cache.set('expired', 'value');
        cache.set('live', 'value', 1000);

        currentTime += 150;

        cache.set('new', 'value');

        expect(cache.has('expired')).toBe(false);
        expect(cache.get('live')).toBe('value');
        expect(cache.get('new')).toBe('value');
        expect(cache.size).toBe(2);
      } finally {
        Date.now = originalNow;
      }
    });

    test('should reset the throttled cleanup timer even when cleanupExpired removes nothing', () => {
      const originalNow = Date.now;
      let currentTime = 1000;

      try {
        Date.now = mock(() => currentTime);

        const cache = new LRUCache<string, string>(10);

        cache.set('expired', 'value', 100);
        cache.set('live', 'value', 180000);
        cache.set('soonExpired', 'value', 120000);

        currentTime += 150;
        expect(cache.cleanupExpired()).toBe(1);
        expect(cache.size).toBe(2);

        currentTime += 60 * 1000;
        expect(cache.cleanupExpired()).toBe(0);

        currentTime += 60 * 1000;
        expect(cache.get('live')).toBe('value');
        expect(cache.size).toBe(2);

        currentTime += 1;
        expect(cache.get('live')).toBe('value');
        expect(cache.size).toBe(1);
        expect(cache.has('soonExpired')).toBe(false);
      } finally {
        Date.now = originalNow;
      }
    });

    test('should handle replacement and eviction when maxEntries, maxSize, and TTL interact', () => {
      const originalNow = Date.now;
      let currentTime = 1000;

      try {
        Date.now = mock(() => currentTime);

        const cache = new LRUCache<string, string>(2, {
          defaultTtl: 100,
          maxSize: 10,
        });

        cache.set('a', 'aa', 50); // size 4, expires first
        cache.set('b', 'bb'); // size 4
        expect(cache.size).toBe(2);
        expect(cache.byteSize).toBe(8);

        currentTime += 60;

        cache.set('b', 'bbb'); // replace existing entry, size becomes 6
        expect(cache.get('b')).toBe('bbb');
        expect(cache.byteSize).toBe(6);
        expect(cache.size).toBe(1);

        cache.set('c', 'cc'); // size 4, fills cache to maxSize
        expect(cache.size).toBe(2);
        expect(cache.byteSize).toBe(10);

        cache.get('b'); // make b most recently used

        cache.set('d', 'dd'); // exceeds maxEntries and maxSize, should evict c
        expect(cache.get('b')).toBe('bbb');
        expect(cache.get('c')).toBeUndefined();
        expect(cache.get('d')).toBe('dd');
        expect(cache.size).toBe(2);
        expect(cache.byteSize).toBe(10);

        currentTime += 101;

        cache.set('e', 'e'); // cleanup expired b/d before inserting new value
        expect(cache.get('b')).toBeUndefined();
        expect(cache.get('d')).toBeUndefined();
        expect(cache.get('e')).toBe('e');
        expect(cache.size).toBe(1);
        expect(cache.byteSize).toBe(2);
      } finally {
        Date.now = originalNow;
      }
    });
  });

  describe('Change events', () => {
    test('should emit set when adding and updating a key', () => {
      const events: LRUCacheChangeEvent<string, string>[] = [];
      const cache = new LRUCache<string, string>(3, {
        onChange: (event) => {
          events.push(event);
        },
      });

      cache.set('key1', 'value1');
      cache.set('key1', 'value2');

      expect(events).toEqual([
        {
          reason: 'set',
          key: 'key1',
          newValue: 'value1',
        },
        {
          reason: 'set',
          key: 'key1',
          oldValue: 'value1',
          newValue: 'value2',
        },
      ]);
      expect('oldValue' in events[0]).toBe(false);
      expect('oldValue' in events[1]).toBe(true);
      expect(cache.get('key1')).toBe('value2');
    });

    test('should emit delete for manual deletions', () => {
      const events: LRUCacheChangeEvent<string, string>[] = [];
      const cache = new LRUCache<string, string>(3, {
        onChange: (event) => {
          events.push(event);
        },
        onChangeReasons: ['delete'],
      });

      cache.set('key1', 'value1');
      expect(cache.delete('key1')).toBe(true);

      expect(events).toEqual([
        {
          reason: 'delete',
          key: 'key1',
          value: 'value1',
        },
      ]);
    });

    test('should emit clear for each removed entry during clear()', () => {
      const events: LRUCacheChangeEvent<string, string>[] = [];
      const cache = new LRUCache<string, string>(3, {
        onChange: (event) => {
          events.push(event);
        },
        onChangeReasons: ['clear'],
      });

      cache.set('key1', 'value1');
      cache.set('key2', 'value2');
      cache.clear();

      expect(events).toEqual([
        {
          reason: 'clear',
          key: 'key1',
          value: 'value1',
        },
        {
          reason: 'clear',
          key: 'key2',
          value: 'value2',
        },
      ]);
    });

    test('should emit expired when an expired entry is removed during access', () => {
      const originalNow = Date.now;
      let currentTime = 1000;
      const events: LRUCacheChangeEvent<string, string>[] = [];

      try {
        Date.now = mock(() => currentTime);

        const cache = new LRUCache<string, string>(3, {
          defaultTtl: 100,
          onChange: (event) => {
            events.push(event);
          },
          onChangeReasons: ['expired'],
        });

        cache.set('key1', 'value1');
        currentTime += 150;

        expect(cache.get('key1')).toBeUndefined();
        expect(events).toEqual([
          {
            reason: 'expired',
            key: 'key1',
            value: 'value1',
          },
        ]);
      } finally {
        Date.now = originalNow;
      }
    });

    test('should emit evict when a least recently used entry is removed for capacity', () => {
      const events: LRUCacheChangeEvent<string, string>[] = [];
      const cache = new LRUCache<string, string>(2, {
        onChange: (event) => {
          events.push(event);
        },
        onChangeReasons: ['evict'],
      });

      cache.set('key1', 'value1');
      cache.set('key2', 'value2');
      cache.set('key3', 'value3');

      expect(events).toEqual([
        {
          reason: 'evict',
          key: 'key1',
          value: 'value1',
        },
      ]);
      expect(cache.get('key1')).toBeUndefined();
    });

    test('should emit set and clear with distinct payload shapes', () => {
      const setEvents: LRUCacheChangeEvent<string, string>[] = [];
      const clearEvents: LRUCacheChangeEvent<string, string>[] = [];

      const replacingCache = new LRUCache<string, string>(1, {
        onChange: (event) => {
          setEvents.push(event);
        },
      });

      const clearingCache = new LRUCache<string, string>(1, {
        onChange: (event) => {
          clearEvents.push(event);
        },
      });

      // `set` events use the write payload shape.
      replacingCache.set('key1', 'value1');
      replacingCache.set('key1', 'value2');

      // `clear` events use the removal payload shape.
      clearingCache.set('key1', 'value1');
      clearingCache.clear();

      const setEvent = setEvents[0];
      const clearEvent = clearEvents[1];

      // `set` carries write-specific fields.
      expect(setEvent.reason).toBe('set');
      expect('newValue' in setEvent).toBe(true);

      // `clear` carries removal-specific fields.
      expect(clearEvent.reason).toBe('clear');
      expect('value' in clearEvent).toBe(true);
      expect('oldValue' in clearEvent).toBe(false);
      expect('newValue' in clearEvent).toBe(false);
    });

    test('should only emit subscribed change reasons when onChangeReasons is provided', () => {
      const events: LRUCacheChangeEvent<string, string>[] = [];
      const onChangeReasons: LRUCacheChangeReason[] = ['expired', 'set'];
      const originalNow = Date.now;
      let currentTime = 1000;

      try {
        Date.now = mock(() => currentTime);

        const cache = new LRUCache<string, string>(2, {
          defaultTtl: 100,
          onChange: (event) => {
            events.push(event);
          },
          onChangeReasons,
        });

        cache.set('a', 'one');
        cache.set('a', 'two'); // set with overwrite
        cache.set('b', 'three');
        cache.delete('b'); // filtered out
        currentTime += 150;
        cache.get('a'); // expired

        expect(events).toEqual([
          {
            reason: 'set',
            key: 'a',
            newValue: 'one',
          },
          {
            reason: 'set',
            key: 'a',
            oldValue: 'one',
            newValue: 'two',
          },
          {
            reason: 'set',
            key: 'b',
            newValue: 'three',
          },
          {
            reason: 'expired',
            key: 'a',
            value: 'two',
          },
        ]);
      } finally {
        Date.now = originalNow;
      }
    });

    test('should emit skip and avoid storing values that cannot fit maxSize', () => {
      const events: LRUCacheChangeEvent<string, string>[] = [];
      const cache = new LRUCache<string, string>(3, {
        maxSize: 4,
        onChange: (event) => {
          events.push(event);
        },
      });

      cache.set('key1', 'abc'); // size 6, too large for maxSize 4

      expect(cache.get('key1')).toBeUndefined();
      expect(cache.size).toBe(0);
      expect(cache.byteSize).toBe(0);
      expect(events).toEqual([
        {
          reason: 'skip',
          key: 'key1',
          newValue: 'abc',
          cause: 'maxSize',
        },
      ]);
      expect('currentValue' in events[0]).toBe(false);
    });

    test('should emit skip and preserve an existing value when an oversized overwrite is attempted', () => {
      const events: LRUCacheChangeEvent<string, string>[] = [];
      const cache = new LRUCache<string, string>(3, {
        maxSize: 8,
        onChange: (event) => {
          events.push(event);
        },
      });

      cache.set('key1', 'ok');
      cache.set('key1', 'abcde'); // size 10, too large for maxSize 8

      expect(cache.get('key1')).toBe('ok');
      expect(cache.size).toBe(1);
      expect(events).toEqual([
        {
          reason: 'set',
          key: 'key1',
          newValue: 'ok',
        },
        {
          reason: 'skip',
          key: 'key1',
          currentValue: 'ok',
          newValue: 'abcde',
          cause: 'maxSize',
        },
      ]);
      expect('oldValue' in events[0]).toBe(false);
      expect('oldValue' in events[1]).toBe(false);
      expect('currentValue' in events[1]).toBe(true);
    });

    test('should cleanup expired entries before emitting skip for an oversized write', () => {
      const originalNow = Date.now;
      let currentTime = 1000;
      const events: LRUCacheChangeEvent<string, string>[] = [];

      try {
        Date.now = mock(() => currentTime);

        const cache = new LRUCache<string, string>(3, {
          defaultTtl: 100,
          maxSize: 4,
          onChange: (event) => {
            events.push(event);
          },
        });

        cache.set('stale', 'x');
        currentTime += 150;
        cache.set('key1', 'abc'); // size 6, too large for maxSize 4

        expect(cache.size).toBe(0);
        expect(cache.byteSize).toBe(0);
        expect(events).toEqual([
          {
            reason: 'set',
            key: 'stale',
            newValue: 'x',
          },
          {
            reason: 'expired',
            key: 'stale',
            value: 'x',
          },
          {
            reason: 'skip',
            key: 'key1',
            newValue: 'abc',
            cause: 'maxSize',
          },
        ]);
      } finally {
        Date.now = originalNow;
      }
    });

    test('should not include oldValue when rewriting a key whose previous entry already expired', () => {
      const originalNow = Date.now;
      let currentTime = 1000;
      const events: LRUCacheChangeEvent<string, string>[] = [];

      try {
        Date.now = mock(() => currentTime);

        const cache = new LRUCache<string, string>(2, {
          defaultTtl: 100,
          onChange: (event) => {
            events.push(event);
          },
        });

        cache.set('key1', 'old');
        currentTime += 150;
        cache.set('key1', 'new');

        expect(events).toEqual([
          {
            reason: 'set',
            key: 'key1',
            newValue: 'old',
          },
          {
            reason: 'expired',
            key: 'key1',
            value: 'old',
          },
          {
            reason: 'set',
            key: 'key1',
            newValue: 'new',
          },
        ]);
      } finally {
        Date.now = originalNow;
      }
    });

    test('should not include currentValue when skipping an oversized write after the previous entry expired', () => {
      const originalNow = Date.now;
      let currentTime = 1000;
      const events: LRUCacheChangeEvent<string, string>[] = [];

      try {
        Date.now = mock(() => currentTime);

        const cache = new LRUCache<string, string>(2, {
          defaultTtl: 100,
          maxSize: 4,
          onChange: (event) => {
            events.push(event);
          },
        });

        cache.set('key1', 'x');
        currentTime += 150;
        cache.set('key1', 'abc');

        expect(events).toEqual([
          {
            reason: 'set',
            key: 'key1',
            newValue: 'x',
          },
          {
            reason: 'expired',
            key: 'key1',
            value: 'x',
          },
          {
            reason: 'skip',
            key: 'key1',
            newValue: 'abc',
            cause: 'maxSize',
          },
        ]);
        expect('currentValue' in events[2]).toBe(false);
      } finally {
        Date.now = originalNow;
      }
    });

    test('should report synchronous onChange errors without breaking cache operations', () => {
      const errorHandler = mock((event: Event) => event.preventDefault());
      const cache = new LRUCache<string, string>(3, {
        onChange: () => {
          throw new Error('onChange sync failure');
        },
      });

      globalThis.addEventListener('error', errorHandler);

      cache.set('key1', 'value1');

      expect(cache.get('key1')).toBe('value1');
      expect(errorHandler).toHaveBeenCalled();

      const errorEvent = getFirstReportedError(errorHandler);
      expect(errorEvent.error.message).toContain('LRUCache onChange');
      expect((errorEvent.error.cause as Error).message).toBe(
        'onChange sync failure',
      );

      globalThis.removeEventListener('error', errorHandler);
    });

    test('should report async onChange rejections without breaking cache operations', async () => {
      const errorHandler = mock((event: Event) => event.preventDefault());
      const cache = new LRUCache<string, string>(3, {
        onChange: () => Promise.reject(new Error('onChange async failure')),
      });

      globalThis.addEventListener('error', errorHandler);

      cache.set('key1', 'value1');

      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(cache.get('key1')).toBe('value1');
      expect(errorHandler).toHaveBeenCalled();

      const errorEvent = getFirstReportedError(errorHandler);
      expect(errorEvent.error.message).toContain('LRUCache onChange');
      expect((errorEvent.error.cause as Error).message).toBe(
        'onChange async failure',
      );

      globalThis.removeEventListener('error', errorHandler);
    });
  });

  describe('Size-based eviction', () => {
    test('should evict items when max size is reached', () => {
      // Create a cache with max 100 bytes
      const cache = new LRUCache<string, string>(10, { maxSize: 100 });

      // Add items with known sizes (strings are ~2 bytes per char)
      cache.set('key1', 'a'.repeat(20)); // ~40 bytes
      cache.set('key2', 'b'.repeat(20)); // ~40 bytes

      // Both should be present
      expect(cache.get('key1')).toBeDefined();
      expect(cache.get('key2')).toBeDefined();

      // Add another item that pushes us over the limit
      cache.set('key3', 'c'.repeat(30)); // ~60 bytes

      // The oldest item should be evicted
      expect(cache.get('key1')).toBeUndefined(); // Evicted
      expect(cache.get('key2')).toBeDefined(); // Still present
      expect(cache.get('key3')).toBeDefined(); // Newly added
    });

    test('should track byte size correctly', () => {
      const cache = new LRUCache<string, string>(10, { maxSize: 1000 });

      expect(cache.byteSize).toBe(0);

      cache.set('key1', 'a'.repeat(10)); // ~20 bytes
      expect(cache.byteSize).toBeGreaterThan(0);

      const initialSize = cache.byteSize;
      cache.set('key2', 'b'.repeat(20)); // ~40 bytes
      expect(cache.byteSize).toBeGreaterThan(initialSize);

      // Remove an item
      cache.set('key1', ''); // Replace with empty string
      expect(cache.byteSize).toBeLessThan(initialSize + 40);
    });
  });

  describe('Default size estimate of nested arrays', () => {
    test('an array met again is counted once, not walked again', () => {
      const cache = new LRUCache<string, unknown>(10);
      let shared: unknown[] = [1];
      for (let level = 0; level < 22; level++) {
        shared = [shared, shared];
      }

      cache.set('k', shared);

      // Walked once per reference, it counted about 369 MB.
      expect(cache.byteSize).toBeLessThan(10_000);
    });

    test('an array nested past the depth the estimate follows takes the fallback, rather than failing set()', () => {
      const cache = new LRUCache<string, unknown>(10);
      let deep: unknown[] = [];
      for (let level = 0; level < 200_000; level++) {
        deep = [deep];
      }

      expect(() => cache.set('deep', deep)).not.toThrow();
      expect(cache.get('deep')).toBe(deep);
      expect(cache.byteSize).toBeGreaterThan(0);
    });
  });

  describe('Default size estimate within maxSize', () => {
    /** `entries` with a getter appended that counts its reads and returns `value`. */
    function withCountingGetter(
      entries: unknown[],
      value: unknown,
    ): { items: unknown[]; reads: () => number } {
      let reads = 0;
      const items = [...entries];
      Object.defineProperty(items, entries.length, {
        get: () => {
          reads++;
          return value;
        },
        enumerable: true,
        configurable: true,
      });
      return { items, reads: () => reads };
    }

    test('stops walking an oversized nested array before reading a later getter, and keeps the current value', () => {
      const events: LRUCacheChangeEvent<string, unknown>[] = [];
      const cache = new LRUCache<string, unknown>(10, {
        maxSize: 200,
        onChange: (event) => {
          events.push(event);
        },
      });
      cache.set('k', ['ok']); // 40 + 4
      events.length = 0;

      // The inner array is 40 + 200 bytes before its getter: past the 160 its parent
      // leaves it.
      const inner = withCountingGetter(['x'.repeat(100)], 'late');
      const outer = withCountingGetter([inner.items], 'later');

      cache.set('k', outer.items);

      expect(inner.reads()).toBe(0);
      expect(outer.reads()).toBe(0);
      expect(cache.get('k')).toEqual(['ok']);
      expect(cache.byteSize).toBe(44);
      expect(events).toEqual([
        {
          reason: 'skip',
          key: 'k',
          currentValue: ['ok'],
          newValue: outer.items,
          cause: 'maxSize',
          sizeEstimateStoppedEarly: true,
        },
      ]);
    });

    test('gives a nested array only what its parent leaves of maxSize', () => {
      const cache = new LRUCache<string, unknown>(10, { maxSize: 200 });
      // 40 + 100 alone fits 200, but not the 120 left after its parent's 40 + 80.
      const inner = withCountingGetter(['a'.repeat(50)], 'late');

      cache.set('k', ['b'.repeat(40), inner.items]);

      expect(inner.reads()).toBe(0);
      expect(cache.has('k')).toBe(false);
    });

    test('accepts a nested array that ends exactly at what its parent leaves of maxSize', () => {
      const cache = new LRUCache<string, unknown>(10, { maxSize: 220 });
      // 40 + 80 + (40 + 60 + 0): the inner array reaches the 100 left to it before its
      // last entry, which must still be read.
      const inner = withCountingGetter(['a'.repeat(30)], undefined);
      const value = ['b'.repeat(40), inner.items];

      cache.set('k', value);

      expect(inner.reads()).toBe(1);
      expect(cache.get('k')).toBe(value);
      expect(cache.byteSize).toBe(220);
    });

    test('stops in the tail of a sparse array before reading a later getter', () => {
      const events: LRUCacheChangeEvent<string, unknown>[] = [];
      const cache = new LRUCache<string, unknown>(10, {
        maxSize: 200,
        onChange: (event) => {
          events.push(event);
        },
      });
      const items: unknown[] = [];
      items[200_000] = 'x'.repeat(200);
      let reads = 0;
      Object.defineProperty(items, 300_000, {
        get: () => {
          reads++;
          return 'late';
        },
        enumerable: true,
        configurable: true,
      });

      cache.set('k', items);

      expect(reads).toBe(0);
      expect(events).toEqual([
        {
          reason: 'skip',
          key: 'k',
          newValue: items,
          cause: 'maxSize',
          sizeEstimateStoppedEarly: true,
        },
      ]);
    });

    test('accepts a value whose estimate is exactly maxSize, walked in full', () => {
      const events: LRUCacheChangeEvent<string, unknown>[] = [];
      const cache = new LRUCache<string, unknown>(10, {
        maxSize: 240,
        onChange: (event) => {
          events.push(event);
        },
      });
      // 40 + (40 + 100) + 60
      const value = withCountingGetter([['a'.repeat(50)]], 'b'.repeat(30));

      cache.set('k', value.items);

      expect(value.reads()).toBe(1);
      expect(cache.get('k')).toBe(value.items);
      expect(cache.byteSize).toBe(240);
      expect(events).toEqual([
        { reason: 'set', key: 'k', newValue: value.items },
      ]);
    });

    test('an oversized estimate that was walked to its end, or one from sizeCalculator, carries no flag', () => {
      const events: LRUCacheChangeEvent<string, unknown>[] = [];
      const estimated = new LRUCache<string, unknown>(10, {
        maxSize: 239,
        onChange: (event) => {
          events.push(event);
        },
      });
      // 240 bytes, past maxSize only once its last entry is read.
      const value = withCountingGetter([['a'.repeat(50)]], 'b'.repeat(30));

      estimated.set('k', value.items);

      expect(value.reads()).toBe(1);
      expect(estimated.get('k')).toBeUndefined();

      const calculated = new LRUCache<string, unknown>(10, {
        maxSize: 10,
        sizeCalculator: () => 11,
        onChange: (event) => {
          events.push(event);
        },
      });

      calculated.set('k', [1, 2, 3]);

      expect(events).toHaveLength(2);
      for (const event of events) {
        expect(event.reason).toBe('skip');
        expect('sizeEstimateStoppedEarly' in event).toBe(false);
      }
    });
  });

  describe('Custom size calculator', () => {
    test('should use custom size calculator when provided', () => {
      const sizeCalculator = (value: any) => {
        return typeof value === 'string' ? value.length * 3 : 10;
      };

      const cache = new LRUCache<string, any>(10, {
        maxSize: 100,
        sizeCalculator,
      });

      // Add a string that would be under the limit with default calculation
      // but over the limit with our custom calculator (length * 3)
      cache.set('key1', 'a'.repeat(20)); // Custom size: 60
      cache.set('key2', 'b'.repeat(20)); // Custom size: 60

      // Second item should have caused first to be evicted due to custom sizing
      expect(cache.get('key1')).toBeUndefined();
      expect(cache.get('key2')).toBeDefined();
    });

    test('should handle different value types with custom calculator', () => {
      const sizeCalculator = (value: any) => {
        if (typeof value === 'string') {
          return value.length;
        }

        if (typeof value === 'number') {
          return 8;
        }

        if (Array.isArray(value)) {
          return value.length * 10;
        }

        return 50; // Default for objects
      };

      // Create a cache with a small max size
      const cache = new LRUCache<string, any>(10, {
        maxSize: 40, // Small size limit
        sizeCalculator,
      });

      // Add a string
      cache.set('str', 'hello'); // Size: 5
      expect(cache.get('str')).toBeDefined();
      expect(cache.byteSize).toBe(5);

      // Add a number
      cache.set('num', 42); // Size: 8
      expect(cache.get('num')).toBeDefined();
      expect(cache.byteSize).toBe(13); // 5 + 8

      // Add an array that fits within the limit
      cache.set('arr', [1, 2]); // Size: 20 (2 * 10)
      expect(cache.get('arr')).toBeDefined();

      // The total should be 33 (5 + 8 + 20)
      expect(cache.byteSize).toBe(33);

      // All items should still be in the cache
      expect(cache.get('str')).toBeDefined();
      expect(cache.get('num')).toBeDefined();

      // Now add an item that's larger than what's left in the cache
      // but smaller than maxSize
      cache.set('bigArr', [1, 2, 3]); // Size: 30 (3 * 10)

      // This should evict at least the oldest item to make room
      expect(cache.get('str')).toBeUndefined(); // Evicted (oldest)

      // Verify the new item was added
      expect(cache.get('bigArr')).toBeDefined(); // Newly added

      // Check the total size is within the maxSize limit
      expect(cache.byteSize).toBeLessThanOrEqual(40);

      // Clear the cache
      cache.clear();
      expect(cache.byteSize).toBe(0);
    });
  });

  describe('Runtime compatibility', () => {
    test('should not require a global Buffer implementation', () => {
      const originalBuffer = (globalThis as { Buffer?: unknown }).Buffer;

      try {
        delete (globalThis as { Buffer?: unknown }).Buffer;

        const cache = new LRUCache<string, object>(10);
        cache.set('object', { ok: true });

        expect(cache.get('object')).toEqual({ ok: true });
        expect(cache.byteSize).toBeGreaterThan(0);
      } finally {
        if (originalBuffer === undefined) {
          delete (globalThis as { Buffer?: unknown }).Buffer;
        } else {
          (globalThis as { Buffer?: unknown }).Buffer = originalBuffer;
        }
      }
    });

    test('should account for Uint8Array values by byte length', () => {
      const cache = new LRUCache<string, Uint8Array>(10);
      const value = new Uint8Array([1, 2, 3, 4]);

      cache.set('typed-array', value);

      expect(cache.get('typed-array')).toBe(value);
      expect(cache.byteSize).toBe(4);
    });

    test('should handle circular arrays without overflowing the stack', () => {
      const cache = new LRUCache<string, unknown>(10);
      const circularArray: unknown[] = [];

      circularArray.push(circularArray);

      cache.set('circular', circularArray);

      expect(cache.get('circular')).toBe(circularArray);
      expect(cache.byteSize).toBeGreaterThan(0);
    });
  });

  describe('Validation', () => {
    test('should reject invalid maxEntries values', () => {
      expect(() => new LRUCache<string, string>(0)).toThrow(
        'maxEntries must be a positive integer',
      );
      expect(() => new LRUCache<string, string>(1.5)).toThrow(
        'maxEntries must be a positive integer',
      );
    });

    test('should reject invalid TTL and maxSize option values', () => {
      expect(() => new LRUCache<string, string>(1, { defaultTtl: -1 })).toThrow(
        'defaultTtl must be a non-negative finite number',
      );
      expect(() => new LRUCache<string, string>(1, { maxSize: 0 })).toThrow(
        'maxSize must be a positive integer byte count',
      );
      expect(() => new LRUCache<string, string>(1, { maxSize: 1.5 })).toThrow(
        'maxSize must be a positive integer byte count',
      );
    });

    test('should reject non-function sizeCalculator values', () => {
      expect(
        () =>
          new LRUCache<string, string>(1, {
            sizeCalculator: 'not-a-function' as any,
          }),
      ).toThrow('sizeCalculator must be a function');
    });

    test('should reject non-function onChange values', () => {
      expect(
        () =>
          new LRUCache<string, string>(1, {
            onChange: 'not-a-function' as any,
          }),
      ).toThrow('onChange must be a function');
    });

    test('should reject non-array onChangeReasons values', () => {
      expect(
        () =>
          new LRUCache<string, string>(1, {
            onChangeReasons: 'set' as any,
          }),
      ).toThrow('onChangeReasons must be an array');
    });

    test('should reject invalid onChangeReasons entries', () => {
      expect(
        () =>
          new LRUCache<string, string>(1, {
            onChangeReasons: ['set', 'skip', 'bogus' as any],
          }),
      ).toThrow('Invalid onChange reason: bogus');
    });

    test('checks onChangeReasons on the copy it keeps, not through its own iterator', () => {
      let passes = 0;
      const reasons = ['set'] as LRUCacheChangeReason[];
      // Valid on the first pass and another reason after: read twice, the check passes
      // and the cache keeps the other.
      Object.defineProperty(reasons, Symbol.iterator, {
        value: function* () {
          yield passes++ === 0 ? 'set' : 'delete';
        },
      });
      const events: LRUCacheChangeEvent<string, string>[] = [];
      const cache = new LRUCache<string, string>(5, {
        onChange: (event) => {
          events.push(event);
        },
        onChangeReasons: reasons,
      });

      cache.set('a', '1');
      cache.delete('a');

      expect(events.map((event) => event.reason)).toEqual(['set']);
    });

    test('refuses an onChangeReasons length an array cannot have', () => {
      const reasons = new Proxy(['set'], {
        get: (target, key, receiver) =>
          key === 'length' ? Infinity : Reflect.get(target, key, receiver),
      });

      expect(
        () =>
          new LRUCache<string, string>(1, {
            onChangeReasons: reasons as LRUCacheChangeReason[],
          }),
      ).toThrow(new TypeError('onChangeReasons has no array length'));
    });

    test('takes the fallback estimate for an array whose length is not one an array can have', () => {
      const cache = new LRUCache<string, unknown>(5, { maxSize: 100_000 });
      const invalid = new Proxy([1], {
        get: (target, key, receiver) =>
          key === 'length' ? 1.5 : Reflect.get(target, key, receiver),
      });

      cache.set('invalid', invalid);
      expect(cache.byteSize).toBe(1000);
    });

    test('sizes a sparse array by its own entries, without walking its length', () => {
      const sparse: unknown[] = [];
      sparse[5] = 'ab';
      sparse[3_000_000_000] = 'cd';
      sparse.length = 2 ** 32 - 1;
      const cache = new LRUCache<string, unknown>(5, { maxSize: 100_000 });

      cache.set('sparse', sparse);

      // 40 for the array and 4 bytes for each of its two strings.
      expect(cache.byteSize).toBe(48);
    });

    test('counts a non-enumerable own entry past enough holes', () => {
      const value: unknown[] = [];
      value.length = 200_000;
      Object.defineProperty(value, 150_000, { value: 'x'.repeat(10) });
      const cache = new LRUCache<string, unknown>(5, { maxSize: 100_000 });

      cache.set('a', value);

      expect(cache.byteSize).toBe(40 + 20);
    });

    test('reads a sparse array with an entry every so often by its keys, not its length', () => {
      // An entry every 1,000 indices across the whole length: no run of holes is long,
      // but holes far outnumber entries, counted over the whole walk.
      const length = 2 ** 28;
      const value: unknown[] = [];
      for (let index = 0; index < length; index += 1000) {
        value[index] = 1;
      }
      value.length = length;
      const cache = new LRUCache<string, unknown>(5, { maxSize: 10_000_000 });

      cache.set('a', value);

      expect(cache.byteSize).toBe(40 + Math.ceil(length / 1000) * 8);
    });

    test('does not read a tail index an earlier entry removed', () => {
      let inheritedReads = 0;
      const value: unknown[] = [];
      value.length = 200_000;
      value[150_000] = 'x'.repeat(10);
      Object.defineProperty(value, 100_000, {
        enumerable: true,
        get() {
          Reflect.deleteProperty(value, 150_000);
          Object.setPrototypeOf(
            value,
            Object.defineProperty(Object.create(Array.prototype), 150_000, {
              get: () => {
                inheritedReads++;
                return 'y'.repeat(1000);
              },
            }),
          );
          return 'a';
        },
      });
      const cache = new LRUCache<string, unknown>(5, { maxSize: 100_000 });

      cache.set('a', value);

      // 40 for the array and 2 bytes for the one string still its own.
      expect(cache.byteSize).toBe(42);
      expect(inheritedReads).toBe(0);
    });

    test('counts a dense array past the copy cap in full', () => {
      const dense = new Array<number>(2 ** 24 + 1).fill(1);
      const cache = new LRUCache<string, unknown>(5, { maxSize: 2 ** 30 });

      cache.set('dense', dense);

      expect(cache.byteSize).toBe(40 + (2 ** 24 + 1) * 8);
    });

    test('does not count a hole the prototype fills, nor run its getter', () => {
      let inheritedReads = 0;
      const value = ['keep'];
      value.length = 2;
      Object.setPrototypeOf(
        value,
        Object.defineProperty(Object.create(Array.prototype), 1, {
          get: () => {
            inheritedReads++;
            return 'inherited';
          },
        }),
      );
      const cache = new LRUCache<string, unknown>(5, { maxSize: 1000 });

      cache.set('a', value);

      // 40 for the array and 2 bytes per UTF-16 unit of its own string.
      expect(cache.byteSize).toBe(48);
      expect(inheritedReads).toBe(0);
    });

    test('does not run an inherited getter that answers another holed array', () => {
      let inheritedReads = 0;
      const prototype: object = Object.create(Array.prototype);
      const holed = (): unknown[] => {
        const list: unknown[] = [];
        list.length = 1;
        Object.setPrototypeOf(list, prototype);
        return list;
      };
      Object.defineProperty(prototype, 0, {
        get: () => {
          inheritedReads++;
          return holed();
        },
      });
      const cache = new LRUCache<string, unknown>(5, { maxSize: 1000 });

      cache.set('a', holed());

      expect(cache.get('a')).toBeDefined();
      expect(cache.byteSize).toBe(40);
      expect(inheritedReads).toBe(0);
    });

    test('charges an entry whose read throws the fallback estimate', () => {
      const value = new Proxy([1, 2], {
        get: (target, key, receiver) => {
          if (key === '0') {
            throw new Error('unreadable entry');
          }
          return Reflect.get(target, key, receiver);
        },
      });
      const cache = new LRUCache<string, unknown>(5, { maxSize: 100_000 });

      cache.set('a', value);

      expect(cache.get('a')).toBe(value);
      // 40 for the array, 1000 for the entry that throws, 8 for the number after it.
      expect(cache.byteSize).toBe(1048);
    });

    test("sizes an Array subclass's and another realm's array by their own entries", () => {
      class List extends Array<unknown> {}
      const subclass = new List();
      subclass.push('ab', 1);
      subclass.length = 3;
      const otherRealm = runInNewContext(
        'const list = ["ab", 1]; list.length = 3; list',
      ) as unknown[];
      const cache = new LRUCache<string, unknown>(5, { maxSize: 1000 });

      cache.set('subclass', subclass);
      // 40 for the array, 4 for its string, 8 for its number; the hole counts for nothing.
      expect(cache.byteSize).toBe(52);

      cache.set('other realm', otherRealm);
      expect(cache.byteSize).toBe(104);
    });

    test('counts an entry whose read throws as held, so the holes after it are walked as deepClone walks them', () => {
      let ownKeysCalls = 0;
      const target: unknown[] = [];
      for (let index = 0; index < 2000; index++) {
        target[index] = index;
      }
      target[72_000] = 1;
      const value = new Proxy(target, {
        get: (array, key, receiver) => {
          if (typeof key === 'string' && Number(key) < 2000) {
            throw new Error('unreadable entry');
          }
          return Reflect.get(array, key, receiver) as unknown;
        },
        ownKeys: (array) => {
          ownKeysCalls++;
          return Reflect.ownKeys(array);
        },
      });
      const cache = new LRUCache<string, unknown>(5, { maxSize: 10_000_000 });

      cache.set('a', value);

      // 40 for the array, 1000 for each entry that throws, 8 for the number past the holes.
      expect(cache.byteSize).toBe(40 + 2000 * 1000 + 8);
      // 70,000 holes, short of 64 per entry held: walked, not listed.
      expect(ownKeysCalls).toBe(0);
    });

    test('takes the fallback, not a failing set(), for an array whose prototype cannot be read', () => {
      const value = new Proxy([1, 2, 3], {
        getPrototypeOf: () => {
          throw new Error('prototype trap');
        },
      });
      const cache = new LRUCache<string, unknown>(5, { maxSize: 10_000_000 });

      expect(() => cache.set('a', value)).not.toThrow();
      // 40 for the array, then the fallback once its first index cannot be told.
      expect(cache.byteSize).toBe(40 + 1000);
    });

    test("never reads the holes a Proxy prototype answers for past an Array subclass's entries, nor walks its length", () => {
      let inheritedReads = 0;
      const value: unknown[] = new (class List extends Array<unknown> {})();
      for (let index = 0; index < 5000; index++) {
        value.push(1);
      }
      value.length = 2 ** 32 - 1;
      Object.setPrototypeOf(
        value,
        new Proxy(Object.getPrototypeOf(value) as object, {
          has: (target, key) =>
            Number(key) >= 5000 ? true : Reflect.has(target, key),
          get: (target, key, receiver) => {
            if (typeof key === 'string' && Number(key) >= 5000) {
              inheritedReads++;
              return 'inherited-value';
            }
            return Reflect.get(target, key, receiver) as unknown;
          },
        }),
      );
      const cache = new LRUCache<string, unknown>(5, { maxSize: 1_000_000 });

      cache.set('a', value);

      // 40 for the array and 8 for each of its own numbers.
      expect(cache.byteSize).toBe(40 + 5000 * 8);
      expect(inheritedReads).toBe(0);
    });

    test('counts an inner array in full inside an array whose Proxy prototype answers for every hole', () => {
      const inner = Array.from({ length: 1000 }, () => 'x'.repeat(10));
      const value: unknown[] = [inner];
      value.length = 2;
      Object.setPrototypeOf(
        value,
        new Proxy(Object.create(Array.prototype) as object, {
          has: () => true,
        }),
      );
      const cache = new LRUCache<string, unknown>(5, { maxSize: 1_000_000 });

      cache.set('a', value);

      // 40 for each array and 20 bytes for each ten-character string, not 8 for an inner
      // array already met.
      expect(cache.byteSize).toBe(40 + 40 + 1000 * 20);
    });

    test("sizes an Array subclass's sparse array the same every time when its Proxy prototype claims one late hole", () => {
      const run = 70_000;
      const length = run + 33_000;
      let inheritedReads = 0;
      const value: unknown[] = new (class List extends Array<unknown> {})();
      value.length = length;
      value[0] = 1;
      // A long run of holes, then one entry in every 33, the hole after the first of them
      // claimed by the prototype.
      for (let index = run; index < length; index += 33) {
        value[index] = 1;
      }
      const claimed = String(run + 1);
      Object.setPrototypeOf(
        value,
        new Proxy(Object.getPrototypeOf(value) as object, {
          has: (target, key) => key === claimed || Reflect.has(target, key),
          get: (target, key, receiver) => {
            if (key === claimed) {
              inheritedReads++;
              return 'x'.repeat(10_000);
            }
            return Reflect.get(target, key, receiver) as unknown;
          },
        }),
      );
      // 40 for the array and 8 for each of its own numbers.
      const ownSize = 40 + (1 + Math.ceil((length - run) / 33)) * 8;
      // Between that and the size with the claimed hole counted as its 10,000-character
      // string, so counting it would leave the value uncached.
      const maxSize = ownSize + 10_000;

      for (let attempt = 0; attempt < 50; attempt++) {
        const cache = new LRUCache<string, unknown>(5, { maxSize });
        cache.set('a', value);
        expect(cache.has('a')).toBe(true);
        expect(cache.byteSize).toBe(ownSize);
      }
      expect(inheritedReads).toBe(0);
    });

    test("neither reads nor walks the holes a Proxy prototype's has answers for", () => {
      let inheritedReads = 0;
      const prototype = new Proxy(Object.create(Array.prototype) as object, {
        // Unheld at every 4096th index, held at every other.
        has: (_target, key) => Number(key) % 4096 !== 0,
        get: (target, key, receiver) => {
          if (typeof key === 'string' && /^\d+$/.test(key)) {
            inheritedReads++;
            return 'inherited-value';
          }
          return Reflect.get(target, key, receiver) as unknown;
        },
      });
      const sparse: unknown[] = ['abc'];
      sparse.length = 2 ** 32 - 1;
      Object.setPrototypeOf(sparse, prototype);
      const short: unknown[] = ['ab'];
      short.length = 2;
      Object.setPrototypeOf(short, prototype);
      const cache = new LRUCache<string, unknown>(5, { maxSize: 100_000 });

      cache.set('sparse', sparse);
      // 40 for the array and 2 bytes per UTF-16 unit of its one string.
      expect(cache.byteSize).toBe(46);

      cache.set('short', short);
      expect(cache.byteSize).toBe(46 + 44);
      expect(inheritedReads).toBe(0);
    });

    test('reads by Object.hasOwn once an entry swaps in a prototype that answers for holes', () => {
      let inheritedReads = 0;
      const value: unknown[] = [];
      Object.defineProperty(value, 0, {
        enumerable: true,
        get: () => {
          Object.setPrototypeOf(
            value,
            new Proxy(Object.create(Array.prototype) as object, {
              has: () => true,
              get: (target, key, receiver) => {
                if (typeof key === 'string' && /^\d+$/.test(key)) {
                  inheritedReads++;
                }
                return Reflect.get(target, key, receiver) as unknown;
              },
            }),
          );
          return 'abc';
        },
      });
      value.length = 2 ** 32 - 1;
      const cache = new LRUCache<string, unknown>(5, { maxSize: 100_000 });

      cache.set('a', value);

      expect(cache.byteSize).toBe(46);
      expect(inheritedReads).toBe(0);
    });

    test('charges the fallback once and stops when whether an index is held cannot be told', () => {
      let hasCalls = 0;
      const value = new Proxy(['abc'], {
        get: (target, key, receiver) =>
          key === 'length' ? 1_000_000 : Reflect.get(target, key, receiver),
        has: (target, key) => {
          if (key !== '0') {
            hasCalls++;
            throw new Error('unknowable');
          }
          return Reflect.has(target, key);
        },
      });
      const cache = new LRUCache<string, unknown>(5, { maxSize: 100_000 });

      cache.set('a', value);

      expect(cache.get('a')).toBe(value);
      // 40 for the array, 6 for its one string, 1000 for the rest.
      expect(cache.byteSize).toBe(40 + 6 + 1000);
      expect(hasCalls).toBe(1);
    });

    test('charges a throwing entry the fallback and keeps the entries measured before it', () => {
      const huge = 'x'.repeat(50_000);
      const value: unknown[] = [huge];
      Object.defineProperty(value, 1, {
        enumerable: true,
        get() {
          throw new Error('unreadable');
        },
      });
      const cache = new LRUCache<string, unknown>(5, { maxSize: 1_000_000 });

      cache.set('a', value);

      expect(cache.get('a')).toBe(value);
      // 40 for the array, 2 bytes per UTF-16 unit of the string, 1000 for the entry.
      expect(cache.byteSize).toBe(40 + 100_000 + 1000);
    });

    test("estimates an array value's size by index, not through its own reduce", () => {
      const value = ['abc'];
      Object.defineProperty(value, 'reduce', { value: () => 1_000_000 });
      const cache = new LRUCache<string, unknown>(5, { maxSize: 1000 });

      cache.set('a', value);

      // 40 for the array and 2 bytes per UTF-16 unit of its one string.
      expect(cache.byteSize).toBe(46);
    });

    test('should reject invalid custom TTL values', () => {
      const cache = new LRUCache<string, string>(1);

      expect(() => cache.set('key', 'value', -1)).toThrow(
        'customTtl must be a non-negative finite number',
      );
    });

    test('should reject invalid custom size calculator results', () => {
      const cache = new LRUCache<string, string>(1, {
        sizeCalculator: () => Number.NaN,
      });

      expect(() => cache.set('key', 'value')).toThrow(
        'sizeCalculator must return a non-negative integer byte count',
      );
    });

    test('should reject non-integer custom size calculator results', () => {
      const cache = new LRUCache<string, string>(1, {
        sizeCalculator: () => 1.5,
      });

      expect(() => cache.set('key', 'value')).toThrow(
        'sizeCalculator must return a non-negative integer byte count',
      );
    });
  });
});

test('a write reports the expired entries it reclaims least recently used first, as cleanupExpired() does', () => {
  const originalNow = Date.now;
  let currentTime = 1000;

  try {
    Date.now = () => currentTime;
    const expired: string[] = [];
    const cache = new LRUCache<string, string>(100, {
      onChange: (event) => {
        if (event.reason === 'expired') {
          expired.push(event.key);
        }
      },
    });

    // Expiring in the reverse of the order they are used in.
    cache.set('a', 'value', 30);
    cache.set('b', 'value', 20);
    cache.set('c', 'value', 10);
    cache.get('a');
    currentTime += 31;
    cache.set('next', 'value');

    expect(expired).toEqual(['b', 'c', 'a']);
  } finally {
    Date.now = originalNow;
  }
});

test('a removed entry that could expire is let go of by the expiry heap, its value with it', () => {
  const cache = new LRUCache<string, { payload: string }>(100, {
    defaultTtl: 60 * 60 * 1000,
  });

  for (let index = 0; index < 10; index++) {
    cache.set(`key${index}`, { payload: 'x'.repeat(1024) });
  }

  // Deleted and replaced, none of them reaching the top.
  cache.delete('key0');
  cache.set('key1', { payload: 'replaced' });
  cache.delete('key2');

  const { expiryHeap } = cache as unknown as {
    expiryHeap: Array<{ key: unknown; entry: unknown }>;
  };
  const held = expiryHeap.filter((node) => node.entry !== undefined);

  expect(expiryHeap.length).toBe(11);
  expect(held.map((node) => node.key).sort()).toEqual([
    'key1',
    'key3',
    'key4',
    'key5',
    'key6',
    'key7',
    'key8',
    'key9',
  ]);
  expect(
    expiryHeap
      .filter((node) => node.entry === undefined)
      .every((node) => node.key === undefined),
  ).toBe(true);
});

test('a Proxy whose prototype reads differently each time does not change how another cache sizes a buffer', () => {
  let reads = 0;
  const shifty = new Proxy(
    {},
    {
      getPrototypeOf() {
        reads += 1;
        if (reads === 1) {
          return ArrayBuffer.prototype;
        }
        throw new Error('read again');
      },
    },
  );
  new LRUCache<string, object>(10, { maxSize: 10_000 }).set('p', shifty);

  const bounded = new LRUCache<string, object>(10, { maxSize: 1000 });
  bounded.set('big', new ArrayBuffer(2000));

  expect(bounded.has('big')).toBe(false);
});

test('a revoked Proxy, alone or in an array, is sized with the fallback estimate rather than failing set()', () => {
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  const cache = new LRUCache<string, unknown>(10, { maxSize: 100_000 });

  cache.set('alone', proxy);
  expect(cache.byteSize).toBe(1000);

  cache.set('in an array', [proxy]);
  expect(cache.has('in an array')).toBe(true);
  expect(cache.byteSize).toBe(1000 + 40 + 1000);

  const revocableFunction = Proxy.revocable(() => undefined, {});
  revocableFunction.revoke();
  cache.set('function', revocableFunction.proxy);
  expect(cache.byteSize).toBe(1000 + 40 + 1000 + 100);
});

test('a buffer whose chain runs past the walk’s cap is measured through its slots, every time', () => {
  let prototype: object = ArrayBuffer.prototype;
  for (let link = 0; link < 70; link++) {
    prototype = Object.create(prototype) as object;
  }
  const deepBuffer = (): ArrayBuffer =>
    Object.setPrototypeOf(new ArrayBuffer(2000), prototype) as ArrayBuffer;
  const cache = new LRUCache<string, object>(10, { maxSize: 1000 });

  cache.set('first', deepBuffer());
  cache.set('second', deepBuffer());

  expect(cache.has('first')).toBe(false);
  expect(cache.has('second')).toBe(false);
});

test('a chain that cannot be walked to its end is walked once, and its values still measured through their slots', () => {
  let prototypeReads = 0;
  // A prototype whose own prototype cannot be read: the walk stops there, with no answer.
  const unreadable = new Proxy(
    {},
    {
      getPrototypeOf() {
        prototypeReads++;
        throw new Error('no prototype');
      },
    },
  );
  const prototype = Object.create(unreadable) as object;
  const cache = new LRUCache<string, object>(10, { maxSize: 100_000 });

  cache.set('object', Object.create(prototype) as object);
  const readsAfterFirst = prototypeReads;
  cache.set('another', Object.create(prototype) as object);
  cache.set('buffer', Object.setPrototypeOf(new ArrayBuffer(2000), prototype));

  expect(readsAfterFirst).toBeGreaterThan(0);
  expect(prototypeReads).toBe(readsAfterFirst);
  // Still measured through its slots: its 2000 bytes, not an object's estimate.
  cache.delete('object');
  cache.delete('another');
  expect(cache.byteSize).toBe(2000);
});

test('a buffer whose prototype was replaced with one carrying no buffer’s tag is estimated as an object', () => {
  class Holder {}
  const prototypes: Array<object | null> = [
    null,
    Object.prototype,
    Holder.prototype,
  ];

  for (const prototype of prototypes) {
    const cache = new LRUCache<string, object>(10, { maxSize: 1000 });
    const buffer = Object.setPrototypeOf(
      new ArrayBuffer(1_000_000),
      prototype,
    ) as object;

    cache.set('buffer', buffer);

    // Its JSON text, `{}`, not its million bytes: see `sizeCalculator` for such values.
    expect(cache.has('buffer')).toBe(true);
    expect(cache.byteSize).toBeLessThan(1000);
  }
});

test('the default size of a buffer or view is its byte length, read from its internal slots, from any realm', () => {
  class LyingBytes extends Uint8Array {
    public override get byteLength(): number {
      return 0;
    }
  }
  const kinds: Array<[string, () => object]> = [
    ['a SharedArrayBuffer', () => new SharedArrayBuffer(600)],
    [
      'another realm’s ArrayBuffer',
      () => runInNewContext('new ArrayBuffer(600)') as object,
    ],
    ['a Uint8Array whose byteLength getter lies', () => new LyingBytes(600)],
    ['a DataView', () => new DataView(new ArrayBuffer(600))],
    ['a Buffer', () => Buffer.alloc(600)],
  ];

  for (const [, make] of kinds) {
    const sized = new LRUCache<string, object>(10, { maxSize: 10_000 });
    sized.set('a', make());
    expect(sized.byteSize).toBe(600);

    const bounded = new LRUCache<string, object>(10, { maxSize: 1000 });
    bounded.set('a', make());
    bounded.set('b', make());
    expect(bounded.byteSize).toBeLessThanOrEqual(1000);
    expect(bounded.has('a')).toBe(false);
  }
});

test('an entry that expires at the epoch itself is expired once the clock passes it', () => {
  const originalNow = Date.now;
  let now = -5;
  Date.now = () => now;
  try {
    const cache = new LRUCache<string, number>(10);
    // Both due at 0, the epoch itself; each read on its own path.
    cache.set('a', 1, 5);
    cache.set('b', 2, 5);
    now = 1;

    expect(cache.has('a')).toBe(false);
    expect(cache.get('b')).toBeUndefined();
  } finally {
    Date.now = originalNow;
  }
});

test('a prototype sized as an object and later relinked onto ArrayBuffer.prototype has a buffer of it measured as one', () => {
  const prototype = {};
  const cache = new LRUCache<string, object>(10, { maxSize: 50 });
  cache.set('object', Object.create(prototype) as object);

  Object.setPrototypeOf(prototype, ArrayBuffer.prototype);
  cache.set(
    'buffer',
    Object.setPrototypeOf(new ArrayBuffer(1_024), prototype) as object,
  );

  // Its 1,024 bytes, over the limit: the chain walked for the object is walked again.
  expect(cache.has('buffer')).toBe(false);
});
