import {
  MAX_PARAM_DEPTH,
  MAX_PARAM_ENTRIES,
  PARAM_DEPTH_EXCEEDED_MESSAGE,
  PARAM_ENTRIES_EXCEEDED_MESSAGE,
} from './param-check';

/**
 * A member not read: a function's `constructor`, which `qs` does not ask whether it is a
 * buffer, or the `isBuffer` of a falsy `constructor`, which `qs` does not read.
 */
export const NOT_READ: unique symbol = Symbol('not read');

/** The entries a walk of `.params()` values has counted (see `MAX_PARAM_ENTRIES`). */
export interface ParamEntryCount {
  entries: number;
}

/** What each {@link CapturedParamBuffer} stands for, kept off the object itself. */
const captured = new WeakMap<
  CapturedParamBuffer,
  { text: string; entries: number }
>();

/**
 * A value `qs` writes as a buffer, captured as the text `qs` would write for it: `qs`
 * takes this for a buffer too, by its class's `isBuffer`, and writes it as that text,
 * percent-encoded, so the query is the one the original would have made, read once. It
 * holds no own keys, so nothing walks into it, and carries the entries its coercion
 * counted, which the query's snapshot counts again (see {@link capturedEntries}).
 */
export class CapturedParamBuffer {
  constructor(text: string, entries: number) {
    captured.set(this, { text, entries });
    Object.freeze(this);
  }

  public static isBuffer(value: unknown): boolean {
    return value instanceof CapturedParamBuffer;
  }

  /** What `qs`'s encoder reads first: never `0`, so the text is always encoded. */
  public get length(): number {
    return 1;
  }

  public toString(): string {
    return captured.get(this)?.text ?? '';
  }
}

/** The entries `capture`'s coercion counted, past the limit for one that went over it. */
export function capturedEntries(capture: CapturedParamBuffer): number {
  return captured.get(capture)?.entries ?? 0;
}

/**
 * `.params()` arrays told not to be buffers when they were copied, so the query's
 * snapshot does not ask their `constructor`'s `isBuffer` again, which could answer
 * differently.
 */
const notBufferCopies = new WeakSet<object>();

/** Records `copy` as an array told not to be a buffer (see `notBufferCopies`). */
export function markNotBuffer(copy: object): void {
  notBufferCopies.add(copy);
}

/** Whether `value` was told not to be a buffer when it was copied. */
export function isMarkedNotBuffer(value: object): boolean {
  return notBufferCopies.has(value);
}

/**
 * Whether `qs` takes `value` for a buffer - an object whose `constructor`, read once by
 * the caller, has an `isBuffer` that answers truthy for it: a `Buffer`, or a polyfill's
 * where there is no global one - and if so its capture (see {@link CapturedParamBuffer}).
 * `isBuffer` is the member read off `constructor` ({@link NOT_READ} when none was), so a
 * copy of `constructor` does not read it again. `depth` is where `value` sits, and
 * `count` the walk's entries, which an array the coercion joins counts against.
 */
export function readParamBuffer(
  value: object,
  constructor: unknown,
  depth: number,
  count: ParamEntryCount,
): { capture: CapturedParamBuffer | undefined; isBuffer: unknown } {
  if (constructor === NOT_READ || !constructor) {
    return { capture: undefined, isBuffer: NOT_READ };
  }

  const isBuffer: unknown = (constructor as { isBuffer?: unknown }).isBuffer;
  const capture =
    typeof isBuffer === 'function' &&
    Reflect.apply(isBuffer, constructor, [value])
      ? captureParamBuffer(value, depth, count)
      : undefined;
  return { capture, isBuffer };
}

/**
 * A buffer's capture, read as the installed `qs` (6.17) encoder reads it: its `length`
 * first, and an empty one as `String` of it, else `String` of the value its `toCoercible`
 * makes of it (see {@link qsCoercible}), so one with no way to be a string - on a null
 * prototype, say - is written as `qs` writes it. Its text is encoded either way: `qs`
 * writes an empty buffer's text unencoded, which would let a `#` or `&` in it end the
 * query or start another pair.
 */
function captureParamBuffer(
  value: object,
  depth: number,
  count: ParamEntryCount,
): CapturedParamBuffer {
  const before = count.entries;
  if ((value as { length?: unknown }).length === 0) {
    // eslint-disable-next-line @typescript-eslint/no-base-to-string -- a buffer's own `toString`, reached by `String` as `qs` reaches it
    return new CapturedParamBuffer(String(value), 0);
  }

  const text = String(qsCoercible(value, undefined, depth, count));
  return new CapturedParamBuffer(text, count.entries - before);
}

/**
 * `value` as the installed `qs` (6.17) coerces it before `String`, in its order and with
 * its reads: any primitive as it is, an object with a `Symbol.toPrimitive` or a
 * `toString` as it is, an array that joins as arrays do with each element coerced (one
 * met again inside itself as `''`), else the primitive its `valueOf` answers, as text,
 * else its `Object.prototype.toString` tag (`[object Object]`). An array's elements sit a
 * level below it and count as entries, so a nesting past `MAX_PARAM_DEPTH`, or more than
 * `MAX_PARAM_ENTRIES` in all, is refused with the query's own `RangeError` rather than
 * walked without bound.
 */
function qsCoercible(
  value: unknown,
  joining: Set<object> | undefined,
  depth: number,
  count: ParamEntryCount,
): unknown {
  if (!value || (typeof value !== 'object' && typeof value !== 'function')) {
    return value;
  }

  const object = value as {
    toString?: unknown;
    valueOf?: unknown;
    join?: unknown;
    [Symbol.toPrimitive]?: unknown;
  };
  // Read once, as `qs` reads it: `String` reads it again to call it.
  const toPrimitive = object[Symbol.toPrimitive];
  if (toPrimitive !== undefined && toPrimitive !== null) {
    return value;
  }

  if (
    Array.isArray(value) &&
    object.toString === Array.prototype.toString &&
    object.join === Array.prototype.join
  ) {
    const ancestors = joining ?? new Set<object>();
    if (ancestors.has(value)) {
      return '';
    }
    ancestors.add(value);
    const items = value as unknown[];
    let copy: unknown[] | undefined;
    for (let index = 0; index < items.length; index += 1) {
      if (depth + 1 > MAX_PARAM_DEPTH) {
        throw new RangeError(PARAM_DEPTH_EXCEEDED_MESSAGE);
      }
      count.entries += 1;
      if (count.entries > MAX_PARAM_ENTRIES) {
        throw new RangeError(PARAM_ENTRIES_EXCEEDED_MESSAGE);
      }
      const item = items[index];
      const coerced = qsCoercible(item, ancestors, depth + 1, count);
      if (!copy && coerced !== item) {
        copy = [];
        for (let earlier = 0; earlier < index; earlier += 1) {
          copy[earlier] = items[earlier];
        }
      }
      if (copy) {
        copy[index] = coerced;
      }
    }
    ancestors.delete(value);
    return copy ?? value;
  }

  if (typeof object.toString === 'function') {
    return value;
  }

  const valueOf = object.valueOf;
  if (typeof valueOf === 'function') {
    const primitive: unknown = Reflect.apply(valueOf, value, []);
    if (
      !primitive ||
      (typeof primitive !== 'object' && typeof primitive !== 'function')
    ) {
      return String(primitive);
    }
  }

  return Object.prototype.toString.call(value);
}
