/**
 * Deep clone utility
 *
 * Creates a deep copy of a value, cloning nested structures to any depth. Handles most
 * common data types including objects, arrays, dates, regexes, errors, Maps, Sets, boxed
 * primitives, buffers and typed arrays.
 *
 * Note: Functions, and `JSON.rawJSON` values, are returned by reference (not cloned). Circular references are
 * detected, and each reaches the one clone of what it pointed at.
 */

import { MAX_PROTOTYPE_DEPTH } from './internal/prototype-depth';
import { defineEntry } from './internal/define-entry';
import {
  holdsOwnIndex,
  indicesFrom,
  isIndexKey,
  isMostlyHoles,
  walksOnByIndex,
  WALKED_HOLES_PER_ENTRY,
  readCopiedIndex,
} from './internal/array-indices';
import type { FillCheckpoint } from './internal/array-indices';
import {
  lengthenArrayCopy,
  MAX_COPIED_ARRAY_LENGTH,
  newArrayCopy,
  readArrayLength,
} from './internal/array-copy';
import { isDOMExceptionInstance } from './internal/dom-exception';
import {
  arrayBufferKindOf,
  hasBufferTagInChain,
  isResizableBuffer,
  typedArrayNameOf,
  assertTypedArrayInBounds,
  plainBytesView,
} from './internal/binary-view';

/** Options for {@link deepClone}. */
export interface DeepCloneOptions {
  /**
   * Named keys copied from every array, at any depth, when the array holds them as its
   * own - `meta` on an array tagged with `arr.meta = {...}`, say. Each value is cloned.
   * Only these keys are looked up: an array's other named entries are not listed, which
   * would cost a large array many times its clone. `length` and an index (`'0'`) are
   * passed over: every clone sets its own length and copies its indices. A regex match
   * result's `index`, `input`, `groups` and `indices` are copied without being listed.
   */
  arrayKeys?: readonly string[];
}

/** What one `deepClone` call carries through its walk. */
interface CloneState {
  seen: WeakMap<object, unknown>;
  arrayKeys: readonly string[];
  /**
   * The containers being filled, innermost last. A container met is made, registered and
   * pushed, and the walk fills the innermost one an entry at a time, so a container's
   * entries are read as soon as it is met, before the entries after it in its parent -
   * the order a recursive clone, and `structuredClone`, read in - while the nesting depth
   * is bounded by memory, not the call stack.
   */
  frames: Frame[];
  /** This realm's `SharedArrayBuffer`, looked up once per call for the buffer check. */
  SharedBuffer: (new () => object) | undefined;
  /** How many plain objects and frame steps are filling by recursion (see {@link RECURSION_LIMIT}). */
  depth: number;
}

/**
 * A container being filled: `step` copies its entries until one opens a container of its
 * own - whose frame then goes first - and answers `false` once it has none left.
 */
interface Frame {
  step(state: CloneState): boolean;
}

/** The named entries `exec` and `match` give a match result. */
const MATCH_RESULT_KEYS: readonly string[] = [
  'index',
  'input',
  'groups',
  'indices',
];

/**
 * How many plain objects deep a clone fills by recursion, the fastest way to fill one,
 * before it fills them as frames instead: deep enough for any ordinary value, and a small
 * share of the call stack even when an array, `Map`, `Set` or error sits between each
 * object and the next - each adds calls of its own between the two - so a clone called
 * from deep in a stack does not overflow it.
 */
const RECURSION_LIMIT = 250;

/**
 * Deep clone an object or value
 *
 * @param obj - The value to clone
 * @param options - See {@link DeepCloneOptions}
 * @returns A deep clone of the input value
 */
export function deepClone<T>(obj: T, options?: DeepCloneOptions | null): T {
  // An object, a function, `null` or absent, as `structuredClone` takes its options:
  // anything else - the index `map` passes as a second argument - is refused in this
  // module's words rather than read as no options.
  const given: unknown = options;
  if (
    given !== undefined &&
    given !== null &&
    typeof given !== 'object' &&
    typeof given !== 'function'
  ) {
    throw new TypeError('deepClone: options must be an object');
  }

  const state: CloneState = {
    seen: new WeakMap(),
    arrayKeys: readArrayKeys(
      (given as DeepCloneOptions | null | undefined)?.arrayKeys,
    ),
    frames: [],
    SharedBuffer: globalConstructor('SharedArrayBuffer'),
    depth: 0,
  };
  const result = cloneValue(obj, state);
  fillFrames(state, 0);

  return result;
}

/**
 * Fill the frames above `base`, innermost first, until none is left above it. Each step
 * counts against the recursion budget, as a plain object being filled does: a plain
 * object a frame's entry holds is filled by recursion inside that step, so a chain that
 * alternates objects with arrays, `Map`s, `Set`s, errors or patterns would otherwise add
 * calls the budget does not see.
 */
function fillFrames(state: CloneState, base: number): void {
  const { frames } = state;

  while (frames.length > base) {
    state.depth++;
    const isFilling = (frames.at(-1) as Frame).step(state);
    state.depth--;
    if (!isFilling) {
      frames.pop();
    }
  }
}

/**
 * `arrayKeys` read once, into a list of this module's own: a string array or absent,
 * anything else a `TypeError`. `length` and an index (`'0'`) are left out - every clone
 * sets its own length and copies its own indices, each read once.
 */
function readArrayKeys(arrayKeys: unknown): readonly string[] {
  if (arrayKeys === undefined) {
    return [];
  }

  if (!Array.isArray(arrayKeys)) {
    throw new TypeError(
      'deepClone: options.arrayKeys must be an array of strings',
    );
  }

  const keys: string[] = [];
  // Told apart by a set, so a long list is read in one pass rather than searched per key.
  const seenKeys = new Set<string>();
  // By index, not `for...of`, and to the length read once: a caller's array is read
  // without running its iterator, and a length that grows cannot keep the loop going.
  const length = readArrayLength(
    arrayKeys,
    'deepClone: options.arrayKeys',
    MAX_COPIED_ARRAY_LENGTH,
  );
  for (let index = 0; index < length; index++) {
    // Its own entries only: a hole, one its prototype fills included, is no key.
    const key: unknown = readCopiedIndex(arrayKeys, index);

    if (typeof key !== 'string') {
      throw new TypeError(
        'deepClone: options.arrayKeys must be an array of strings',
      );
    }

    if (key !== 'length' && !isIndexKey(key) && !seenKeys.has(key)) {
      seenKeys.add(key);
      keys.push(key);
    }
  }

  return keys;
}

/**
 * `value`'s clone: a primitive as it is, a value already met as its one clone, and any
 * other object made - registered before its entries are filled, so a circular reference
 * finds it - with a frame pushed to fill its entries.
 *
 * A built-in type is told by its internal slot, through this realm's intrinsic methods,
 * so one from another realm (a `vm` context, an iframe) is cloned as this realm's, and a
 * fake - `Object.create(Map.prototype)`, a `Proxy` over a `Map` - holds no slot and is
 * cloned as a plain object. The slot is asked about only for a value that could hold it:
 * one whose chain holds the type's prototype, or one from another realm that is not a
 * plain object there. This realm's plain objects are told by their prototype alone, and
 * another realm's by their prototype being that realm's root.
 */
