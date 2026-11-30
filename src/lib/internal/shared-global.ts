/**
 * The value every bundled copy of the library in a realm shares under `key` on
 * `globalThis`: the one a copy installed first, or `create()`, installed now. Each entry
 * point is built with its own copy of every internal module, so state kept in a module
 * would otherwise be kept once per entry point, and once per installed copy of the
 * library.
 *
 * The slot is read as an own data property, so an accessor someone put there is never
 * invoked. A value `isValid` refuses is replaced. A global that refuses the slot -
 * non-extensible, or a non-configurable property under the key - leaves this copy with a
 * value of its own.
 *
 * Read once, when a module loads: a copy keeps the value it found. Version `key`
 * (`lifecycleion.<name>.v1`), and change the version whenever the value's shape or meaning
 * changes, so copies of different releases never share a value one of them misreads. A
 * value whose meaning is what this release's code computes - a cache - is keyed by the
 * release too (`@${LIBRARY_VERSION}`, see `library-version.ts`), so it is shared only by
 * copies of one release; state every copy must agree on, whatever its release, is not.
 */
export function sharedGlobal<T>(
  key: symbol,
  isValid: (value: unknown) => value is T,
  create: () => T,
): T {
  const created = create();

  try {
    const existing: unknown = Object.getOwnPropertyDescriptor(
      globalThis,
      key,
    )?.value;

    if (isValid(existing)) {
      return existing;
    }

    Object.defineProperty(globalThis, key, {
      value: created,
      configurable: true,
    });
  } catch {
    // A global that refuses the slot: this copy keeps a value of its own.
  }

  return created;
}
