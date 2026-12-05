import vm from 'node:vm';
import { describe, expect, spyOn, test } from 'bun:test';
import * as binaryView from './internal/binary-view';
import * as domException from './internal/dom-exception';
import { deepClone } from './deep-clone';

describe('deepClone', () => {
  describe('primitives and null/undefined', () => {
    test('should return primitives as-is', () => {
      expect(deepClone(42)).toBe(42);
      expect(deepClone('hello')).toBe('hello');
      expect(deepClone(true)).toBe(true);
      expect(deepClone(false)).toBe(false);
      expect(deepClone(null)).toBe(null);
      expect(deepClone(undefined)).toBe(undefined);
    });
  });

  describe('arrays', () => {
    test('should deep clone simple arrays', () => {
      const original = [1, 2, 3];
      const cloned = deepClone(original);

      expect(cloned).toEqual(original);
      expect(cloned).not.toBe(original);
    });

    test('should deep clone nested arrays', () => {
      const original = [1, [2, [3, 4]], 5];
      const cloned = deepClone(original);

      expect(cloned).toEqual(original);
      expect(cloned).not.toBe(original);
      expect(cloned[1]).not.toBe(original[1]);
      expect((cloned[1] as number[])[1]).not.toBe((original[1] as number[])[1]);
    });

    test('should handle arrays with mixed types', () => {
      const original = [1, 'two', { three: 3 }, [4, 5], null, undefined];
      const cloned = deepClone(original);

      expect(cloned).toEqual(original);
      expect(cloned).not.toBe(original);
      expect(cloned[2]).not.toBe(original[2]);
      expect(cloned[3]).not.toBe(original[3]);
    });
  });

  describe('arrays by index', () => {
    test('keeps holes as holes and the length as it was', () => {
      // eslint-disable-next-line no-sparse-arrays
      const original = [1, , 3, undefined];
      original.length = 6;
      const cloned = deepClone(original);

      expect(cloned).toHaveLength(6);
      expect(Object.keys(cloned)).toEqual(['0', '2', '3']);
      expect(1 in cloned).toBe(false);
      expect(3 in cloned).toBe(true);
      expect(cloned[2]).toBe(3);
    });

    test('keeps a hole that an index emptied while the clone was made', () => {
      const original: unknown[] = [];
      Object.defineProperty(original, 0, {
        enumerable: true,
        get: () => {
          Reflect.deleteProperty(original, 2);
          return 'a';
        },
      });
      original[1] = 'b';
      original[2] = 'c';

      const cloned = deepClone(original);

      expect(cloned).toHaveLength(3);
      expect(Object.keys(cloned)).toEqual(['0', '1']);
    });

    test('finds an item past enough holes', () => {
      const original: unknown[] = [1, 2, 3];
      original[53] = { last: true };

      const cloned = deepClone(original);

      expect(cloned).toHaveLength(54);
      expect(Object.keys(cloned)).toEqual(['0', '1', '2', '53']);
      expect(cloned[53]).toEqual({ last: true });
      expect(cloned[53]).not.toBe(original[53]);
    });

    test("copies a match result's index, input, groups and indices", () => {
      const matched = /(?<x>b)/d.exec('ab') as RegExpExecArray;

      const cloned = deepClone(matched);

      expect([...cloned]).toEqual(['b', 'b']);
      expect(cloned.index).toBe(1);
      expect(cloned.input).toBe('ab');
      expect(cloned.groups).toEqual({ x: 'b' });
      expect(cloned.groups).not.toBe(matched.groups);
      expect(cloned.indices?.[0]).toEqual([1, 2]);
      expect(cloned.indices?.groups).toEqual({ x: [1, 2] });
    });

    test("reads arrayKeys' own entries whatever a Proxy's has trap answers", () => {
      const source = Object.assign([1], { meta: { a: 1 } });
      const arrayKeys = new Proxy(['meta'], { has: () => false });

      const cloned = deepClone(source, { arrayKeys });

      expect(cloned.meta).toEqual({ a: 1 });
      expect(cloned.meta).not.toBe(source.meta);
    });

    test('refuses an arrayKeys hole its prototype fills', () => {
      const arrayKeys: string[] = [];
      arrayKeys.length = 1;
      Object.setPrototypeOf(
        arrayKeys,
        Object.assign(Object.create(Array.prototype), { 0: 'x' }),
      );

      expect(() => deepClone({}, { arrayKeys })).toThrow(
        new TypeError(
          'deepClone: options.arrayKeys must be an array of strings',
        ),
      );
    });

    test('refuses an array, or an arrayKeys list, whose length is not one an array can have', () => {
      const withLength = (length: number) =>
        new Proxy(['meta'], {
          get: (target, key, receiver) =>
            key === 'length' ? length : Reflect.get(target, key, receiver),
        });

      expect(() => deepClone({ list: withLength(1.5) })).toThrow(
        new TypeError('deepClone: an array has no array length'),
      );
      expect(() => deepClone({}, { arrayKeys: withLength(Infinity) })).toThrow(
        new TypeError('deepClone: options.arrayKeys has no array length'),
      );
    });

    test('copies the named entries arrayKeys lists, at any depth, and no others', () => {
      const inner = Object.assign([1], { meta: { id: 1 }, other: 'x' });
      const original = { list: Object.assign([inner], { meta: { id: 2 } }) };

      const cloned = deepClone(original, { arrayKeys: ['meta', 'missing'] });

      expect(cloned.list.meta).toEqual({ id: 2 });
      expect(cloned.list.meta).not.toBe(original.list.meta);
      expect(cloned.list[0]?.meta).toEqual({ id: 1 });
      expect(Object.keys(cloned.list[0] ?? {})).toEqual(['0', 'meta']);
      expect(Object.hasOwn(cloned.list, 'missing')).toBe(false);
      // Without the option, named entries are not copied.
      expect(Object.hasOwn(deepClone(original).list, 'meta')).toBe(false);
    });

    test('arrayKeys keeps circular references, and copies __proto__ as an entry', () => {
      const original = Object.assign([1], {}) as unknown[] & {
        self?: unknown;
      };
      original.self = original;
      Object.defineProperty(original, '__proto__', {
        value: { polluted: true },
        enumerable: true,
      });

      const cloned = deepClone(original, {
        arrayKeys: ['self', '__proto__', 'length', 'self'],
      });

      expect(cloned.self).toBe(cloned);
      expect(Object.getPrototypeOf(cloned)).toBe(Array.prototype);
      expect(Object.hasOwn(cloned, '__proto__')).toBe(true);
      expect(cloned).toHaveLength(1);
    });

    test('arrayKeys passes over an index, which the clone already copied, so its getter runs once', () => {
      let reads = 0;
      const original: unknown[] = [];
      Object.defineProperty(original, 0, {
        get: () => ({ read: ++reads }),
        enumerable: true,
        configurable: true,
      });
      const named = Object.assign(['a'], { '01': 'kept', '1.5': 'kept' });

      const cloned = deepClone(original, { arrayKeys: ['0', '4294967294'] });
      const clonedNamed = deepClone(named, { arrayKeys: ['01', '1.5'] });

      expect(reads).toBe(1);
      expect(cloned).toEqual([{ read: 1 }]);
      expect(cloned).toHaveLength(1);
      // Keys that only read like a number are named entries, copied when listed.
      expect(Object.hasOwn(clonedNamed, '01')).toBe(true);
      expect(Object.hasOwn(clonedNamed, '1.5')).toBe(true);
    });

    test('refuses options that are not an object, null or a function, as structuredClone does', () => {
      expect(() => [{ a: 1 }].map(deepClone as never)).toThrow(TypeError);
      expect(deepClone({ a: 1 }, null)).toEqual({ a: 1 });
      expect(deepClone({ a: 1 }, (() => undefined) as never)).toEqual({
        a: 1,
      });

      for (const options of ['meta', 5, true]) {
        expect(() =>
          deepClone([], options as unknown as { arrayKeys?: string[] }),
        ).toThrow(new TypeError('deepClone: options must be an object'));
      }
    });

    test('refuses an arrayKeys that is not an array of strings', () => {
      for (const arrayKeys of ['meta', [1], [Symbol('meta')], null]) {
        expect(() =>
          deepClone([], { arrayKeys: arrayKeys as unknown as string[] }),
        ).toThrow(
          new TypeError(
            'deepClone: options.arrayKeys must be an array of strings',
          ),
        );
      }
    });

    test('reads an array by its indices, not through an own iterator', () => {
      const original = [1, 2, 3];
      Object.defineProperty(original, Symbol.iterator, {
        value: function* () {
          yield 'x';
        },
      });

      expect([...deepClone(original).values()]).toEqual([1, 2, 3]);
    });
  });

  describe('errors', () => {
    test('keeps message, stack, cause and prototype', () => {
      const original = new Error('boom', { cause: { code: 1 } });
      const cloned = deepClone(original);

      expect(cloned).not.toBe(original);
      expect(cloned).toBeInstanceOf(Error);
      expect(cloned.message).toBe('boom');
      expect(cloned.stack).toBe(original.stack);
      expect(cloned.cause).toEqual({ code: 1 });
      expect(cloned.cause).not.toBe(original.cause);
      expect(Object.keys(cloned)).toEqual([]);
    });

    test("keeps a subclass's prototype and fields, and an AggregateError's errors", () => {
      class CodedError extends Error {
        public code = 'E_CODE';
        public override name = 'CodedError';
      }

      const coded = deepClone(new CodedError('bad'));
      const aggregate = deepClone(new AggregateError([new Error('a')], 'many'));

      expect(coded).toBeInstanceOf(CodedError);
      expect(coded.code).toBe('E_CODE');
      expect(coded.message).toBe('bad');
      expect(String(coded)).toBe('CodedError: bad');
      expect(aggregate.errors[0]).toBeInstanceOf(Error);
      expect((aggregate.errors[0] as Error).message).toBe('a');
    });

    test('a clone is a real error, a DOMException included, and clones again as one', () => {
      const error = new RangeError('far');
      const aborted = new DOMException('stopped', 'AbortError');

      const twice = deepClone(deepClone(error));
      const clonedAbort = deepClone(aborted);

      expect(Object.prototype.toString.call(twice)).toBe('[object Error]');
      expect(twice).toBeInstanceOf(RangeError);
      expect(twice.message).toBe('far');
      expect(clonedAbort).toBeInstanceOf(DOMException);
      expect(clonedAbort.name).toBe('AbortError');
      expect(clonedAbort.message).toBe('stopped');
      expect(clonedAbort.code).toBe(DOMException.ABORT_ERR);
      expect(String(clonedAbort)).toBe('AbortError: stopped');
    });

    test('copies over a base property the engine will not delete, rather than throwing', () => {
      const original = new Error('boom');
      const deleteProperty = Reflect.deleteProperty;
      // A base whose `stack` cannot be let go, as a hardened realm can leave one.
      const spy = spyOn(Reflect, 'deleteProperty').mockImplementation(
        (target, key) => {
          if (key === 'stack' && target !== original) {
            Object.defineProperty(target, 'stack', {
              value: 'base stack',
              writable: true,
              configurable: false,
            });
            return false;
          }

          return deleteProperty(target, key);
        },
      );

      let cloned: Error | undefined;
      try {
        cloned = deepClone(original);
      } finally {
        spy.mockRestore();
      }

      expect(cloned?.message).toBe('boom');
      expect(cloned?.stack).toBe(original.stack);
    });

    test('keeps a base property the engine will neither delete nor let be written', () => {
      const original = new Error('boom');
      const deleteProperty = Reflect.deleteProperty;
      const spy = spyOn(Reflect, 'deleteProperty').mockImplementation(
        (target, key) => {
          if (key === 'stack' && target !== original) {
            Object.defineProperty(target, 'stack', {
              value: 'base stack',
              writable: false,
              configurable: false,
            });
            return false;
          }

          return deleteProperty(target, key);
        },
      );

      let cloned: Error | undefined;
      try {
        cloned = deepClone(original);
      } finally {
        spy.mockRestore();
      }

      expect(cloned?.message).toBe('boom');
      expect(cloned?.stack).toBe('base stack');
    });

    test("a frozen error's clone is writable, as every clone is", () => {
      const original = Object.freeze(
        Object.assign(new Error('x'), { code: 'E1' }),
      );
      const cloned = deepClone(original);

      (cloned as { code: string }).code = 'E2';

      expect(cloned.code).toBe('E2');
      expect(original.code).toBe('E1');
    });

    test('plain objects and class instances are passed over without the throwing DOMException check', () => {
      class Point {
        public x = 1;
      }
      const spy = spyOn(domException, 'isDOMExceptionInstance');

      try {
        deepClone({
          list: Array.from({ length: 50 }, (_, id) => ({ id })),
          point: new Point(),
          dictionary: Object.create(null) as object,
        });
        expect(spy).not.toHaveBeenCalled();

        deepClone(new DOMException('stopped', 'AbortError'));
        expect(spy).toHaveBeenCalled();
      } finally {
        spy.mockRestore();
      }
    });

    test('keeps a circular cause, and clones an Error from another realm', async () => {
      const looped = new Error('loop') as Error & { cause?: unknown };
      looped.cause = looped;
      const { runInNewContext } = await import('node:vm');
      const foreign = runInNewContext('new TypeError("far")') as Error;

      const clonedLoop = deepClone(looped);
      const clonedForeign = deepClone(foreign);

      expect(clonedLoop.cause).toBe(clonedLoop);
      expect(clonedForeign.message).toBe('far');
      expect(clonedForeign.name).toBe('TypeError');
      expect(Object.getPrototypeOf(clonedForeign)).toBe(TypeError.prototype);
      expect(clonedForeign).toBeInstanceOf(Error);
    });

    test("another realm's built-in errors take this realm's prototype; its subclasses keep theirs", () => {
      const [plain, aggregate, ...subclassed] = vm.runInNewContext(`
        class Custom extends RangeError {}
        class Named extends TypeError { static name = 'TypeError' }
        const Base = Error;
        const Shadow = class Error extends Base {};
        const Direct = class TypeError extends Base { hello() { return 'hi'; } };
        const FakeDOM = class DOMException extends Base { hello() { return 'hi'; } };
        [new Error('a'), new AggregateError([], 'b'), new Custom('c'), new Named('d'), new Shadow('e'), new Direct('f'), new FakeDOM('g')]
      `) as Error[];

      expect(Object.getPrototypeOf(deepClone(plain))).toBe(Error.prototype);
      expect(Object.getPrototypeOf(deepClone(aggregate))).toBe(
        AggregateError.prototype,
      );
      for (const error of subclassed) {
        expect(Object.getPrototypeOf(deepClone(error))).toBe(
          Object.getPrototypeOf(error),
        );
      }
    });

    test('an error, array or view moved onto Object.prototype or a null prototype is still cloned as one', () => {
      for (const prototype of [Object.prototype, null]) {
        const error = Object.setPrototypeOf(
          new Error('moved', { cause: 1 }),
          prototype,
        ) as Error;
        const list = Object.setPrototypeOf([1, 2], prototype) as number[];
        const bytes = Object.setPrototypeOf(
          new Uint8Array([7]),
          prototype,
        ) as Uint8Array;

        const clonedError = deepClone(error);
        expect(Object.getPrototypeOf(clonedError)).toBe(prototype);
        expect(Object.getOwnPropertyDescriptor(clonedError, 'message')).toEqual(
          {
            value: 'moved',
            writable: true,
            enumerable: false,
            configurable: true,
          },
        );
        expect(clonedError.cause).toBe(1);
        expect(Array.isArray(deepClone(list))).toBe(true);
        expect(deepClone(bytes)).toEqual(new Uint8Array([7]));
      }
    });

    test("an error's properties are read in order, each nested value filled before the next", () => {
      const reads: string[] = [];
      const error = new Error('m') as Error & Record<string, unknown>;
      for (const key of ['a', 'b', 'c']) {
        Object.defineProperty(error, key, {
          enumerable: true,
          get: () => {
            reads.push(key);
            return {
              get inner() {
                reads.push(`${key}.inner`);
                return 1;
              },
            };
          },
        });
      }

      const cloned = deepClone(error);

      expect(reads).toEqual(['a', 'a.inner', 'b', 'b.inner', 'c', 'c.inner']);
      expect(cloned.c).toEqual({ inner: 1 });
    });
  });

  describe('__proto__ keys', () => {
    test('an own __proto__ key is copied as an entry, not used to reparent the clone', () => {
      const original = JSON.parse(
        '{"__proto__": {"polluted": true}, "a": 1}',
      ) as Record<string, unknown>;

      const cloned = deepClone(original);

      expect(Object.getPrototypeOf(cloned)).toBe(Object.prototype);
      expect(Object.hasOwn(cloned, '__proto__')).toBe(true);
      expect(cloned.polluted).toBeUndefined();
      expect(cloned.a).toBe(1);
    });
  });

  describe('null-prototype objects', () => {
    test("keep their null prototype, a match result's groups included", () => {
      const dictionary = Object.assign(Object.create(null) as object, {
        a: 1,
      });
      const matched = /(?<a>a)/d.exec('a') as RegExpExecArray;

      const cloned = deepClone({ dictionary, matched });

      expect(Object.getPrototypeOf(cloned.dictionary)).toBeNull();
      expect(cloned.dictionary).toEqual(dictionary);
      expect(Object.getPrototypeOf(cloned.matched.groups)).toBeNull();
      expect('valueOf' in (cloned.matched.groups ?? {})).toBe(false);
      expect(Object.getPrototypeOf(cloned.matched.indices?.groups)).toBeNull();
    });
  });

  describe('objects', () => {
    test('should deep clone simple objects', () => {
      const original = { a: 1, b: 2, c: 3 };
      const cloned = deepClone(original);

      expect(cloned).toEqual(original);
      expect(cloned).not.toBe(original);
    });

    test('should deep clone nested objects', () => {
      const original = {
        a: 1,
        b: {
          c: 2,
          d: {
            e: 3,
          },
        },
      };
      const cloned = deepClone(original);

      expect(cloned).toEqual(original);
      expect(cloned).not.toBe(original);
      expect(cloned.b).not.toBe(original.b);
      expect(cloned.b.d).not.toBe(original.b.d);
    });

    test('should handle objects with array values', () => {
      const original = {
        numbers: [1, 2, 3],
        nested: {
          moreNumbers: [4, 5, 6],
        },
      };
      const cloned = deepClone(original);

      expect(cloned).toEqual(original);
      expect(cloned).not.toBe(original);
      expect(cloned.numbers).not.toBe(original.numbers);
      expect(cloned.nested.moreNumbers).not.toBe(original.nested.moreNumbers);
    });
  });

  describe('Date objects', () => {
    test('should clone Date objects', () => {
      const original = new Date('2024-01-01T00:00:00Z');
      const cloned = deepClone(original);

      expect(cloned).toEqual(original);
      expect(cloned).not.toBe(original);
      expect(cloned.getTime()).toBe(original.getTime());
    });

    test('should clone Date objects in nested structures', () => {
      const original = {
        timestamp: new Date('2024-01-01T00:00:00Z'),
        nested: {
          anotherDate: new Date('2025-01-01T00:00:00Z'),
        },
      };
      const cloned = deepClone(original);

      expect(cloned.timestamp).toEqual(original.timestamp);
      expect(cloned.timestamp).not.toBe(original.timestamp);
      expect(cloned.nested.anotherDate).not.toBe(original.nested.anotherDate);
    });
  });

  describe('RegExp objects', () => {
    test('should clone RegExp objects', () => {
      const original = /test/gi;
      const cloned = deepClone(original);

      expect(cloned).toEqual(original);
      expect(cloned).not.toBe(original);
      expect(cloned.source).toBe(original.source);
      expect(cloned.flags).toBe(original.flags);
    });

    test('should preserve lastIndex on RegExp', () => {
      const original = /test/g;
      original.lastIndex = 5;
      const cloned = deepClone(original);

      expect(cloned.lastIndex).toBe(5);
    });

    test('should preserve a lastIndex that is not a number, as matching coerces it', () => {
      const original = /a/y;
      (original as unknown as { lastIndex: unknown }).lastIndex = '1';
      const cloned = deepClone(original);

      expect(cloned.lastIndex as unknown).toBe('1');
      // A sticky match from index 1, as on the original.
      expect(cloned.test('ba')).toBe(true);
    });

    test('should clone RegExp in nested structures', () => {
      const original = {
        pattern: /test/i,
        nested: {
          anotherPattern: /[a-z]+/g,
        },
      };
      const cloned = deepClone(original);

      expect(cloned.pattern).toEqual(original.pattern);
      expect(cloned.pattern).not.toBe(original.pattern);
      expect(cloned.nested.anotherPattern).not.toBe(
        original.nested.anotherPattern,
      );
    });
  });

  describe('Map objects', () => {
    test.each(['Map', 'Set'] as const)(
      'a %s is cloned up to the size it had when met, not the entries a getter adds during the walk',
      (kind) => {
        const collection: Map<unknown, unknown> | Set<unknown> =
          kind === 'Map' ? new Map() : new Set();
        const add = (value: number): void => {
          if (collection instanceof Map) {
            collection.set(value, value);
          } else {
            collection.add(value);
          }
        };
        let added = 0;
        const grower = {
          get value(): number {
            if (added < 5000) {
              added++;
              add(1000 + added);
            }
            return 1;
          },
        };
        if (collection instanceof Map) {
          collection.set('grower', grower);
        } else {
          collection.add(grower);
        }

        const clone = deepClone(collection);

        expect(clone.size).toBe(1);
        expect(added).toBe(1);
      },
    );

    test('should clone Map objects', () => {
      const original = new Map([
        ['key1', 'value1'],
        ['key2', 'value2'],
      ]);
      const cloned = deepClone(original);

      expect(cloned).toEqual(original);
      expect(cloned).not.toBe(original);
      expect(cloned.get('key1')).toBe('value1');
    });

    test('should deep clone Map values', () => {
      const original = new Map([
        ['key1', { nested: 'value1' }],
        ['key2', { nested: 'value2' }],
      ]);
      const cloned = deepClone(original);

      expect(cloned).toEqual(original);
      expect(cloned).not.toBe(original);
      expect(cloned.get('key1')).toEqual(original.get('key1'));
      expect(cloned.get('key1')).not.toBe(original.get('key1'));
    });

    test('should deep clone Map keys', () => {
      const key1 = { id: 1 };
      const key2 = { id: 2 };
      const original = new Map([
        [key1, 'value1'],
        [key2, 'value2'],
      ]);
      const cloned = deepClone(original);

      // Keys should be cloned
      const clonedKeys = Array.from(cloned.keys());
      expect(clonedKeys[0]).not.toBe(key1);
      expect(clonedKeys[1]).not.toBe(key2);
      expect(clonedKeys[0]).toEqual(key1);
      expect(clonedKeys[1]).toEqual(key2);
    });
  });

  describe('Set objects', () => {
    test('should clone Set objects', () => {
      const original = new Set([1, 2, 3]);
      const cloned = deepClone(original);

      expect(cloned).toEqual(original);
      expect(cloned).not.toBe(original);
      expect(cloned.has(1)).toBe(true);
      expect(cloned.has(2)).toBe(true);
      expect(cloned.has(3)).toBe(true);
    });

    test('should deep clone Set values', () => {
      const original = new Set([{ a: 1 }, { b: 2 }]);
      const cloned = deepClone(original);

      expect(cloned).not.toBe(original);
      const clonedValues = Array.from(cloned);
      const originalValues = Array.from(original);

      expect(clonedValues[0]).toEqual(originalValues[0]);
      expect(clonedValues[0]).not.toBe(originalValues[0]);
    });
  });

  describe('typed arrays', () => {
    test('should clone Int8Array', () => {
      const original = new Int8Array([1, 2, 3]);
      const cloned = deepClone(original);

      expect(cloned).toEqual(original);
      expect(cloned).not.toBe(original);
      expect(cloned[0]).toBe(1);
    });

    test('should clone Uint8Array', () => {
      const original = new Uint8Array([1, 2, 3]);
      const cloned = deepClone(original);

      expect(cloned).toEqual(original);
      expect(cloned).not.toBe(original);
    });

    test('should clone Float32Array', () => {
      const original = new Float32Array([1.5, 2.5, 3.5]);
      const cloned = deepClone(original);

      expect(cloned).toEqual(original);
      expect(cloned).not.toBe(original);
    });

    test('a value reached twice is cloned once, for buffers, views, dates and regexes', () => {
      const raw = new ArrayBuffer(4);
      const bytes = new Uint8Array([1, 2]);
      const view = new DataView(new ArrayBuffer(2));
      const when = new Date(0);
      const pattern = /a/g;
      const cloned = deepClone({
        raw: [raw, raw],
        bytes: [bytes, bytes],
        view: [view, view],
        when: [when, when],
        pattern: [pattern, pattern],
      });

      for (const [first, second] of Object.values(cloned)) {
        expect(first).toBe(second);
      }
      expect(cloned.raw[0]).not.toBe(raw);
      expect(cloned.bytes[0]).not.toBe(bytes);
    });

    test('a Buffer is copied as a Buffer, its memory its own', () => {
      const original = Buffer.from('hello');
      const cloned = deepClone(original);

      expect(Buffer.isBuffer(cloned)).toBe(true);
      expect(cloned.toString()).toBe('hello');
      cloned[0] = 0;
      expect(original.toString()).toBe('hello');
    });
  });

  describe('binary values', () => {
    test('a view copies only the bytes it covers, not the buffer behind it', () => {
      const large = new ArrayBuffer(1024);
      new Uint8Array(large).set([1, 2, 3, 4], 100);
      const cloned = deepClone({
        bytes: new Uint8Array(large, 101, 2),
        view: new DataView(large, 100, 4),
      });

      expect(cloned.bytes.buffer.byteLength).toBe(2);
      expect([...cloned.bytes]).toEqual([2, 3]);
      expect(cloned.view.buffer.byteLength).toBe(4);
      expect(cloned.view.getUint8(3)).toBe(4);
    });

    test("buffers and views from another realm are cloned as this realm's", () => {
      const foreign = vm.runInNewContext(`({
        raw: new Uint8Array([1, 2, 3]).buffer,
        view: new DataView(new Uint8Array([4, 5, 6, 7]).buffer, 1, 2),
        bytes: new Uint16Array([8, 9]),
      })`) as { raw: ArrayBuffer; view: DataView; bytes: Uint16Array };
      const cloned = deepClone(foreign);

      expect(cloned.raw).toBeInstanceOf(ArrayBuffer);
      expect([...new Uint8Array(cloned.raw)]).toEqual([1, 2, 3]);
      expect(cloned.view).toBeInstanceOf(DataView);
      expect(cloned.view.getUint8(0)).toBe(5);
      expect(cloned.view.byteLength).toBe(2);
      expect(cloned.bytes).toBeInstanceOf(Uint16Array);
      expect([...cloned.bytes]).toEqual([8, 9]);
    });

    test('a SharedArrayBuffer, and a view over one, are copied into new shared buffers', () => {
      const shared = new SharedArrayBuffer(2);
      new Uint8Array(shared).set([1, 2]);
      const cloned = deepClone({ shared, bytes: new Uint8Array(shared) });

      expect(cloned.shared).toBeInstanceOf(SharedArrayBuffer);
      expect([...new Uint8Array(cloned.shared)]).toEqual([1, 2]);
      expect(cloned.bytes.buffer).toBeInstanceOf(SharedArrayBuffer);
      expect([...cloned.bytes]).toEqual([1, 2]);
      // Copies: writing to one does not reach the original.
      new Uint8Array(cloned.shared)[0] = 9;
      expect(new Uint8Array(shared)[0]).toBe(1);
    });

    test('subclasses are copied through their own constructor, their fields set up', () => {
      class TaggedBuffer extends ArrayBuffer {}
      class Packet extends Uint8Array {
        readonly #kind = 1;
        public get kind(): number {
          return this.#kind;
        }
      }
      const original = {
        buffer: new TaggedBuffer(2),
        packet: new Packet([1, 2]),
        node: Buffer.from('hi'),
      };
      const cloned = deepClone(original);

      expect(cloned.buffer).toBeInstanceOf(TaggedBuffer);
      expect(cloned.packet).toBeInstanceOf(Packet);
      expect(cloned.packet.kind).toBe(1);
      expect([...cloned.packet]).toEqual([1, 2]);
      expect(Buffer.isBuffer(cloned.node)).toBe(true);
      expect(cloned.node.toString()).toBe('hi');
      expect(cloned.packet).not.toBe(original.packet);
    });

    test("a subclass given the built-in's own name is copied as the subclass it is", () => {
      const NamedBytes = (() => {
        class Uint8Array extends globalThis.Uint8Array {
          public tag = 'x';
        }
        return Uint8Array;
      })();
      const NamedBuffer = (() => {
        class ArrayBuffer extends globalThis.ArrayBuffer {
          public tag = 'y';
        }
        return ArrayBuffer;
      })();
      const bytes = new NamedBytes([1, 2]);
      const buffer = new NamedBuffer(2);
      const cloned = deepClone({ bytes, buffer });

      expect(cloned.bytes).toBeInstanceOf(NamedBytes);
      expect(cloned.bytes.tag).toBe('x');
      expect([...cloned.bytes]).toEqual([1, 2]);
      expect(cloned.bytes).not.toBe(bytes);
      expect(cloned.buffer).toBeInstanceOf(NamedBuffer);
      expect(cloned.buffer.tag).toBe('y');
    });

    test("a subclass given the built-in's name over a class between is copied as the subclass it is", () => {
      class BaseBytes extends globalThis.Uint8Array {
        readonly #mark = 1;
        public mark(): number {
          return this.#mark;
        }
      }
      class BaseBuffer extends globalThis.ArrayBuffer {
        public tag = 'z';
      }
      const NamedBytes = (() => {
        class Uint8Array extends BaseBytes {}
        return Uint8Array;
      })();
      const NamedBuffer = (() => {
        class ArrayBuffer extends BaseBuffer {}
        return ArrayBuffer;
      })();
      const cloned = deepClone({
        bytes: new NamedBytes([3, 4]),
        buffer: new NamedBuffer(2),
      });

      expect(cloned.bytes).toBeInstanceOf(NamedBytes);
      expect(cloned.bytes.mark()).toBe(1);
      expect([...cloned.bytes]).toEqual([3, 4]);
      expect(cloned.buffer).toBeInstanceOf(NamedBuffer);
      expect(cloned.buffer.tag).toBe('z');
    });

    test("a subclass whose whole chain is named as the built-in's is copied as the subclass it is", () => {
      const NamedBytes = (() => {
        class TypedArray extends globalThis.Uint8Array {}
        class Uint8Array extends TypedArray {
          public tag(): string {
            return 'x';
          }
        }
        return Uint8Array;
      })();
      const NamedBuffer = (() => {
        class Object extends globalThis.ArrayBuffer {}
        class ArrayBuffer extends Object {
          public tag(): string {
            return 'y';
          }
        }
        return ArrayBuffer;
      })();
      const cloned = deepClone({
        bytes: new NamedBytes([5, 6]),
        buffer: new NamedBuffer(2),
      });

      expect(cloned.bytes).toBeInstanceOf(NamedBytes);
      expect(cloned.bytes.tag()).toBe('x');
      expect([...cloned.bytes]).toEqual([5, 6]);
      expect(cloned.buffer).toBeInstanceOf(NamedBuffer);
      expect(cloned.buffer.tag()).toBe('y');
    });

    test("another realm's subclass whose whole chain is named as the built-in's is copied as the subclass it is", () => {
      const foreign = vm.runInNewContext(`(() => {
        class TypedArray extends Uint8Array {}
        const Bytes = (() => {
          class Uint8Array extends TypedArray {
            tag() { return 'x'; }
          }
          return Uint8Array;
        })();
        class Object extends ArrayBuffer {}
        const Buffer = (() => {
          class ArrayBuffer extends Object {
            tag() { return 'y'; }
          }
          return ArrayBuffer;
        })();
        return { bytes: new Bytes([7, 8]), buffer: new Buffer(2) };
      })()`) as {
        bytes: Uint8Array & { tag(): string };
        buffer: ArrayBuffer & { tag(): string };
      };
      const cloned = deepClone(foreign);

      expect(cloned.bytes.tag()).toBe('x');
      expect([...cloned.bytes]).toEqual([7, 8]);
      expect(cloned.buffer.tag()).toBe('y');
    });

    test('a subclass whose chain declines prototype reads above its own class is copied as it', () => {
      class Pixel extends Uint8Array {
        public tag(): string {
          return 'p';
        }
      }
      Object.setPrototypeOf(
        Pixel.prototype,
        new Proxy(Uint8Array.prototype, {
          getPrototypeOf(): never {
            throw new Error('declined');
          },
        }),
      );
      const cloned = deepClone(new Pixel([1]));

      expect(cloned).toBeInstanceOf(Pixel);
      expect(cloned.tag()).toBe('p');
    });

    test('a resizable buffer stays resizable', () => {
      const resizable = new (
        ArrayBuffer as unknown as new (
          length: number,
          options: { maxByteLength: number },
        ) => ArrayBuffer & { resizable: boolean; maxByteLength: number }
      )(4, {
        maxByteLength: 16,
      });
      const cloned = deepClone(resizable);

      expect(cloned.resizable).toBe(true);
      expect(cloned.maxByteLength).toBe(16);
      expect(cloned.byteLength).toBe(4);
    });

    test('a JSON.rawJSON value is returned as it is, from any realm, so it still serializes as its text', () => {
      // The TypeScript lib in use does not declare `JSON.rawJSON`.
      const { rawJSON } = JSON as unknown as {
        rawJSON: (text: string) => object;
      };
      const raw = rawJSON('9007199254740993');
      const foreign = vm.runInNewContext(
        'JSON.rawJSON("9007199254740993")',
      ) as object;
      const source = { id: raw, list: [raw, foreign], user: { name: 'a' } };
      const cloned = deepClone(source);

      expect(deepClone(raw)).toBe(raw);
      expect(cloned.id).toBe(raw);
      expect(cloned.list[1]).toBe(foreign);
      expect(cloned.user).not.toBe(source.user);
      expect(JSON.stringify(cloned)).toBe(
        '{"id":9007199254740993,"list":[9007199254740993,9007199254740993],"user":{"name":"a"}}',
      );
      // A look-alike with no slot is a plain object, cloned as one.
      const lookalike = Object.freeze(
        Object.assign(Object.create(null) as object, { rawJSON: '1' }),
      );
      expect(deepClone(lookalike)).not.toBe(lookalike);
      expect(deepClone(new Proxy(raw, {}))).not.toBe(raw);
    });

    test('a detached buffer throws rather than cloning to {}', () => {
      const detached = new ArrayBuffer(4);
      structuredClone(detached, { transfer: [detached] });

      expect(() => deepClone(detached)).toThrow(TypeError);
    });

    test('a typed array over a detached buffer, or past the end of a shrunk resizable one, throws rather than cloning empty', () => {
      const detached = new ArrayBuffer(4);
      const overDetached = new Uint8Array(detached);
      structuredClone(detached, { transfer: [detached] });
      const resizable = new ArrayBuffer(8, { maxByteLength: 16 });
      const pastTheEnd = new Int16Array(resizable, 4, 2);
      resizable.resize(2);

      expect(() => deepClone(overDetached)).toThrow(TypeError);
      expect(() => deepClone(pastTheEnd)).toThrow(TypeError);
      expect(() => deepClone({ nested: [pastTheEnd] })).toThrow(TypeError);
    });

    test('a strict Proxy, a null-prototype dictionary and a class instance clone as plain records', () => {
      const strict = new Proxy(
        { a: 1 },
        {
          get(target, key) {
            if (!(key in target)) {
              throw new Error(`unknown key ${String(key)}`);
            }
            return Reflect.get(target, key) as unknown;
          },
        },
      );
      const dictionary = Object.assign(Object.create(null) as object, {
        b: 2,
      });
      class Point {
        public x = 3;
      }

      expect(deepClone({ strict, dictionary, point: new Point() })).toEqual({
        strict: { a: 1 },
        dictionary: { b: 2 },
        point: { x: 3 },
      });
    });

    test("another realm's plain objects are passed over without the throwing slot check", () => {
      const foreign = vm.runInNewContext(
        '({ a: { b: 1 }, raw: new ArrayBuffer(2) })',
      ) as { a: { b: number }; raw: ArrayBuffer };
      const spy = spyOn(binaryView, 'arrayBufferKindOf');

      try {
        const cloned = deepClone(foreign);
        expect(cloned.a).toEqual({ b: 1 });
        expect(cloned.raw).toBeInstanceOf(ArrayBuffer);
        // Asked of the buffer alone, not of the plain objects around it.
        expect(spy).toHaveBeenCalledTimes(1);
      } finally {
        spy.mockRestore();
      }
    });

    test("another realm's built-in behind a class that takes another built-in's name clones as the one it has a slot for", () => {
      const [map, set, date] = vm.runInNewContext(`[
        new (class Date extends Map {})([[1, 2]]),
        new (class Map extends Set {})([3]),
        new (class RegExp extends Date {})(0),
      ]`) as [Map<number, number>, Set<number>, Date];

      const cloned = deepClone({ map, set, date });
      expect(cloned.map).toBeInstanceOf(Map);
      expect([...cloned.map]).toEqual([[1, 2]]);
      expect(cloned.set).toBeInstanceOf(Set);
      expect([...cloned.set]).toEqual([3]);
      expect(cloned.date).toBeInstanceOf(Date);
      expect(cloned.date.getTime()).toBe(0);
    });

    test('a strict Proxy from another realm clones without its traps being tripped', () => {
      const strict = vm.runInNewContext(
        "new Proxy({ a: 1 }, { get(t, k) { if (!(k in t)) throw new Error('strict'); return t[k]; } })",
      ) as { a: number };

      expect(deepClone({ strict })).toEqual({ strict: { a: 1 } });
    });

    test('an object that only inherits a buffer prototype clones as a plain object', () => {
      const fake = Object.assign(
        Object.create(SharedArrayBuffer.prototype) as object,
        { x: 1 },
      );

      expect(deepClone({ fake })).toEqual({ fake: { x: 1 } });
    });

    test("a Buffer stays a Buffer where the typed-array globals are another realm's", () => {
      const original = globalThis.Uint8Array;
      (globalThis as Record<string, unknown>).Uint8Array =
        vm.runInNewContext('Uint8Array');

      try {
        const cloned = deepClone(Buffer.from('hi'));
        expect(Buffer.isBuffer(cloned)).toBe(true);
        expect(cloned.toString('hex')).toBe('6869');
      } finally {
        (globalThis as Record<string, unknown>).Uint8Array = original;
      }
    });

    test('a view over a resizable buffer is copied onto a fixed-length one', () => {
      const resizable = new (
        ArrayBuffer as unknown as new (
          length: number,
          options: { maxByteLength: number },
        ) => ArrayBuffer
      )(4, { maxByteLength: 16 });
      const cloned = deepClone(new Uint8Array(resizable));

      expect(
        (cloned.buffer as ArrayBuffer & { resizable: boolean }).resizable,
      ).toBe(false);
      expect(cloned.length).toBe(4);
    });
  });

  describe('circular references', () => {
    test('should handle circular object references', () => {
      interface CircularObj {
        a: number;
        self?: CircularObj;
      }

      const original: CircularObj = { a: 1 };
      original.self = original;

      const cloned = deepClone(original);

      expect(cloned.a).toBe(1);
      expect(cloned.self).toBe(cloned);
      expect(cloned).not.toBe(original);
    });

    test('should handle circular array references', () => {
      type CircularArray = (number | CircularArray)[];
      const original: CircularArray = [1, 2, 3];
      original.push(original);

      const cloned = deepClone(original);

      expect(cloned[0]).toBe(1);
      expect(cloned[3]).toBe(cloned);
      expect(cloned).not.toBe(original);
    });

    test('should handle complex circular references', () => {
      interface ComplexCircular {
        a: number;
        b: {
          c: number;
          parent?: ComplexCircular;
        };
      }

      const original: ComplexCircular = {
        a: 1,
        b: { c: 2 },
      };
      original.b.parent = original;

      const cloned = deepClone(original);

      expect(cloned.a).toBe(1);
      expect(cloned.b.c).toBe(2);
      expect(cloned.b.parent).toBe(cloned);
      expect(cloned).not.toBe(original);
      expect(cloned.b).not.toBe(original.b);
    });
  });

  describe('complex nested structures', () => {
    test('should handle deeply nested mixed structures', () => {
      const original = {
        string: 'hello',
        number: 42,
        boolean: true,
        null: null,
        undefined: undefined,
        date: new Date('2024-01-01'),
        regex: /test/gi,
        array: [1, 2, { nested: 'value' }],
        map: new Map([['key', { value: 'data' }]]),
        set: new Set([1, 2, 3]),
        nested: {
          level2: {
            level3: {
              deep: 'value',
              array: [1, 2, 3],
            },
          },
        },
      };

      const cloned = deepClone(original);

      // Check top level
      expect(cloned).toEqual(original);
      expect(cloned).not.toBe(original);

      // Check various types
      expect(cloned.date).not.toBe(original.date);
      expect(cloned.regex).not.toBe(original.regex);
      expect(cloned.array).not.toBe(original.array);
      expect(cloned.array[2]).not.toBe(original.array[2]);
      expect(cloned.map).not.toBe(original.map);
      expect(cloned.set).not.toBe(original.set);

      // Check deep nesting
      expect(cloned.nested).not.toBe(original.nested);
      expect(cloned.nested.level2).not.toBe(original.nested.level2);
      expect(cloned.nested.level2.level3).not.toBe(
        original.nested.level2.level3,
      );
      expect(cloned.nested.level2.level3.array).not.toBe(
        original.nested.level2.level3.array,
      );
    });
  });

  describe('edge cases', () => {
    test('should handle empty objects and arrays', () => {
      expect(deepClone({})).toEqual({});
      expect(deepClone([])).toEqual([]);
      expect(deepClone(new Map())).toEqual(new Map());
      expect(deepClone(new Set())).toEqual(new Set());
    });

    test('should handle objects with symbol keys', () => {
      const sym = Symbol('test');
      const original = { [sym]: 'value', regular: 'key' };
      const cloned = deepClone(original);

      // Symbol keys are not enumerable by for...in
      // so they won't be cloned by our implementation
      expect(cloned.regular).toBe('key');
      expect(cloned[sym]).toBeUndefined();
    });
  });

  describe('built-in types by internal slot', () => {
    test("Date, RegExp, Map and Set from another realm clone as this realm's", () => {
      const foreign = vm.runInNewContext(`({
        date: new Date(5),
        pattern: /a+/gi,
        map: new Map([[1, { two: 2 }]]),
        set: new Set(['x']),
      })`) as {
        date: Date;
        pattern: RegExp;
        map: Map<number, { two: number }>;
        set: Set<string>;
      };

      const cloned = deepClone(foreign);

      expect(cloned.date).toBeInstanceOf(Date);
      expect(cloned.date.getTime()).toBe(5);
      expect(cloned.pattern).toBeInstanceOf(RegExp);
      expect(cloned.pattern.flags).toBe('gi');
      expect(cloned.map).toBeInstanceOf(Map);
      expect(cloned.map.get(1)).toEqual({ two: 2 });
      expect(cloned.set).toBeInstanceOf(Set);
      expect(cloned.set.has('x')).toBe(true);
    });

    test('a fake or a Proxy holds no slot, and clones as a plain object', () => {
      const values = [
        Object.create(Map.prototype) as object,
        Object.create(Date.prototype) as object,
        Object.create(RegExp.prototype) as object,
        new Proxy(new Map([[1, 2]]), {}),
        new Proxy(new Set([1]), {}),
      ];

      for (const value of values) {
        expect(Object.getPrototypeOf(deepClone(value))).toBe(Object.prototype);
      }
    });

    test('a Map and a Set are read by their entries, not through an own iterator', () => {
      const map = new Map([['real', 1]]);
      const set = new Set(['real']);
      for (const target of [map, set]) {
        Object.defineProperty(target, Symbol.iterator, {
          value: function* () {
            yield ['fake', 'fake'];
          },
        });
      }

      expect([...deepClone(map).entries()]).toEqual([['real', 1]]);
      expect([...deepClone(set).values()]).toEqual(['real']);
    });

    test('a RegExp is rebuilt from its own source and flags, not ones it shadows', () => {
      const pattern = /b/g;
      pattern.lastIndex = 1;
      Object.defineProperties(pattern, {
        source: { value: 'zz' },
        flags: { value: 'zz' },
      });

      const cloned = deepClone(pattern);

      expect(cloned.test('ab')).toBe(true);
      expect(RegExp.prototype.toString.call(cloned)).toBe('/b/g');
    });

    test('a DOMException is rebuilt from its own state, not a name it shadows', () => {
      const aborted = new DOMException('stopped', 'AbortError');
      let reads = 0;
      Object.defineProperty(aborted, 'name', {
        get: () => {
          reads++;
          return 'Custom';
        },
        enumerable: true,
      });

      const cloned = deepClone(aborted);

      expect(cloned.code).toBe(DOMException.ABORT_ERR);
      expect(cloned.message).toBe('stopped');
      expect(reads).toBe(1);
    });

    test('boxed primitives clone as wrappers of the same value, from any realm', () => {
      const values: unknown[] = [
        new Object(1),
        new Object('ab'),
        new Object(false),
        new Object(2n),
        new Object(Symbol.for('s')),
        vm.runInNewContext('new Number(7)'),
      ];

      const cloned = deepClone(values) as Array<{ valueOf(): unknown }>;

      expect(cloned.map((wrapper) => typeof wrapper)).toEqual(
        Array.from({ length: values.length }, () => 'object'),
      );
      expect(cloned.map((wrapper) => wrapper.valueOf())).toEqual([
        1,
        'ab',
        false,
        2n,
        Symbol.for('s'),
        7,
      ]);
      expect(cloned[0]).not.toBe(values[0]);
      expect(cloned[5]).toBeInstanceOf(Number);
    });

    test('a Map whose key is the map, and a Set that holds itself, keep their cycles', () => {
      const map = new Map<unknown, unknown>();
      map.set(map, map);
      const set = new Set<unknown>();
      set.add(set);

      const clonedMap = deepClone(map);
      const clonedSet = deepClone(set);

      expect([...clonedMap.keys()][0]).toBe(clonedMap);
      expect(clonedMap.get(clonedMap)).toBe(clonedMap);
      expect(clonedSet.has(clonedSet)).toBe(true);
    });
  });

  describe('large and deep values', () => {
    test('a long arrayKeys list is read in one pass', () => {
      const arrayKeys = Array.from({ length: 200_000 }, (_, i) => `k${i}`);
      arrayKeys.push('k0', 'length');

      const startedAt = performance.now();
      deepClone([1], { arrayKeys });

      // Searched per key, 200,000 keys took tens of seconds; read in one pass, about
      // 40 ms.
      expect(performance.now() - startedAt).toBeLessThan(5000);
    });

    test('a very sparse array clones by its entries, not by every index', () => {
      const sparse: number[] = [1];
      sparse[100_000_000] = 2;
      const widest: number[] = [];
      widest[2 ** 32 - 2] = 3;

      const startedAt = performance.now();
      const cloned = deepClone(sparse);
      const clonedWidest = deepClone(widest);

      // A few milliseconds by its entries; by every index, minutes.
      expect(performance.now() - startedAt).toBeLessThan(5000);
      expect(cloned).toHaveLength(100_000_001);
      expect(Object.keys(cloned)).toEqual(['0', '100000000']);
      expect(clonedWidest).toHaveLength(2 ** 32 - 1);
      expect(clonedWidest[2 ** 32 - 2]).toBe(3);
    });

    test('an array as long as an array can be, holding no last entry, clones to its length with no entry past it', () => {
      const original: number[] = [1];
      original.length = 2 ** 32 - 1;

      const cloned = deepClone(original);

      expect(cloned).toHaveLength(2 ** 32 - 1);
      expect(Object.keys(cloned)).toEqual(['0']);
    });

    test('nesting far past the call stack clones without overflowing it', () => {
      let objects: Record<string, unknown> = {};
      let arrays: unknown[] = [];
      let maps = new Map<string, unknown>();
      for (let depth = 0; depth < 100_000; depth++) {
        objects = { next: objects };
        arrays = [arrays];
        maps = new Map([['next', maps]]);
      }

      const cloned = deepClone({ objects, arrays, maps });

      let node: unknown = cloned.objects;
      let depth = 0;
      while (typeof node === 'object' && node !== null && 'next' in node) {
        node = node.next;
        depth++;
      }
      expect(depth).toBe(100_000);
      expect(cloned.objects).not.toBe(objects);
    });

    test('an array that grows while it is read is cloned to its length when read', () => {
      const original: unknown[] = [];
      Object.defineProperty(original, 0, {
        enumerable: true,
        get: () => {
          original.push('more');
          return 'first';
        },
      });
      original.length = 2;

      const cloned = deepClone(original);

      expect(cloned).toHaveLength(2);
      expect(cloned[0]).toBe('first');
    });

    test('an index inherited from a prototype other than Array.prototype stays a hole', () => {
      const original = [0, , 2]; // eslint-disable-line no-sparse-arrays
      Object.setPrototypeOf(
        original,
        Object.assign(Object.create(Array.prototype) as object, { 1: 'x' }),
      );

      expect(Object.keys(deepClone(original))).toEqual(['0', '2']);
    });

    test('a hole stays a hole once an entry swaps in a prototype that fills it', () => {
      const original: unknown[] = [];
      original.length = 5;
      Object.defineProperty(original, 0, {
        enumerable: true,
        configurable: true,
        get: () => {
          Object.setPrototypeOf(
            original,
            Object.assign(Object.create(Array.prototype) as object, {
              3: 'inherited',
            }),
          );
          return 'x';
        },
      });

      const cloned = deepClone(original);

      expect(Object.keys(cloned)).toEqual(['0']);
      expect(cloned).toHaveLength(5);
    });

    test("does not walk a sparse array's length once an entry swaps in a Proxy prototype answering for every hole", () => {
      const original: unknown[] = [];
      Object.defineProperty(original, 0, {
        enumerable: true,
        configurable: true,
        get: () => {
          Object.setPrototypeOf(
            original,
            new Proxy(Object.create(Array.prototype) as object, {
              has: () => true,
            }),
          );
          return 'x';
        },
      });
      original.length = 2 ** 24;

      const cloned = deepClone(original);

      expect(Object.keys(cloned)).toEqual(['0']);
    });

    test('a match result is told by a string first entry and an own index; arrayKeys reads own keys only', () => {
      const numbered = Object.assign([1], { index: 0, input: { secret: 1 } });
      const inheriting = Object.setPrototypeOf(
        [1],
        Object.assign(Object.create(Array.prototype) as object, { meta: 1 }),
      ) as unknown[];

      expect(Object.hasOwn(deepClone(numbered), 'input')).toBe(false);
      expect(
        Object.hasOwn(deepClone(inheriting, { arrayKeys: ['meta'] }), 'meta'),
      ).toBe(false);
    });
  });

  describe('read order and sparse tails', () => {
    test('reads entries depth first, as a recursive clone does', () => {
      const order: string[] = [];
      const read = (label: string, value: unknown) => ({
        enumerable: true,
        get: () => {
          order.push(label);
          return value;
        },
      });
      const inner = Object.defineProperties({}, { q: read('x.y.q', 1) });
      const middle = Object.defineProperties(
        {},
        {
          p: read('x.p', 1),
          y: read('x.y', inner),
        },
      );
      const root = Object.defineProperties(
        {},
        {
          x: read('x', middle),
          z: read('z', 1),
        },
      );

      deepClone(root);

      expect(order).toEqual(['x', 'x.p', 'x.y', 'x.y.q', 'z']);
    });

    test("a container's entries are read when it is met, before a later getter changes it", () => {
      const list = [1, 2, 3];
      const original = Object.defineProperties(
        { list },
        {
          later: {
            enumerable: true,
            get: () => {
              list.length = 1;
              return 'done';
            },
          },
        },
      );

      expect(deepClone(original).list).toEqual([1, 2, 3]);
    });

    test('past enough holes, every own index is copied, a non-enumerable one included, and no named key', () => {
      const original: unknown[] = [1];
      Object.defineProperty(original, 100_000, {
        value: 'hidden',
        enumerable: false,
        writable: true,
        configurable: true,
      });
      original[200_000] = 'last';
      (original as unknown as Record<string, unknown>)['150000.5'] = 'named';

      const cloned = deepClone(original);

      expect(Object.keys(cloned)).toEqual(['0', '100000', '200000']);
      expect(cloned[100_000]).toBe('hidden');
    });

    test('past enough holes, an index deleted before its turn stays a hole', () => {
      const original: unknown[] = [];
      original[100_000] = 1;
      Object.defineProperty(original, 100_001, {
        enumerable: true,
        configurable: true,
        get: () => {
          Reflect.deleteProperty(original, 100_002);
          return 2;
        },
      });
      original[100_002] = 'x';

      expect(Object.keys(deepClone(original))).toEqual(['100000', '100001']);
    });

    test('an array with entries spread evenly far apart clones by its entries, not by every index', () => {
      const spread: number[] = [];
      for (let index = 0; index < 2 ** 28; index += 65_536) {
        spread[index] = index;
      }

      // Behind a `Proxy`, walked the same way, counting the indices the walk asks after:
      // by its entries, one run of holes and the samples - about 65,000; by every index,
      // all 2^28. Stopped past 2^20, so a walk by index fails here rather than running on.
      let asked = 0;
      const counted = new Proxy(spread, {
        has: (target, key) => {
          if (++asked > 2 ** 20) {
            throw new Error('walked the array by index');
          }

          return Reflect.has(target, key);
        },
      });

      expect(Object.keys(deepClone(counted))).toHaveLength(4096);
      expect(asked).toBeLessThan(2 ** 20);

      const cloned = deepClone(spread);

      expect(Object.keys(cloned)).toHaveLength(4096);
      expect(cloned[2 ** 28 - 65_536]).toBe(2 ** 28 - 65_536);
    });

    test("a match result's indices are read before their groups, as a recursive clone reads them", () => {
      const order: string[] = [];
      const matched = /(?<x>a)/d.exec('a') as RegExpExecArray;
      const indices = matched.indices as RegExpIndicesArray;
      const first = indices[0];
      Object.defineProperty(indices, 0, {
        enumerable: true,
        get: () => {
          order.push('indices[0]');
          return first;
        },
      });
      const groups = indices.groups as Record<string, [number, number]>;
      const x = groups.x;
      Object.defineProperty(groups, 'x', {
        enumerable: true,
        get: () => {
          order.push('indices.groups.x');
          return x;
        },
      });

      deepClone(matched);

      expect(order).toEqual(['indices[0]', 'indices.groups.x']);
    });

    test("a match result's indices.groups is read once when arrayKeys names groups", () => {
      const matched = /(?<x>a)/d.exec('a') as RegExpExecArray;
      const indices = matched.indices as RegExpIndicesArray;
      const groups = indices.groups;
      let reads = 0;
      Object.defineProperty(indices, 'groups', {
        enumerable: true,
        configurable: true,
        get: () => {
          reads++;
          return reads === 1 ? groups : { x: [9, 9] };
        },
      });

      const cloned = deepClone(matched, { arrayKeys: ['groups'] });

      expect(reads).toBe(1);
      expect(cloned.indices?.groups).toEqual({ x: [0, 1] });
    });

    test("a match result's indices.groups that a getter among the indices deletes is not copied", () => {
      const matched = /(?<x>a)/d.exec('a') as RegExpExecArray;
      const indices = matched.indices as RegExpIndicesArray;
      const first = indices[0];
      Object.defineProperty(indices, 0, {
        enumerable: true,
        get: () => {
          delete (indices as { groups?: unknown }).groups;
          return first;
        },
      });

      const cloned = deepClone(matched);

      expect(Object.hasOwn(cloned.indices as object, 'groups')).toBe(false);
    });

    test('an empty array with an own index and input is no match result when Array.prototype holds a string at 0', () => {
      Object.defineProperty(Array.prototype, 0, {
        value: 'polluted',
        writable: true,
        configurable: true,
      });
      try {
        const array = Object.assign([], { index: 0, input: 'x' });

        const cloned = deepClone(array);

        expect(Object.hasOwn(cloned, 'index')).toBe(false);
        expect(Object.hasOwn(cloned, 'input')).toBe(false);
      } finally {
        delete (Array.prototype as unknown as Record<number, unknown>)[0];
      }
    });

    test.each([
      ['a null prototype', null],
      ['Object.prototype', Object.prototype],
    ])(
      'a typed array moved onto %s keeps its buffer kind, copied as the base type',
      (_label, prototype) => {
        const view = new Uint8Array(new SharedArrayBuffer(4));
        view[0] = 7;
        Object.setPrototypeOf(view, prototype);

        const cloned = deepClone(view);

        expect(Reflect.getPrototypeOf(cloned)).toBe(Uint8Array.prototype);
        expect(
          Reflect.getPrototypeOf((cloned as unknown as Uint8Array).buffer),
        ).toBe(SharedArrayBuffer.prototype);
        expect((cloned as unknown as Uint8Array)[0]).toBe(7);
      },
    );

    test("a RegExp's object lastIndex is cloned with the graph, so the copy shares it with nothing", () => {
      const index = [1];
      const pattern = /a/y;
      pattern.lastIndex = index as unknown as number;

      const cloned = deepClone({ pattern, index });

      expect(cloned.pattern.lastIndex).toBe(cloned.index as unknown as number);
      expect(cloned.index).not.toBe(index);
      index[0] = 0;
      expect(cloned.pattern.test('ba')).toBe(true);
    });

    test('a RegExp held in its own lastIndex is cloned as its one copy', () => {
      const pattern = /a/y;
      pattern.lastIndex = pattern as unknown as number;

      const cloned = deepClone(pattern);

      expect(cloned).not.toBe(pattern);
      expect(cloned.lastIndex).toBe(cloned as unknown as number);
    });

    test("a RegExp's own Symbol.match is not read", () => {
      const pattern = /a/g;
      Object.defineProperty(pattern, Symbol.match, {
        get: () => {
          throw new Error('read');
        },
      });

      expect(deepClone(pattern).source).toBe('a');
    });
  });
});