function cloneValue<T>(obj: T, state: CloneState): T {
  if (obj === null || typeof obj !== 'object') {
    return obj;
  }

  // Every clone is an object, so `undefined` means not met yet.
  const known = state.seen.get(obj);
  if (known !== undefined) {
    return known as T;
  }

  // A typed array or `DataView`: a copy of the bytes it covers, so a small view of a
  // large buffer - a `subarray` of a file read whole - does not copy the buffer behind it.
  // Two views of one buffer, or a view and its buffer, do not share memory in the clone.
  if (ArrayBuffer.isView(obj)) {
    return remember(state.seen, obj, cloneViewInBounds(obj));
  }

  if (Array.isArray(obj)) {
    const source = obj as unknown[];
    // A `Proxy`'s length is whatever its trap answers: one an array cannot have is refused.
    const length = readArrayLength(source, 'deepClone: an array');
    // Brought to its length once its entries are written (see `ArrayFrame`), so a long
    // sparse array's holes are not allocated.
    const cloned = remember<unknown[]>(state.seen, obj, newArrayCopy(length));
    state.frames.push(new ArrayFrame(source, cloned, length));
    return cloned as T;
  }

  // A plain object - on this realm's `Object.prototype` or none - that is no error: none
  // of the checks below could tell it as anything else, so it skips them all. An error
  // moved onto either prototype is still one to `Error.isError`, and goes on to them.
  const prototype = Reflect.getPrototypeOf(obj);
  // A `JSON.rawJSON` value - frozen, with no prototype - is returned as it is, as a
  // primitive is: copied, it would lose the slot that makes `JSON.stringify` write its
  // text, and be written as a `{ rawJSON }` object.
  if (prototype === null && isRawJSONValue(obj)) {
    return obj;
  }
  if (
    (prototype === Object.prototype || prototype === null) &&
    !hasErrorSlot(obj)
  ) {
    return clonePlainObject(obj, prototype, state) as T;
  }

  // An `ArrayBuffer` or `SharedArrayBuffer`: copied whole into a new one of its kind.
  const bufferKind = bufferKindOf(obj, state.SharedBuffer);
  if (bufferKind !== undefined) {
    return remember(state.seen, obj, copyBuffer(obj, bufferKind));
  }

  const foreignTypes = foreignBuiltInTypes(obj);
  const builtIn = cloneBuiltIn(obj, foreignTypes, state);
  if (builtIn !== undefined) {
    return builtIn as T;
  }

  if (isError(obj, foreignTypes)) {
    return cloneError(obj, state) as T;
  }

  return clonePlainObject(obj, prototype, state) as T;
}

/**
 * Whether `value` is a `JSON.rawJSON` value, told by its internal slot - so from any realm,
 * and a `Proxy` over one is not - where the runtime has them.
 */
function isRawJSONValue(value: object): boolean {
  const { isRawJSON } = JSON as unknown as {
    isRawJSON?: (candidate: unknown) => boolean;
  };
  return typeof isRawJSON === 'function' && isRawJSON(value);
}

/**
 * Whether `value` is an error to `Error.isError`, where the runtime has it - which
 * {@link isError} asks first. Without it, an error is told by `instanceof Error`, which
 * an object on `Object.prototype` or none never is.
 */
function hasErrorSlot(value: object): boolean {
  const isErrorSlot = (Error as { isError?: (value: unknown) => boolean })
    .isError;

  return typeof isErrorSlot === 'function' && isErrorSlot(value);
}

/** The built-in types another realm's value is asked about by slot. */
const FOREIGN_BUILT_IN_TYPES: readonly string[] = [
  'Date',
  'RegExp',
  'Map',
  'Set',
  'Number',
  'String',
  'Boolean',
  'BigInt',
  'Symbol',
  'DOMException',
];

/** No built-in type: this realm's values, and another realm's plain objects. */
const NO_FOREIGN_TYPES: readonly string[] = [];

/**
 * For a value from another realm - its chain holds no `Object.prototype` of this one -
 * the built-in types whose prototypes, in some realm, its chain holds: each of
 * {@link FOREIGN_BUILT_IN_TYPES} named by a prototype's own `constructor` and name, read
 * by descriptor so no getter runs. Every one is kept, not just the first, since a class
 * can take a built-in's name (`class Date extends Map`): each is asked about by slot, and
 * only the one the value has a slot for answers. None for this realm's values, nor for
 * another realm's plain objects and class instances, which are then never asked about by
 * slot.
 */
function foreignBuiltInTypes(obj: object): readonly string[] {
  if (obj instanceof Object) {
    return NO_FOREIGN_TYPES;
  }

  let types: string[] | undefined;
  let prototype = Reflect.getPrototypeOf(obj);

  // A realm's root - the prototype with none past it - is no built-in type's prototype.
  while (prototype !== null) {
    const next = Reflect.getPrototypeOf(prototype);
    if (next === null) {
      break;
    }

    const name = basePrototypeName(prototype);
    if (name !== undefined && FOREIGN_BUILT_IN_TYPES.includes(name)) {
      (types ??= []).push(name);
    }

    prototype = next;
  }

  return types ?? NO_FOREIGN_TYPES;
}

/**
 * A plain object's clone - on a null prototype when the original has one, as a match
 * result's `groups` does, so such a clone inherits nothing either; any other prototype is
 * not kept - with its own enumerable properties, each read once when its turn comes, a
 * getter's value included; one deleted before its turn is passed over. Filled here, by
 * recursion, up to {@link RECURSION_LIMIT} deep - the frames a value of it opens filled
 * before its next key is read, so the read order is a recursive clone's - and past that
 * by an {@link ObjectFrame}.
 */
function clonePlainObject(
  obj: object,
  prototype: object | null,
  state: CloneState,
): object {
  const cloned = remember<Record<string, unknown>>(
    state.seen,
    obj,
    prototype === null ? Object.create(null) : {},
  );

  if (state.depth >= RECURSION_LIMIT) {
    state.frames.push(new ObjectFrame(obj, cloned));
    return cloned;
  }

  state.depth++;
  const base = state.frames.length;

  // By `for...in`, which lists no array of keys: a frame, which stops part-way, lists
  // them with `Object.keys` instead.
  for (const key in obj) {
    copyOwnEntry(obj, cloned, key, state);

    if (state.frames.length > base) {
      fillFrames(state, base);
    }
  }

  state.depth--;
  return cloned;
}

/**
 * `source`'s entry `key`, read once and cloned, set as `target`'s - unless `source` no
 * longer holds it as its own: one `for...in` reaches on the prototype, or one a getter
 * read before its turn deleted. How {@link clonePlainObject} and an {@link ObjectFrame}
 * each fill a plain object.
 */
function copyOwnEntry(
  source: object,
  target: Record<string, unknown>,
  key: string,
  state: CloneState,
): void {
  if (Object.prototype.hasOwnProperty.call(source, key)) {
    assignEntry(
      target,
      key,
      cloneValue((source as Record<string, unknown>)[key], state),
    );
  }
}

/**
 * `value` set as `target`'s `key`: an own `__proto__` key (`JSON.parse` makes one) is
 * defined, not assigned, which would reparent the clone instead of copying it. Every other
 * key is assigned onto the fresh clone, which holds none yet: defining each costs several
 * times as much.
 */
