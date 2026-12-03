import { defineEntry } from './define-entry';
import { forEachOwnIndex, isIndexKey, SPARSE_RUN } from './array-indices';

/**
 * The most entries an array handed over to be copied may say it holds - a header value, a
 * trust store, an allowlist or a filter's list. Walked by index, a sparse array's length
 * is the cost, not its entries: `v.length = 2 ** 32 - 1` would hold the thread for
 * minutes, here and in every check of the copy after.
 */
export const MAX_COPIED_ARRAY_LENGTH = 2 ** 24;

/**
 * `array`'s length, refused with a `TypeError` naming `label` unless it is one an array
 * can have, and no more than `maxLength`. An array's own length always is one; a
 * `Proxy`'s is whatever its trap answers, and one that is not - `Infinity`, `1.5`, `'3'` -
 * would read on without end, past the list, or fail in the engine's own words.
 */
export function readArrayLength(
  array: readonly unknown[],
  label: string,
  maxLength = 2 ** 32 - 1,
): number {
  return assertArrayLength(array.length, label, maxLength);
}

/** The refusals {@link assertArrayLength} raised, told from a throw out of caller code. */
const lengthRefusals = new WeakSet<Error>();

/**
 * Whether `error` is a length refusal of {@link readArrayLength} or
 * {@link assertArrayLength}, rather than a throw from the caller's own `length` getter or
 * `Proxy` trap read alongside it.
 */
export function isArrayLengthRefusal(error: unknown): error is TypeError {
  return error instanceof Error && lengthRefusals.has(error);
}

/** `length` as {@link readArrayLength} holds an array's, for one already read. */
export function assertArrayLength(
  length: unknown,
  label: string,
  maxLength = 2 ** 32 - 1,
): number {
  if (
    typeof length !== 'number' ||
    !Number.isInteger(length) ||
    length < 0 ||
    length > 2 ** 32 - 1
  ) {
    throw refusal(new TypeError(`${label} has no array length`));
  }

  if (length > maxLength) {
    throw refusal(
      new TypeError(
        `${label} has a length over ${String(maxLength)} (got ${String(length)})`,
      ),
    );
  }

  return length;
}

function refusal(error: TypeError): TypeError {
  lengthRefusals.add(error);
  return error;
}

/**
 * A caller's array copied one level deep - its items, a nested object among them, kept as
 * they are - and any other value as it is. The rule for a caller's array a module keeps:
 * a header value, a trust store or a domain allowlist.
 *
 * By index, each item read once, so nothing of the caller's array is consulted: not its
 * own `constructor`, which `slice` builds the copy through, nor a `Symbol.iterator`, which
 * a spread runs. A hole stays a hole - one an Array subclass's or other prototype fills
 * included, as only its own entries are read (see {@link forEachOwnIndex}) - so a check
 * that reads every index reads it as the `undefined` it is. One that an index put on
 * `Array.prototype` or `Object.prototype` fills (prototype pollution) is written as an
 * own `undefined` instead (see {@link coverInheritedHoles}), since the copy, a plain
 * array, inherits from them too, and `map`, `some`, `filter` and a `for...of` would read
 * that index through the hole. Every entry is defined on the copy, never assigned, so an
 * index those prototypes hold as a setter or a read-only value can neither swallow an
 * entry nor make the copy throw.
 * Past enough holes the rest are read by its own keys (see {@link forEachOwnIndex}), and a
 * copy longer than {@link SPARSE_RUN} holds only the entries it was given (see
 * {@link newArrayCopy}), so one entry in a list at the copy cap does not cost 128 MiB.
 * A length an array cannot have, or one over {@link MAX_COPIED_ARRAY_LENGTH}, is refused
 * (see {@link readArrayLength}).
 */
export function copyArrayValue<V>(value: V, label = 'A list'): V {
  if (!Array.isArray(value)) {
    return value;
  }

  const source: unknown[] = value;
  const length = readArrayLength(source, label, MAX_COPIED_ARRAY_LENGTH);
  const copy = newArrayCopy(length);
  let entries = 0;
  forEachOwnIndex(source, length, (index) => {
    defineEntry(
      copy as unknown as Record<string, unknown>,
      index,
      source[index],
    );
    entries++;
  });
  lengthenArrayCopy(copy, length);

  if (entries < length) {
    coverInheritedHoles(copy);
  }

  return copy as V;
}

/**
 * Writes an own `undefined` at each hole of `copy` that an index on this realm's
 * `Array.prototype` or `Object.prototype` fills, so the copy reads as it would were
 * neither polluted. Only those prototypes' own index keys are listed, not the copy's
 * holes, so a sparse copy is not walked.
 */
function coverInheritedHoles(copy: unknown[]): void {
  for (const prototype of [Array.prototype, Object.prototype]) {
    for (const key of Reflect.ownKeys(prototype)) {
      if (
        isIndexKey(key) &&
        Number(key) < copy.length &&
        !Object.hasOwn(copy, key)
      ) {
        defineEntry(copy as unknown as Record<string, unknown>, key, undefined);
      }
    }
  }
}

/**
 * The entries `list` holds as its own, in order, its holes passed over - those any
 * prototype fills included (see {@link forEachOwnIndex}) - as a dense array with none,
 * which no index put on a shared prototype later reaches into either. For a list whose
 * holes mean nothing, such as an allowlist. Its length is refused as
 * {@link copyArrayValue} refuses one.
 */
export function copyOwnEntries(list: unknown[], label = 'A list'): unknown[] {
  const length = readArrayLength(list, label, MAX_COPIED_ARRAY_LENGTH);
  const entries: unknown[] = [];
  forEachOwnIndex(list, length, (index) => {
    defineEntry(
      entries as unknown as Record<string, unknown>,
      entries.length,
      list[index],
    );
  });

  return entries;
}

/**
 * A new array to copy `length` entries into: allocated whole up to {@link SPARSE_RUN},
 * and empty past it, since V8 allocates `new Array(length)` whole, as JavaScriptCore
 * does. Brought to `length` by {@link lengthenArrayCopy} once its entries are written.
 */
export function newArrayCopy(length: number): unknown[] {
  return length <= SPARSE_RUN ? new Array(length) : [];
}

/**
 * `copy` lengthened to `length` when its entries stop short of it, without allocating
 * the holes: its last index is written and deleted, which makes it a sparse array first,
 * where setting `length` on its own makes V8 allocate every hole up to it. The last
 * index, not one past it, so a length of `2 ** 32 - 1` is reached too.
 */
export function lengthenArrayCopy(copy: unknown[], length: number): void {
  if (copy.length < length) {
    copy[length - 1] = undefined;
    Reflect.deleteProperty(copy, length - 1);
  }
}