describe('deepClone - an error property deleted before its turn', () => {
  test('is passed over, as a plain object property is', () => {
    const error = new Error('boom') as Error & {
      first?: unknown;
      later?: unknown;
    };
    Object.defineProperty(error, 'first', {
      enumerable: true,
      configurable: true,
      get() {
        delete error.later;
        return 1;
      },
    });
    error.later = 2;

    const cloned = deepClone(error);

    expect(Object.hasOwn(cloned, 'first')).toBe(true);
    expect(Object.hasOwn(cloned, 'later')).toBe(false);
  });
});

describe('deepClone - a view out of bounds of a resized buffer', () => {
  test.each(['Uint8Array', 'DataView'] as const)(
    'a %s is refused in deepClone’s words, with the engine’s error as its cause',
    (kind) => {
      const buffer = new ArrayBuffer(8, { maxByteLength: 16 });
      const view =
        kind === 'DataView'
          ? new DataView(buffer, 4, 4)
          : new Uint8Array(buffer, 4, 4);
      buffer.resize(5);

      let refusal: unknown;
      try {
        deepClone(view);
      } catch (error) {
        refusal = error;
      }

      expect(refusal).toBeInstanceOf(TypeError);
      expect((refusal as Error).message).toBe(
        'deepClone: cannot clone a typed array or DataView that is out of bounds or over a detached buffer',
      );
      expect((refusal as Error).cause).toBeInstanceOf(TypeError);
    },
  );
});