function assignEntry(
  target: Record<string, unknown>,
  key: string,
  value: unknown,
): void {
  if (key === '__proto__') {
    defineEntry(target, key, value);
  } else {
    target[key] = value;
  }
}

/**
 * The clone of a `Date`, `RegExp`, `Map`, `Set` or boxed primitive, of this realm's type -
 * a subclass's instance as its base type's - or `undefined` for anything else. Only its
 * value or entries are copied, not other own properties it carries.
 */
function cloneBuiltIn(
  obj: object,
  foreignTypes: readonly string[],
  state: CloneState,
): object | undefined {
  if (obj instanceof Date || foreignTypes.includes('Date')) {
    const time = callIntrinsic(Date.prototype, 'getTime', obj);
    if (typeof time === 'number') {
      return remember(state.seen, obj, new Date(time));
    }
  }

  if (obj instanceof RegExp || foreignTypes.includes('RegExp')) {
    const cloned = cloneRegExp(obj);
    if (cloned !== undefined) {
      remember(state.seen, obj, cloned);
      // Copied as it is held, not only when it is a number: matching coerces it, so a
      // `'1'` starts a sticky or global match at index 1, as it does on the original. An
      // object held there (an array matching coerces) is cloned with the rest of the
      // graph, as a frame, so the copy shares nothing with the original, a value reached
      // twice is one copy, and a chain of patterns each held in the last one's
      // `lastIndex` does not recurse.
      const lastIndex: unknown = Reflect.get(obj, 'lastIndex');
      if (lastIndex !== null && typeof lastIndex === 'object') {
        state.frames.push(new LastIndexFrame(lastIndex, cloned));
      } else {
        cloned.lastIndex = lastIndex as number;
      }
      return cloned;
    }
  }

  const mapSize =
    obj instanceof Map || foreignTypes.includes('Map')
      ? getIntrinsic(Map.prototype, 'size', obj)
      : undefined;
  if (typeof mapSize === 'number') {
    const cloned = remember<Map<unknown, unknown>>(state.seen, obj, new Map());
    state.frames.push(new MapFrame(obj, cloned, mapSize));
    return cloned;
  }

  const setSize =
    obj instanceof Set || foreignTypes.includes('Set')
      ? getIntrinsic(Set.prototype, 'size', obj)
      : undefined;
  if (typeof setSize === 'number') {
    const cloned = remember<Set<unknown>>(state.seen, obj, new Set());
    state.frames.push(new SetFrame(obj, cloned, setSize));
    return cloned;
  }

  return cloneBoxedPrimitive(obj, foreignTypes, state);
}

/** The intrinsic flag getters of `RegExp.prototype`, each with the flag it reads. */
const REGEXP_FLAGS: ReadonlyArray<readonly [string, string]> = [
  ['hasIndices', 'd'],
  ['global', 'g'],
  ['ignoreCase', 'i'],
  ['multiline', 'm'],
  ['dotAll', 's'],
  ['unicode', 'u'],
  ['unicodeSets', 'v'],
  ['sticky', 'y'],
];

/**
 * A `RegExp`'s clone, from the source and flags its internal slots hold - read through
 * the intrinsic getters, so neither an own `source` or `flags` it shadows them with nor a
 * `Symbol.match` of its own is read - its `lastIndex` left for the caller to copy;
 * `undefined` for a value without the slot.
 */
function cloneRegExp(obj: object): RegExp | undefined {
  const source = getIntrinsic(RegExp.prototype, 'source', obj);
  if (typeof source !== 'string') {
    return undefined;
  }

  let flags = '';
  for (const [getter, flag] of REGEXP_FLAGS) {
    if (getIntrinsic(RegExp.prototype, getter, obj) === true) {
      flags += flag;
    }
  }

  return new RegExp(source, flags);
}

/**
 * A `Number`, `String`, `Boolean`, `BigInt` or `Symbol` wrapper's clone: a wrapper of
 * this realm around the same primitive, as `structuredClone` makes one.
 */
function cloneBoxedPrimitive(
  obj: object,
  foreignTypes: readonly string[],
  state: CloneState,
): object | undefined {
  // Told by `instanceof` first, so this realm's plain objects pass five cheap checks and
  // build nothing.
  if (
    foreignTypes.length === 0 &&
    !(obj instanceof Number) &&
    !(obj instanceof String) &&
    !(obj instanceof Boolean) &&
    !(obj instanceof BigInt) &&
    !(obj instanceof Symbol)
  ) {
    return undefined;
  }

  const wrappers: ReadonlyArray<{
    readonly prototype: object;
    readonly name: string;
  }> = [Number, String, Boolean, BigInt, Symbol];

  for (const Wrapper of wrappers) {
    if (
      obj instanceof (Wrapper as unknown as typeof Object) ||
      foreignTypes.includes(Wrapper.name)
    ) {
      const primitive = callIntrinsic(Wrapper.prototype, 'valueOf', obj);
      if (primitive !== NO_SLOT) {
        return remember(state.seen, obj, new Object(primitive));
      }
    }
  }

  return undefined;
}

/**
 * A plain object being filled - on a null prototype when the original has one, as a
 * match result's `groups` does, so such a clone inherits nothing either; any other
 * prototype is not kept - with its own enumerable properties, each read once when its
 * turn comes, a getter's value included. One deleted before its turn is passed over.
 */
class ObjectFrame implements Frame {
  private readonly keys: string[];
  private position = 0;

  constructor(
    private readonly source: object,
    private readonly target: Record<string, unknown>,
  ) {
    this.keys = Object.keys(source);
  }

  public step(state: CloneState): boolean {
    const { keys, source, target } = this;
    const depth = state.frames.length;

    while (this.position < keys.length) {
      copyOwnEntry(source, target, keys[this.position++], state);

      if (state.frames.length !== depth) {
        return true;
      }
    }

    return false;
  }
}

/** A `RegExp` clone's `lastIndex`, an object cloned with the rest of the graph. */
class LastIndexFrame implements Frame {
  private isDone = false;

  constructor(
    private readonly source: object,
    private readonly target: RegExp,
  ) {}

  public step(state: CloneState): boolean {
    if (this.isDone) {
      return false;
    }

    this.isDone = true;
    const depth = state.frames.length;
    this.target.lastIndex = cloneValue(this.source, state) as unknown as number;
    return state.frames.length !== depth;
  }
}

/**
 * An array being filled, to the length it had when met, by index - not through an own
 * `Symbol.iterator` - so one that grows while it is read is not followed. Each index it
 * holds as its own is copied, so a hole stays a hole, one emptied before its turn
 * included. Each is told by {@link holdsOwnIndex}, so a prototype swapped in during the
 * walk fills no hole after it; a `Proxy` array's own `has` trap is answered as it
 * answers. Past enough holes the rest is read by its own keys (see {@link isMostlyHoles}),
 * unless the walk goes on by index (see {@link walksOnByIndex}), listed once there, so an
 * index an entry fills after that is not read. Then the named entries: a match result's
 * and `arrayKeys`' - the others are not listed, which would cost a dense array many times
 * its clone.
 */
