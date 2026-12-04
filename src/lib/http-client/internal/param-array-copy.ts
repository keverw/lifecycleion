import { defineEntry } from '../../internal/define-entry';
import { lengthenArrayCopy } from '../../internal/array-copy';

/** The longest length an array can have. */
const MAX_ARRAY_LENGTH = 2 ** 32 - 1;

/**
 * A `.params()` array value copied one level deep as `qs` reads it: every own enumerable
 * key, each read once - an index, or a name set on the array (`a[extra]=y`) - so the copy
 * serializes as the caller's array would have, in the order it lists them (see
 * {@link inKeyOrder}). A hole is not a key, so it stays a hole. The copy keeps the
 * array's prototype, length (its trailing holes unallocated) and own `constructor`, so one `qs` writes as a buffer - its `constructor`'s
 * `isBuffer` says it is one, as an `Array` subclass's may - is still one, told at `send()`
 * with the rest of the query, and joins to the same text, trailing holes included.
 */
export function copyParamArrayValue<V>(value: V): V {
  if (!Array.isArray(value)) {
    return value;
  }

  const source = value as unknown as Record<string, unknown>;
  const keys = Object.keys(source);
  const copy = [] as unknown as Record<string, unknown>;
  for (const key of keys) {
    defineEntry(copy, key, source[key]);
  }

  // Its own `length` and a non-enumerable own `constructor` read by descriptor: no
  // `get` trap runs for them, and the copy keeps what `send()` tells a buffer by, kept off
  // the query's keys as the original keeps it.
  const length: unknown = Reflect.getOwnPropertyDescriptor(
    source,
    'length',
  )?.value;
  if (
    typeof length === 'number' &&
    Number.isInteger(length) &&
    length <= MAX_ARRAY_LENGTH
  ) {
    lengthenArrayCopy(copy as unknown as unknown[], length);
  }
  const constructor = Reflect.getOwnPropertyDescriptor(source, 'constructor');
  if (constructor !== undefined && constructor.enumerable !== true) {
    // Its own fields on no prototype, so no `get` or `set` on `Object.prototype` is read
    // as part of it.
    Object.defineProperty(copy, 'constructor', {
      // eslint-disable-next-line @typescript-eslint/naming-convention
      __proto__: null,
      ...constructor,
    } as PropertyDescriptor);
  }
  Reflect.setPrototypeOf(copy, Reflect.getPrototypeOf(source));

  return inKeyOrder(copy, keys) as V;
}

/**
 * `copy`, an object or array just filled with `keys` in turn, listing them in that order:
 * itself when it already does, as it does unless `keys` puts an index after a name or
 * after a larger index - a `Proxy` may list its own that way, while an ordinary object
 * lists its index keys first, in ascending order - and otherwise a `Proxy` over it that
 * lists them so, as `qs` would have read the source.
 */
export function inKeyOrder<T extends object>(
  copy: T,
  keys: readonly string[],
): T {
  const listed = Object.keys(copy);
  if (listed.every((key, index) => key === keys[index])) {
    return copy;
  }

  // Its other own keys - an array's `length`, and a `constructor` a copy keeps - must be
  // listed too, as a `Proxy` must list a property it cannot let go. They are not
  // enumerable, so `qs` still writes no entry for them.
  const listedKeys = new Set(keys);
  const ownKeys = [
    ...keys,
    ...Reflect.ownKeys(copy).filter(
      (key) => typeof key !== 'string' || !listedKeys.has(key),
    ),
  ];
  return new Proxy(copy, { ownKeys: () => ownKeys });
}