test("deepClone passes a typed array subclass constructor's own TypeError on as it is", () => {
  class Vec3 extends Float32Array {
    constructor(values: unknown) {
      if (!Array.isArray(values)) {
        throw new TypeError('Vec3 takes an array');
      }
      super(values as number[]);
    }
  }

  expect(() => deepClone(new Vec3([1, 2, 3]))).toThrow(
    new TypeError('Vec3 takes an array'),
  );
});

test("another realm's error is cloned as an error on a runtime without Error.isError", () => {
  const foreign = vm.runInNewContext(
    'new TypeError("bad input", { cause: "why" })',
  ) as Error;
  const descriptor = Object.getOwnPropertyDescriptor(Error, 'isError');
  Reflect.deleteProperty(Error, 'isError');

  try {
    const cloned = deepClone(foreign);

    expect(cloned).toBeInstanceOf(TypeError);
    expect(cloned.message).toBe('bad input');
    expect(cloned.cause).toBe('why');
  } finally {
    if (descriptor !== undefined) {
      Object.defineProperty(Error, 'isError', descriptor);
    }
  }
});

describe("a binary subclass's Symbol.species", () => {
  const refusal =
    'Symbol.species made a copy that is not one of its own class, length and memory';
  // A class's species set as its own, as a static getter would.
  const withSpecies = <T extends object>(Class: T, Species: unknown): T =>
    Object.defineProperty(Class, Symbol.species, {
      get: () => Species,
      configurable: true,
    });

  test('another type, the base type, or a parent class is refused', () => {
    class Mid extends Uint8Array {}
    class Leaf extends Mid {
      public leafOnly(): number {
        return 1;
      }
    }
    withSpecies(Leaf, Mid);
    class MidBuffer extends ArrayBuffer {}
    class LeafBuffer extends MidBuffer {
      public leafOnly(): number {
        return 1;
      }
    }
    withSpecies(LeafBuffer, MidBuffer);

    for (const value of [
      new (withSpecies(class extends Uint8Array {}, Uint16Array))([1, 2]),
      new (withSpecies(
        class extends Uint8Array {
          public own(): number {
            return 1;
          }
        },
        Uint8Array,
      ))([3]),
      new (withSpecies(class extends ArrayBuffer {}, SharedArrayBuffer))(4),
      new Leaf([7]),
      new LeafBuffer(2),
    ]) {
      // Refused - by the check, or by the species itself, which cannot build a view of
      // another type over the bytes it is handed.
      expect(() => deepClone(value)).toThrow();
    }
  });

  test('a copy with more bytes than the original, or one that can resize, is refused', () => {
    class Longer extends Uint8Array {}
    withSpecies(Longer, function (length: number) {
      return new Longer(length + 1);
    });
    class LongerBuffer extends ArrayBuffer {}
    withSpecies(LongerBuffer, function (length: number) {
      return new LongerBuffer(length + 1);
    });
    class Growing extends Uint8Array {}
    withSpecies(Growing, function (length: number) {
      return new Growing(
        new (ArrayBuffer as any)(length, { maxByteLength: length + 1 }),
      );
    });

    for (const value of [
      new Longer([1, 2]),
      new LongerBuffer(2),
      new Growing([4, 5]),
    ]) {
      expect(() => deepClone(value)).toThrow(refusal);
    }
  });

  test("a copy over the original's memory - or any memory shared - is refused, and the original is left as it was", () => {
    const held: { source?: Uint8Array } = {};
    class Overlapping extends Uint8Array {}
    withSpecies(Overlapping, function (length: number) {
      const source = held.source as Uint8Array;
      return new Overlapping(source.buffer as ArrayBuffer, 1, length);
    });
    held.source = new Overlapping(new Uint8Array([1, 2, 3, 4]).buffer, 0, 3);
    expect(() => deepClone(held.source)).toThrow(refusal);
    // Checked before a byte was written: the original is untouched.
    expect([...new Uint8Array(held.source.buffer)]).toEqual([1, 2, 3, 4]);

    class OverShared extends Uint8Array {}
    withSpecies(OverShared, function (length: number) {
      const source = held.source as Uint8Array;
      return new OverShared(
        structuredClone(source.buffer) as unknown as ArrayBuffer,
        0,
        length,
      );
    });
    held.source = new OverShared(
      new SharedArrayBuffer(2) as unknown as ArrayBuffer,
    );
    expect(() => deepClone(held.source)).toThrow(refusal);
  });

  test('a classless view from another realm is cloned as the base type', () => {
    const foreign = vm.runInNewContext(
      'Object.setPrototypeOf(new Uint8Array([7]), Object.prototype)',
    ) as Uint8Array;
    expect([...deepClone(foreign)]).toEqual([7]);
  });

  test('a species that leaves the source out of bounds is refused, and one that grows it is copied to the length read', () => {
    const resizable = new (ArrayBuffer as any)(4, {
      maxByteLength: 8,
    }) as ArrayBuffer;
    class Shrinking extends Uint8Array {}
    withSpecies(Shrinking, function (...args: [ArrayBuffer, number, number]) {
      (resizable as any).resize(2);
      return new Shrinking(...args);
    });
    const fixed = new Shrinking(resizable, 0, 4);
    fixed.set([1, 2, 3, 4]);
    // Left out of bounds by its species: refused, as `slice` refuses it.
    expect(() => deepClone(fixed)).toThrow(TypeError);

    const growable = new (SharedArrayBuffer as any)(4, {
      maxByteLength: 8,
    }) as SharedArrayBuffer;
    class Growing extends Uint8Array {}
    withSpecies(Growing, function (...args: [ArrayBuffer, number, number]) {
      (growable as any).grow(6);
      return new Growing(...args);
    });
    const tracking = new Growing(growable as unknown as ArrayBuffer);
    tracking.set([1, 2, 3, 4]);
    expect([...deepClone(tracking)]).toEqual([1, 2, 3, 4]);
  });

  test("the copy must have the original's own prototype exactly: a class whose constructor carries its species is copied as itself, a parent class is refused", () => {
    class Token extends Uint8Array {}
    Object.defineProperty(Token.prototype, 'constructor', {
      value: { [Symbol.species]: Token },
      configurable: true,
    });
    const token = deepClone(new Token([9]));
    expect(token).toBeInstanceOf(Token);
    expect([...token]).toEqual([9]);

    class Mid extends Uint8Array {}
    class Leaf extends Mid {
      public ready = (): boolean => true;
      #tag = 1;
      public static tagOf(leaf: Leaf): number {
        return leaf.#tag;
      }
    }
    Object.defineProperty(Leaf.prototype, 'constructor', {
      value: { [Symbol.species]: Mid },
      configurable: true,
    });
    // A copy of `Mid` would lack `Leaf`'s fields and private state.
    expect(() => deepClone(new Leaf([1]))).toThrow(refusal);
  });

  test("the copy is held to the original's prototype as it was before the species ran, so a species that reparents the original is refused", () => {
    class Mid extends Uint8Array {}
    class Leaf extends Mid {
      public ready(): boolean {
        return true;
      }
    }
    const leaf = new Leaf([1]);
    withSpecies(
      Leaf,
      function (buffer: ArrayBuffer, offset: number, length: number) {
        Object.setPrototypeOf(leaf, Mid.prototype);
        return new Mid(buffer, offset, length);
      },
    );
    expect(() => deepClone(leaf)).toThrow(refusal);

    const ArrayBufferLeaf = class extends ArrayBuffer {};
    const MidBuffer = class extends ArrayBuffer {};
    const buffer = new ArrayBufferLeaf(2);
    withSpecies(ArrayBufferLeaf, function (length: number) {
      Object.setPrototypeOf(buffer, MidBuffer.prototype);
      return new MidBuffer(length);
    });
    expect(() => deepClone(buffer)).toThrow(refusal);
  });

  test('a species that builds its own storage rather than over the buffer it is handed is refused', () => {
    class Prefixed extends Uint8Array {}
    withSpecies(
      Prefixed,
      function (_buffer: ArrayBuffer, _offset: number, length: number) {
        return new Prefixed(new ArrayBuffer(length + 1), 1, length);
      },
    );
    expect(() => deepClone(new Prefixed([5, 6]))).toThrow(refusal);
  });

  test('a buffer species that hands back an existing buffer of another class is refused before a byte is written into it', () => {
    class Parent extends ArrayBuffer {}
    class Child extends Parent {}
    const scratch = new Parent(4);
    new Uint8Array(scratch).fill(9);
    withSpecies(Child, function () {
      return scratch;
    });
    const source = new Child(2);
    new Uint8Array(source).set([1, 2]);

    expect(() => deepClone(source)).toThrow(refusal);
    expect([...new Uint8Array(scratch)]).toEqual([9, 9, 9, 9]);
  });

  test('an ArrayBuffer subclass is copied by its own slice, which copies what is left of a source the species shrank', () => {
    class Shrunk extends ArrayBuffer {}
    const source = new Shrunk(4, { maxByteLength: 4 });
    new Uint8Array(source).set([1, 2, 3, 4]);
    withSpecies(Shrunk, function (length: number) {
      (source as any).resize(2);
      return new Shrunk(length);
    });
    expect([...new Uint8Array(deepClone(source))]).toEqual([1, 2, 0, 0]);
  });

  test("the bytes are written after the class's constructor runs, so one that fills its view does not overwrite them", () => {
    class Filling extends Uint8Array {
      constructor(...args: [ArrayBuffer, number, number]) {
        super(...args);
        this.fill(255);
      }
    }
    const original = new Filling(new ArrayBuffer(2), 0, 2);
    original.set([5, 6]);
    expect([...deepClone(original)]).toEqual([5, 6]);
  });

  test('a copy whose buffer the species detached is refused', () => {
    class Detaching extends Uint8Array {}
    withSpecies(
      Detaching,
      function (buffer: ArrayBuffer, offset: number, length: number) {
        const copy = new Detaching(buffer, offset, length);
        structuredClone(buffer, { transfer: [buffer] });
        return copy;
      },
    );
    expect(() => deepClone(new Detaching(0))).toThrow(refusal);
  });

  test('a per-instance prototype layer over a class is refused unless the species returns a copy with that same layer', () => {
    class Labeled extends Uint8Array {}
    const layer = Object.create(Labeled.prototype, {
      label: { value: 'instance' },
    }) as object;
    withSpecies(
      Labeled,
      function (buffer: ArrayBuffer, offset: number, length: number) {
        return Object.setPrototypeOf(
          new Labeled(buffer, offset, length),
          layer,
        ) as Labeled;
      },
    );
    const clone = deepClone(
      Object.setPrototypeOf(new Labeled([4]), layer) as Labeled,
    );
    expect(Reflect.getPrototypeOf(clone)).toBe(layer);
    expect([...clone]).toEqual([4]);
  });

  test('per-instance prototype layers over a class, whatever they hold, are refused rather than cloned as the class without them', () => {
    class Bytes extends Uint8Array {
      public bytes(): number {
        return 1;
      }
    }
    for (const layer of [
      Object.create(Bytes.prototype) as object,
      Object.create(Bytes.prototype, {
        constructor: { value: Bytes },
      }) as object,
      Object.create(Bytes.prototype, {
        constructor: { value: { [Symbol.species]: Bytes } },
      }) as object,
      Object.create(Bytes.prototype, {
        label: { value: 'instance' },
      }) as object,
      Object.create(Bytes.prototype, {
        summary: { get: () => 'summary' },
      }) as object,
    ]) {
      expect(() =>
        deepClone(Object.setPrototypeOf(new Bytes([1]), layer) as Bytes),
      ).toThrow(refusal);
    }

    // A class with no methods may still set fields: the base type is refused.
    const Empty = withSpecies(class extends Uint8Array {}, Uint8Array);
    expect(() => deepClone(new Empty([3]))).toThrow(refusal);
  });

  test("a class's fields and private state are kept, and its constructor sees the bytes it is built over", () => {
    class Packet extends Uint8Array {
      #token = 7;
      public ready = (): boolean => true;
      public static tokenOf(packet: Packet): number {
        return packet.#token;
      }
    }
    const packet = new Packet([1, 2]);
    const clone = deepClone(packet);
    expect(clone.ready()).toBe(true);
    expect(Packet.tokenOf(clone)).toBe(7);

    // Its species the base type: the fields would be lost, so it is refused.
    const Losing = withSpecies(
      class extends Uint8Array {
        public ready = (): boolean => true;
      },
      Uint8Array,
    );
    expect(() => deepClone(new Losing([1]))).toThrow(refusal);

    class Framed extends Uint8Array {
      constructor(...args: [ArrayBuffer, number, number]) {
        super(...args);
        if (this.length > 0 && this[0] !== 0x7f) {
          throw new TypeError('not a frame');
        }
      }
    }
    const frame = new Framed(new Uint8Array([0x7f, 1]).buffer, 0, 2);
    expect([...deepClone(frame)]).toEqual([0x7f, 1]);
  });

  test("the copy holds the bytes read once, whatever the source or the class's constructor does meanwhile, so its cached fields and bytes agree", () => {
    const held: { source?: Uint8Array } = {};
    class Packet extends Uint8Array {
      public readonly header: number;
      constructor(...args: [ArrayBuffer, number, number]) {
        super(...args);
        this.header = this.length > 0 ? this[0] : -1;
      }
    }
    withSpecies(Packet, function (...args: [ArrayBuffer, number, number]) {
      const copy = new Packet(...args);
      // The source written after the constructor read the header.
      (held.source as Uint8Array)[0] = 9;
      return copy;
    });
    held.source = new Packet(new Uint8Array([3, 4]).buffer, 0, 2);
    const packet = deepClone(held.source as Packet);
    expect(packet.header).toBe(3);
    expect([...packet]).toEqual([3, 4]);

    const growable = new (SharedArrayBuffer as any)(4, {
      maxByteLength: 8,
    }) as SharedArrayBuffer;
    class Filling extends Uint8Array {}
    withSpecies(Filling, function (...args: [ArrayBuffer, number, number]) {
      const copy = new Filling(...args);
      copy.fill(255);
      return copy;
    });
    const tracking = new Filling(growable as unknown as ArrayBuffer);
    tracking.set([1, 2, 3, 4]);
    expect([...deepClone(tracking)]).toEqual([1, 2, 3, 4]);
  });

  test("the snapshot is not built through Uint8Array's own species", () => {
    class Own extends Uint8Array {}
    withSpecies(Own, Own);
    const own = new Own([1, 2]);
    Object.defineProperty(Uint8Array, Symbol.species, {
      get: () => Uint16Array,
      configurable: true,
    });

    try {
      expect([...deepClone(own)]).toEqual([1, 2]);
    } finally {
      Reflect.deleteProperty(Uint8Array, Symbol.species);
    }
  });
});