class ArrayFrame implements Frame {
  private readonly length: number;
  private index = 0;
  private holes = 0;
  private entries = 0;
  /** Where the walk went on by index past enough holes; see `walksOnByIndex`. */
  private checkpoint: FillCheckpoint | undefined;
  /** The indices left past enough holes, read by the array's own keys. */
  private tail: number[] | undefined;
  private tailPosition = 0;
  private named: readonly string[] | undefined;
  private namedPosition = 0;
  private isMatchResult = false;
  /** A match result's `indices`, whose `groups` is copied once its entries are. */
  private indicesGroups: { value: object; copy: unknown[] } | undefined;

  constructor(
    private readonly source: unknown[],
    private readonly target: unknown[],
    length: number,
  ) {
    this.length = length;
  }

  public step(state: CloneState): boolean {
    const { source, target } = this;
    const depth = state.frames.length;

    if (this.tail === undefined) {
      // Walked in locals, written back when the walk stops: the loop is the whole cost of
      // cloning a dense array of primitives.
      const { length } = this;
      let { index, holes, entries } = this;

      while (index < length) {
        const at = index++;

        if (holdsOwnIndex(source, at)) {
          target[at] = cloneValue(source[at], state);
          entries++;

          if (state.frames.length !== depth) {
            break;
          }

          continue;
        }

        if (isMostlyHoles(++holes, entries)) {
          this.checkpoint = walksOnByIndex(
            source,
            index,
            length,
            holes,
            entries,
            this.checkpoint,
            // `holdsOwnIndex` tells a hole by `in` for this realm's arrays alone.
            Reflect.getPrototypeOf(source) === Array.prototype
              ? WALKED_HOLES_PER_ENTRY
              : 1,
          );
          if (this.checkpoint !== undefined) {
            continue;
          }

          this.tail = indicesFrom(source, index, length);
          break;
        }
      }

      this.index = index;
      this.holes = holes;
      this.entries = entries;

      if (state.frames.length !== depth) {
        return true;
      }
    }

    if (this.tail !== undefined) {
      while (this.tailPosition < this.tail.length) {
        const index = this.tail[this.tailPosition++];

        if (Object.hasOwn(source, index)) {
          target[index] = cloneValue(source[index], state);

          if (state.frames.length !== depth) {
            return true;
          }
        }
      }
    }

    lengthenArrayCopy(target, this.length);
    return this.stepNamed(state);
  }

  /**
   * The next named entry `target` carries over: a match result's (one whose first entry
   * is a string and that holds an own `index`, as lodash tells one), with the `groups`
   * its `indices` array holds under the `d` flag, and those named in `arrayKeys` - each
   * only when `source` holds it as its own, enumerable or not, read once and cloned.
   * Defined, not assigned, so a `__proto__` named there is copied as an entry.
   */
  private stepNamed(state: CloneState): boolean {
    if (this.named === undefined) {
      // Told by the clone's first entry, not read again from the source: a string clones
      // as itself. Its own, so an index put on `Array.prototype` is not read through a hole.
      this.isMatchResult =
        Object.hasOwn(this.target, 0) &&
        typeof this.target[0] === 'string' &&
        Object.hasOwn(this.source, 'index');
      this.named = this.isMatchResult
        ? [
            ...MATCH_RESULT_KEYS,
            ...state.arrayKeys.filter(
              (key) => !MATCH_RESULT_KEYS.includes(key),
            ),
          ]
        : state.arrayKeys;
    }

    const record = this.source as unknown as Record<string, unknown>;
    const target = this.target as unknown as Record<string, unknown>;

    if (this.indicesGroups !== undefined) {
      const { value, copy } = this.indicesGroups;
      this.indicesGroups = undefined;

      // Copied already by the indices array's own walk, when `arrayKeys` names `groups`:
      // read once, as every value is. Nor copied when the indices no longer hold it as
      // their own: a getter among them, read meanwhile, may have deleted it.
      if (Object.hasOwn(copy, 'groups') || !Object.hasOwn(value, 'groups')) {
        return true;
      }

      // Counted against the recursion budget, as a named entry's value is (below).
      state.depth++;
      const groups = cloneValue(
        (value as Record<string, unknown>).groups,
        state,
      );
      state.depth--;
      defineEntry(copy as unknown as Record<string, unknown>, 'groups', groups);
      return true;
    }

    while (this.namedPosition < this.named.length) {
      const key = this.named[this.namedPosition++];
      if (!Object.hasOwn(record, key)) {
        continue;
      }

      const value = record[key];
      // Counted against the recursion budget as a plain object is: a value reached through
      // a named entry is filled through more calls per level than one at an index - the
      // array's frame, its named step and the value's clone between each object and the
      // next - so a chain of them (`{ items: [] }` whose `meta` holds the next) would
      // otherwise reach the limit only past what a small stack holds.
      state.depth++;
      const copy = cloneValue(value, state);
      state.depth--;
      defineEntry(target, key, copy);

      if (
        this.isMatchResult &&
        key === 'indices' &&
        Array.isArray(value) &&
        Array.isArray(copy) &&
        Object.hasOwn(value, 'groups')
      ) {
        this.indicesGroups = { value, copy };
      }

      return true;
    }

    return false;
  }
}

/**
 * A `Map` being filled from its entries as `Map.prototype.entries` gives them - not
 * through its own `Symbol.iterator` - each entry's key cloned, then its value.
 */
class MapFrame implements Frame {
  private readonly entries: Iterator<[unknown, unknown]>;
  private entry: [unknown, unknown] | undefined;
  private key: unknown;

  constructor(
    source: object,
    private readonly target: Map<unknown, unknown>,
    /**
     * The entries still to clone: the size read when the map was met, as an array is
     * bounded by its length then, so entries a getter adds during the walk are not -
     * past that size. The entries are read live, as an array's indices are: one added
     * after an unvisited entry was deleted is cloned in its place, within the count.
     */
    private remaining: number,
  ) {
    this.entries = callIntrinsic(Map.prototype, 'entries', source) as Iterator<
      [unknown, unknown]
    >;
  }

  public step(state: CloneState): boolean {
    const depth = state.frames.length;

    for (;;) {
      // An entry whose key was cloned last step, its value still to come.
      if (this.entry === undefined) {
        if (this.remaining <= 0) {
          return false;
        }

        const next = this.entries.next();
        if (next.done === true) {
          return false;
        }

        this.remaining--;

        this.entry = next.value;
        this.key = cloneValue(this.entry[0], state);

        if (state.frames.length !== depth) {
          return true;
        }
      }

      this.target.set(this.key, cloneValue(this.entry[1], state));
      this.entry = undefined;

      if (state.frames.length !== depth) {
        return true;
      }
    }
  }
}

/** A `Set` being filled from its values as `Set.prototype.values` gives them. */
class SetFrame implements Frame {
  private readonly values: Iterator<unknown>;

  constructor(
    source: object,
    private readonly target: Set<unknown>,
    /** The values still to clone: the size read when the set was met (see `MapFrame`). */
    private remaining: number,
  ) {
    this.values = callIntrinsic(
      Set.prototype,
      'values',
      source,
    ) as Iterator<unknown>;
  }

  public step(state: CloneState): boolean {
    const depth = state.frames.length;

    for (;;) {
      if (this.remaining <= 0) {
        return false;
      }

      const next = this.values.next();
      if (next.done === true) {
        return false;
      }

      this.remaining--;
      this.target.add(cloneValue(next.value, state));

      if (state.frames.length !== depth) {
        return true;
      }
    }
  }
}

/**
 * Whether `value` is an `Error` or a `DOMException`, told by its internal state - through
 * `Error.isError`, from any realm (a `vm` context, an iframe), and the `DOMException`
 * check, which Bun's `Error.isError` refuses. A runtime without `Error.isError` tells an
 * `Error` by `instanceof`, and another realm's by an `Error` prototype in its chain.
 *
 * The `DOMException` check throws and catches for anything that is not one, which costs
 * every object it is asked about, so it is asked only about a value that could be one: an
 * `Error` by its chain (a `DOMException` inherits from `Error.prototype`), or a value from
 * another realm that is not a plain object there. Plain objects, and null-prototype
 * dictionaries, never reach it.
 */
function isError(
  value: object,
  foreignTypes: readonly string[],
): value is Error {
  const isErrorSlot = (Error as { isError?: (value: unknown) => boolean })
    .isError;

  if (
    typeof isErrorSlot === 'function'
      ? isErrorSlot(value)
      : value instanceof Error || hasForeignErrorPrototype(value)
  ) {
    return true;
  }

  return (
    (value instanceof Error || foreignTypes.includes('DOMException')) &&
    isDOMExceptionInstance(value)
  );
}

/**
 * Whether `value`, from another realm, has an `Error` prototype in its chain - that realm's
 * `Error.prototype`, named by its own `constructor`, read by descriptor as
 * {@link foreignBuiltInTypes} reads one. For a runtime without `Error.isError`, where
 * `instanceof Error` knows only this realm's errors.
 */
function hasForeignErrorPrototype(value: object): boolean {
  if (value instanceof Object) {
    return false;
  }

  for (
    let prototype = Reflect.getPrototypeOf(value);
    prototype !== null;
    prototype = Reflect.getPrototypeOf(prototype)
  ) {
    if (basePrototypeName(prototype) === 'Error') {
      return true;
    }
  }

  return false;
}

/**
 * An `Error` cloned on its own prototype, so `instanceof` and a subclass's `name` hold -
 * another realm's built-in error on this realm's (see {@link errorPrototype}):
 * every own string-keyed property - `message`, `stack`, `cause`, an `AggregateError`'s
 * `errors`, a subclass's `code` - read once and cloned, as enumerable as it was, and
 * writable and configurable as every clone's properties are: a frozen error's clone is not
 * frozen. A `stack` the engine serves through an accessor is copied as the text it reads
 * as. A property of the base the engine will not let go (non-configurable, as a hardened
 * realm can make one) is assigned over where it is writable, and otherwise kept as the
 * base has it.
 *
 * Built on a real error - a `new Error()` emptied of its own properties, or for a
 * `DOMException` a `new DOMException` of the message and name its internal state holds,
 * read through `DOMException.prototype`'s getters rather than any of its own - so the
 * clone is an error to `Error.isError` and `Object.prototype.toString`, and clones again
 * as one. A subclass's private fields, and anything else its constructor sets up beyond
 * own properties, are not there: its methods that read them throw on the clone.
 */
function cloneError(source: Error, state: CloneState): Error {
  let base: Error;
  const isDOMException = isDOMExceptionInstance(source);

  if (isDOMException) {
    const DOMExceptionType = globalConstructor('DOMException') as unknown as {
      new (message: string, name: string): Error;
      readonly prototype: object;
    };
    base = new DOMExceptionType(
      getIntrinsic(DOMExceptionType.prototype, 'message', source) as string,
      getIntrinsic(DOMExceptionType.prototype, 'name', source) as string,
    );
  } else {
    base = new Error();
  }

  for (const key of Reflect.ownKeys(base)) {
    Reflect.deleteProperty(base, key);
  }

  Reflect.setPrototypeOf(base, errorPrototype(source, isDOMException));
  const cloned = remember<Error>(state.seen, source, base);
  state.frames.push(new ErrorFrame(source, cloned));

  return cloned;
}

/** The built-in error types whose prototype another realm's error is moved off. */
const ERROR_TYPES: readonly string[] = [
  'Error',
  'EvalError',
  'RangeError',
  'ReferenceError',
  'SyntaxError',
  'TypeError',
  'URIError',
  'AggregateError',
  'SuppressedError',
  'DOMException',
];

/**
 * The prototype an error's clone is put on: its own, except that another realm's
 * built-in error prototype (its `TypeError.prototype`) is swapped for this realm's, so
 * the clone is an `instanceof Error` here as a cloned `Date` is a `Date`. A subclass from
 * another realm keeps its own prototype, which no type here stands in for - one named
 * after a built-in too (`class TypeError extends TypeError`), as
 * {@link isBuiltInErrorPrototype} tells it by its place in the chain.
 */
function errorPrototype(source: Error, isDOMException: boolean): object | null {
  const prototype = Reflect.getPrototypeOf(source);

  if (prototype === null || prototype instanceof Object) {
    return prototype;
  }

  const name = basePrototypeName(prototype);

  if (
    name === undefined ||
    !ERROR_TYPES.includes(name) ||
    !isBuiltInErrorPrototype(prototype, name, isDOMException)
  ) {
    return prototype;
  }

  const local: unknown = globalConstructor(name)?.prototype;
  return typeof local === 'object' && local !== null ? local : prototype;
}

/**
 * Whether `prototype`, the own prototype of a constructor named `name` (see
 * {@link basePrototypeName}), is a realm's built-in error prototype of that name: its
 * constructor is native code, not a class (a branded `DOMException` aside), and it sits where a
 * realm puts that prototype - `Error`'s on the realm's root, every other directly on that
 * realm's `Error.prototype`. A subclass named after a built-in is a class, and one of a
 * built-in other than `Error` also sits one link further down.
 */
function isBuiltInErrorPrototype(
  prototype: object,
  name: string,
  isDOMException: boolean,
): boolean {
  // Node defines `DOMException` in script, as a class: one the error's own brand says is
  // a `DOMException` is told by its place alone, and a class only named so is not one.
  if (
    !(name === 'DOMException' && isDOMException) &&
    !isNativeFunction(
      Reflect.getOwnPropertyDescriptor(prototype, 'constructor')?.value,
    )
  ) {
    return false;
  }

  const parent = Reflect.getPrototypeOf(prototype);
  const errorPrototype = name === 'Error' ? prototype : parent;

  if (
    errorPrototype === null ||
    (name !== 'Error' && !isBasePrototype(errorPrototype, 'Error'))
  ) {
    return false;
  }

  const root = Reflect.getPrototypeOf(errorPrototype);
  return root !== null && Reflect.getPrototypeOf(root) === null;
}

/**
 * An error being filled with its own string-keyed properties: see {@link cloneError}. One
 * deleted before its turn is passed over.
 */
class ErrorFrame implements Frame {
  private readonly keys: string[];
  private position = 0;

  constructor(
    private readonly source: Error,
    private readonly target: Error,
  ) {
    this.keys = Reflect.ownKeys(source).filter(
      (key): key is string => typeof key === 'string',
    );
  }

  public step(state: CloneState): boolean {
    const { source, target, keys } = this;
    const depth = state.frames.length;

    while (this.position < keys.length) {
      const key = keys[this.position++];
      const descriptor = Reflect.getOwnPropertyDescriptor(source, key);

      // Deleted before its turn - by a getter read earlier - and passed over, as a plain
      // object's is: not copied as `undefined`, nor as a value its prototype has.
      if (descriptor === undefined) {
        continue;
      }

      // Read from the descriptor already in hand: a data property's value, or what its
      // getter answers for the error - read once, as every other property is.
      const read: unknown =
        'value' in descriptor
          ? descriptor.value
          : descriptor.get === undefined
            ? undefined
            : Reflect.apply(descriptor.get, source, []);
      const value: unknown = cloneValue(read, state);
      const kept = Reflect.getOwnPropertyDescriptor(target, key);

      if (kept?.configurable === false) {
        if (kept.writable === true) {
          Reflect.set(target, key, value);
        }
      } else {
        Object.defineProperty(target, key, {
          // eslint-disable-next-line @typescript-eslint/naming-convention
          __proto__: null,
          value,
          writable: true,
          enumerable: descriptor.enumerable === true,
          configurable: true,
        } as PropertyDescriptor);
      }

      if (state.frames.length !== depth) {
        return true;
      }
    }

    return false;
  }
}

/** What {@link callIntrinsic} answers for a value without the slot the method reads. */
const NO_SLOT = Symbol('no slot');

/**
 * `prototype[name]` called on `value`: an intrinsic method, read off the prototype when
 * called, that reads an internal slot and throws for a value without it - answered as
 * {@link NO_SLOT}. Runs nothing of `value`'s own, not a `Proxy`'s traps.
 */
function callIntrinsic(
  prototype: object,
  name: string,
  value: object,
): unknown {
  const method: unknown = Reflect.getOwnPropertyDescriptor(
    prototype,
    name,
  )?.value;
  if (typeof method !== 'function') {
    return NO_SLOT;
  }

  try {
    return Reflect.apply(method, value, []) as unknown;
  } catch {
    return NO_SLOT;
  }
}

/**
 * `prototype`'s own getter `name` called on `value`, or `undefined` for a value without
 * the slot it reads - as {@link callIntrinsic}, for an accessor.
 */
function getIntrinsic(prototype: object, name: string, value: object): unknown {
  const getter = Reflect.getOwnPropertyDescriptor(prototype, name)?.get;
  if (typeof getter !== 'function') {
    return undefined;
  }

  try {
    return Reflect.apply(getter, value, []) as unknown;
  } catch {
    return undefined;
  }
}

/**
 * `cloned`, registered as `original`'s clone, so a value reached twice is cloned once and
 * both references keep pointing at one copy, as they pointed at one original.
 */
function remember<T>(
  seen: WeakMap<object, unknown>,
  original: object,
  cloned: unknown,
): T {
  seen.set(original, cloned);
  return cloned as T;
}

type BufferKind = 'ArrayBuffer' | 'SharedArrayBuffer';

interface BufferConstructorLike {
  new (byteLength: number, options?: { maxByteLength: number }): ArrayBuffer;
  readonly prototype: object;
}

interface ViewConstructorLike {
  new (buffer: ArrayBuffer): object;
  readonly prototype: object;
}

/** This realm's `%TypedArray%.prototype`, which every typed array type inherits from. */
function typedArrayPrototype(): object {
  return Object.getPrototypeOf(Uint8Array.prototype) as object;
}

/**
 * Whether `value` is a buffer, and which kind, told by its internal slot through the
 * intrinsic getters - which throw for anything else without running a `Proxy`'s traps or
 * a getter of the value's. Asked only of what may be one: an object whose prototype
 * chain holds this realm's `ArrayBuffer` or `SharedArrayBuffer` (an object that merely
 * inherits from one is not one, and is cloned as a plain object), or one from another
 * realm (a `vm` context, an iframe) whose chain holds that realm's. So this realm's plain
 * objects and class instances, another realm's plain objects, and null-prototype
 * dictionaries never pay for that check. A buffer whose prototype was taken away is not
 * told, as a `Date` or `Map` whose prototype was taken away is not.
 */
function bufferKindOf(
  value: object,
  SharedBuffer: (new () => object) | undefined,
): BufferKind | undefined {
  if (
    value instanceof ArrayBuffer ||
    (SharedBuffer !== undefined && value instanceof SharedBuffer)
  ) {
    return arrayBufferKindOf(value);
  }

  if (value instanceof Object || !hasBufferTagInChain(value)) {
    return undefined;
  }

  return arrayBufferKindOf(value);
}

/**
 * A buffer copied whole into a new one of its kind - resizable or growable as it is.
 * A `SharedArrayBuffer`'s copy is a new one, its memory not shared with the original. A
 * subclass is built through its own constructor (see {@link isSubclass} and
 * {@link copySubclassBuffer}), a fixed-length buffer whatever the original's.
 */
function copyBuffer(buffer: object, kind: BufferKind): object {
  const Kind = bufferConstructor(kind);
  if (isSubclass(buffer, Kind, kind)) {
    return copySubclassBuffer(buffer, kind, Kind);
  }

  const read = (key: string): unknown =>
    Reflect.get(Kind.prototype, key, buffer);
  const byteLength = read('byteLength') as number;
  const maxByteLength = read('maxByteLength');
  const isResizable =
    isResizableBuffer(buffer, kind) && typeof maxByteLength === 'number';

  return copyBytes(
    buffer,
    Kind,
    0,
    byteLength,
    isResizable ? maxByteLength : undefined,
  );
}

/**
 * `byteLength` bytes of `buffer` from `byteOffset`, copied into a new buffer built by
 * `Kind` - this realm's own buffer type, so a built-in buffer or view from another realm
 * is cloned as this realm's, resizable when asked. Read through a `Uint8Array`, which
 * throws for a detached buffer: a failure, rather than a clone that silently holds
 * nothing.
 */
function copyBytes(
  buffer: object,
  Kind: BufferConstructorLike,
  byteOffset: number,
  byteLength: number,
  maxByteLength?: number,
): ArrayBuffer {
  const copy =
    maxByteLength === undefined
      ? new Kind(byteLength)
      : new Kind(byteLength, { maxByteLength });

  new Uint8Array(copy).set(
    new Uint8Array(buffer as ArrayBuffer, byteOffset, byteLength),
  );

  return copy;
}

/**
 * {@link cloneView}, its refusal of a view over a detached buffer or one left out of
 * bounds by a resized buffer in `deepClone`'s words: the engine's own message names a
 * method the caller never called (Node's, `%TypedArray%.prototype.keys`). The engine's
 * error is kept as the `cause`. Any other failure - a subclass constructor's own
 * `TypeError`, say - is thrown as it is.
 */
function cloneViewInBounds(view: ArrayBufferView): object {
  try {
    return cloneView(view);
  } catch (error) {
    if (error instanceof TypeError && isViewOutOfBounds(view)) {
      throw new TypeError(
        'deepClone: cannot clone a typed array or DataView that is out of bounds or over a detached buffer',
        { cause: error },
      );
    }

    throw error;
  }
}

/** Whether `view` cannot be read: over a detached buffer, or out of bounds of a resized one. */
function isViewOutOfBounds(view: ArrayBufferView): boolean {
  try {
    if (typedArrayNameOf(view) !== undefined) {
      assertTypedArrayInBounds(view);
    } else {
      Reflect.apply(
        Reflect.getOwnPropertyDescriptor(DataView.prototype, 'byteLength')
          ?.get as () => number,
        view,
        [],
      );
    }
    return false;
  } catch {
    return true;
  }
}

/**
 * A typed array or `DataView` over a copy of the bytes it covers, of its own type. The
 * copy is a fixed-length buffer of the view's buffer's kind, even under a view of a
 * resizable one. Read through the intrinsic getters, which answer for a view from any
 * realm. A typed array subclass - a `Buffer`, a caller's class - is built through its own
 * constructor (see {@link isSubclass} and {@link copySubclassView}); a `DataView`
 * subclass comes back a `DataView`.
 */
function cloneView(view: ArrayBufferView): object {
  const name = typedArrayNameOf(view);
  const read = (key: string): unknown =>
    Reflect.get(
      name === undefined ? DataView.prototype : typedArrayPrototype(),
      key,
      view,
    );
  const buffer = read('buffer') as object;
  const View = (name === undefined
    ? DataView
    : globalConstructor(name)) as unknown as ViewConstructorLike | undefined;
  if (View === undefined) {
    throw new TypeError(
      `deepClone: cannot clone a ${name ?? 'view'}: this runtime has no such constructor`,
    );
  }

  if (name !== undefined && isSubclass(view, View, name)) {
    return copySubclassView(view, name, View);
  }

  // A typed array past the end of a shrunk resizable buffer reads as empty through its
  // getters, so it is checked first and throws a `TypeError`, as a `DataView`'s getters do
  // for one.
  if (name !== undefined) {
    assertTypedArrayInBounds(view);
  }

  // Its extent read once, so the copy and the view over it agree even where a worker
  // grows the buffer meanwhile: the new view spans the whole copy.
  const copy = copyBytes(
    buffer,
    bufferConstructor(arrayBufferKindOf(buffer) ?? 'ArrayBuffer'),
    read('byteOffset') as number,
    read('byteLength') as number,
  );

  return new View(copy);
}

/**
 * A buffer subclass's copy: built by its `Symbol.species` with the original's length, as
 * `slice` builds one, so the class's constructor sets its fields up - and held to
 * {@link assertOwnCopy} before a byte is written: of the buffer's kind and the original's
 * class, exactly that length, fixed, and not the original. So a species that hands back a
 * buffer that is not a copy - one of a parent class, say, already holding other bytes - is
 * refused with that buffer untouched. Then filled here. The length is read once, so a
 * worker growing a shared buffer meanwhile cannot make the copy and the check disagree,
 * and no more than the bytes the source still holds are copied, as `slice` copies a
 * source its species shrank. A species that hands back another wrapper over a
 * `SharedArrayBuffer`'s own memory cannot be told from a new one.
 */
function copySubclassBuffer(
  buffer: object,
  kind: BufferKind,
  Kind: BufferConstructorLike,
): object {
  const byteLength = (): number =>
    Reflect.get(Kind.prototype, 'byteLength', buffer) as number;
  const length = byteLength();
  // A detached buffer reads as empty: refused before its species runs, as `slice`
  // refuses one.
  if (kind === 'ArrayBuffer' && length === 0) {
    new Uint8Array(buffer as ArrayBuffer);
  }
  const expected = copyPrototypeOf(buffer, Kind);
  const copy = constructCopy(buffer, Kind, [length]);

  assertOwnCopy(
    expected,
    copy,
    kind,
    () =>
      arrayBufferKindOf(copy) === kind &&
      copy !== buffer &&
      !isResizableBuffer(copy, kind) &&
      Reflect.get(Kind.prototype, 'byteLength', copy) === length,
  );

  const count = Math.min(length, byteLength());
  new Uint8Array(copy as ArrayBuffer, 0, count).set(
    new Uint8Array(buffer as ArrayBuffer, 0, count),
  );
  return copy;
}

/**
 * A typed array subclass's copy - a `Buffer`, a caller's class - as lodash's `cloneDeep`
 * builds one: its `Symbol.species` given a new, fixed `ArrayBuffer` made here, as
 * `subarray` gives a view's buffer to it - `(buffer, 0, length)` - so the class's
 * constructor sets its fields up over memory that is the copy's alone. Held to
 * {@link assertOwnCopy}: of the view's type and the original's class, its length, and over
 * exactly that buffer from its start, still attached. The species never chooses the
 * memory, so nothing it returns can be the original's or shared.
 *
 * The bytes are read once, into a snapshot - a worker may write or grow shared memory
 * between reads - which is written in before the species runs, so a constructor that
 * reads them (a header it caches) sees them, and again after, so the copy holds exactly
 * those bytes whatever the constructor wrote. A field the constructor caches from the
 * bytes as handed to it agrees with the copy; one it derives after writing its own view
 * (a header it normalizes first) may not. A source the species left out of bounds is
 * refused, as `slice` refuses one.
 */
function copySubclassView(
  view: ArrayBufferView,
  name: string,
  View: ViewConstructorLike,
): object {
  assertTypedArrayInBounds(view);
  const read = (key: string, target: object): unknown =>
    Reflect.get(typedArrayPrototype(), key, target);
  // Copied by `set` into a `Uint8Array` made here, not by `slice`, which would build the
  // snapshot through `Uint8Array[Symbol.species]`.
  const source = plainBytesView(view);
  const snapshot = new Uint8Array(source.byteLength);
  snapshot.set(source);
  const elementSize = Reflect.get(View, 'BYTES_PER_ELEMENT') as number;
  const length = snapshot.byteLength / elementSize;
  const memory = new ArrayBuffer(snapshot.byteLength);
  const target = new Uint8Array(memory);
  target.set(snapshot);
  const expected = copyPrototypeOf(view, View);
  const copy = constructCopy(view, View, [memory, 0, length]);

  assertOwnCopy(
    expected,
    copy,
    name,
    () =>
      typedArrayNameOf(copy) === name &&
      read('buffer', copy) === memory &&
      !isDetachedBuffer(memory) &&
      read('byteOffset', copy) === 0 &&
      read('length', copy) === length,
  );

  assertTypedArrayInBounds(view);
  target.set(snapshot);
  return copy;
}

/** Whether `buffer`, an `ArrayBuffer`, is detached - where the runtime can say. */
function isDetachedBuffer(buffer: ArrayBuffer): boolean {
  return Reflect.get(ArrayBuffer.prototype, 'detached', buffer) === true;
}

/**
 * A new instance from the constructor `slice` and `subarray` build `original`'s copies
 * with - its `constructor`'s `Symbol.species`, or `Default` where either is unset (as for
 * a value moved onto `Object.prototype`, whose `Object` names none) - given `args`. A
 * `constructor` that is not an object, or a species that is not a constructor, is refused
 * with a `TypeError`, as `slice` refuses them.
 */
function constructCopy(
  original: object,
  Default: unknown,
  args: readonly unknown[],
): object {
  const constructor: unknown = Reflect.get(original, 'constructor');
  let Species: unknown = Default;

  if (constructor !== undefined) {
    if (
      constructor === null ||
      (typeof constructor !== 'object' && typeof constructor !== 'function')
    ) {
      throw new TypeError(
        "deepClone: a binary subclass's constructor is not an object",
      );
    }

    const species: unknown = Reflect.get(constructor, Symbol.species);
    if (species !== undefined && species !== null) {
      Species = species;
    }
  }

  if (typeof Species !== 'function') {
    throw new TypeError(
      "deepClone: a binary subclass's Symbol.species is not a constructor",
    );
  }

  return Reflect.construct(Species, args) as object;
}

/**
 * The prototype `original`'s copy must have: its own, read before its species runs, so a
 * species that reparents the original cannot move the check. A value moved onto some
 * realm's `Object.prototype` or a null prototype has no class of its own: its copy is
 * this realm's base type.
 */
function copyPrototypeOf(
  original: object,
  Base: { readonly prototype: object },
): object {
  const prototype = Reflect.getPrototypeOf(original);
  return prototype === null || isClasslessPrototype(prototype)
    ? Base.prototype
    : prototype;
}

/**
 * Whether `prototype` gives a value no class of its own: `null`, or some realm's
 * `Object.prototype`. Such a value is copied as this realm's base type.
 */
function isClasslessPrototype(prototype: object | null): boolean {
  return (
    prototype === null ||
    (basePrototypeName(prototype) === 'Object' &&
      Reflect.getPrototypeOf(prototype) === null)
  );
}

/**
 * Refuses, with a `TypeError`, a copy `isSound` says is not of `kind`, its extent and
 * memory its own - or whose prototype is not `expected` (see {@link copyPrototypeOf}),
 * the original's own, so a parent class or the base type is refused, and so is a class
 * copy of an instance whose prototype was swapped for one of its own
 * (`Object.create(Sub.prototype)`). Only the prototype is checked: the fields and private
 * state an instance holds are what its species's constructor set up.
 */
function assertOwnCopy(
  expected: object,
  copy: object,
  kind: string,
  isSound: () => boolean,
): void {
  if (Reflect.getPrototypeOf(copy) !== expected || !isSound()) {
    throw new TypeError(
      `deepClone: a ${kind} subclass's Symbol.species made a copy that is not one of its own class, length and memory`,
    );
  }
}

/**
 * This realm's constructor for a buffer kind. A shared buffer is only told as one where
 * this realm has `SharedArrayBuffer` (its intrinsic getter is the check); a view over one
 * from another realm, where this one has none, is copied into an `ArrayBuffer`.
 */
function bufferConstructor(kind: BufferKind): BufferConstructorLike {
  return (kind === 'SharedArrayBuffer'
    ? (globalConstructor('SharedArrayBuffer') ?? ArrayBuffer)
    : ArrayBuffer) as unknown as BufferConstructorLike;
}

/**
 * Whether `original` is a subclass's instance rather than a built-in type's own - this
 * realm's, or another realm's `Uint8Array.prototype`. A subclass is copied through its
 * own constructor, its species, as `slice` would build it, so its instance fields - a
 * private field its methods read - are set up as they are for any instance of it. Told
 * by the prototype's own constructor and its name, not by `instanceof`, which a `Buffer`
 * fails where the globals are another realm's (a jsdom test environment), and by its
 * parent: a built-in's prototype has the kind's own parent (`TypedArray`'s or `Object`'s),
 * where a class given the built-in's name has the built-in, or a class between, there.
 */
function isSubclass(
  original: object,
  Base: { readonly prototype: object },
  baseName: string,
): boolean {
  const prototype = Object.getPrototypeOf(original) as object | null;

  // No class at all - a null prototype or some realm's `Object.prototype` - is no
  // subclass: copied as the base type, its buffer's kind kept (see `copyPrototypeOf`).
  if (
    prototype === null ||
    prototype === Base.prototype ||
    isClasslessPrototype(prototype)
  ) {
    return false;
  }

  // This realm's built-in farther up the chain: a subclass of it, however its classes
  // are named (`Uint8Array` over a class named `TypedArray`).
  if (hasAncestor(prototype, Base.prototype)) {
    return true;
  }

  // Some realm's built-in only where the prototype is named as the built-in's is and its
  // parent is the kind's own parent - `TypedArray`'s prototype for a typed array,
  // `Object`'s for a buffer - so another realm's class given the built-in's name (`class
  // Uint8Array extends Uint8Array`, or one over a class between) is told as the subclass
  // it is. Another realm's chain named exactly as the built-in's is read as the built-in:
  // no test of names can tell the two apart.
  const parentName =
    baseName === 'ArrayBuffer' || baseName === 'SharedArrayBuffer'
      ? 'Object'
      : 'TypedArray';
  return !(
    isBasePrototype(prototype, baseName) &&
    isBasePrototype(Reflect.getPrototypeOf(prototype) ?? {}, parentName)
  );
}

/**
 * Whether `ancestor` is on `prototype`'s chain above it, walked at most
 * `MAX_PROTOTYPE_DEPTH` prototypes up.
 */
function hasAncestor(prototype: object, ancestor: object): boolean {
  let current = Reflect.getPrototypeOf(prototype);
  for (
    let depth = 0;
    current !== null && depth < MAX_PROTOTYPE_DEPTH;
    depth++
  ) {
    if (current === ancestor) {
      return true;
    }
    current = Reflect.getPrototypeOf(current);
  }

  return false;
}

/** Whether `prototype` is some realm's own prototype of the built-in type `name`. */
function isBasePrototype(prototype: object, name: string): boolean {
  return basePrototypeName(prototype) === name;
}

/**
 * The name of the constructor whose own prototype `prototype` is - its own `constructor`,
 * whose own `prototype` is it, and that constructor's own `name` - read by descriptor, so
 * no getter runs; `undefined` for any other prototype. How some realm's built-in prototype
 * is told by name.
 */
function basePrototypeName(prototype: object): string | undefined {
  const constructor: unknown = Reflect.getOwnPropertyDescriptor(
    prototype,
    'constructor',
  )?.value;

  if (
    typeof constructor !== 'function' ||
    Reflect.getOwnPropertyDescriptor(constructor, 'prototype')?.value !==
      prototype
  ) {
    return undefined;
  }

  const name: unknown = Reflect.getOwnPropertyDescriptor(
    constructor,
    'name',
  )?.value;
  return typeof name === 'string' ? name : undefined;
}

/**
 * Whether `value` is a function whose source text is native code, as a realm's built-in
 * constructors are, read through this realm's intrinsic `Function.prototype.toString`, so
 * one from another realm is told too. A class or a function written in script is not.
 */
function isNativeFunction(value: unknown): boolean {
  if (typeof value !== 'function') {
    return false;
  }

  try {
    return /\{\s*\[native code\]\s*\}\s*$/.test(
      Function.prototype.toString.call(value),
    );
  } catch {
    return false;
  }
}

/** A constructor this realm defines under `name`, if it does. */
function globalConstructor(name: string): (new () => object) | undefined {
  const value: unknown = Reflect.get(globalThis, name);

  return typeof value === 'function' ? (value as new () => object) : undefined;
}
