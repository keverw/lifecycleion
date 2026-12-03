# deep-clone

Deep clone utility that creates a true deep copy of a value, cloning nested structures to any depth with circular reference detection.

<!-- toc -->

- [Usage](#usage)
- [API](#api)
  - [deepClone](#deepclone)
    - [Options](#options)
- [Supported Types](#supported-types)
- [Notes](#notes)

<!-- tocstop -->

## Usage

```typescript
import { deepClone } from 'lifecycleion/deep-clone';
```

## API

### deepClone

Creates a deep copy of a value, cloning all nested structures.

```typescript
const original = {
  name: 'config',
  values: [1, 2, 3],
  nested: { deep: true },
  date: new Date('2024-01-01'),
};

const cloned = deepClone(original);

cloned.values.push(4); // original.values is still [1, 2, 3]
cloned.nested.deep = false; // original.nested.deep is still true
```

Handles circular references safely:

```typescript
const obj: any = { a: 1 };
obj.self = obj;

const cloned = deepClone(obj);
cloned.self === cloned; // true (circular ref preserved in clone)
cloned !== obj; // true (distinct object)
```

#### Options

`deepClone(value, options?)` takes:

- `arrayKeys` - named keys to copy from every array, at any depth, when the array holds them as its own. An array is cloned by index, and its other named entries are not copied: finding them would mean listing every key, which costs a large array many times its clone. A regex match result's `index`, `input`, `groups` and `indices` (with the `groups` it holds under the `d` flag) are copied without being listed. Each key is copied when the array holds it as its own, and its value cloned. `length` and an index (`'0'`) are passed over, since every clone sets its own length and copies its indices, each read once. A key that only reads like a number (`'01'`, `'1.5'`) is a named entry. Anything but an array of strings throws a `TypeError`. `options` itself is an object (a function included), `null` or left out, as `structuredClone` takes its options: anything else throws, so pass `deepClone` to `map` as `arr.map((item) => deepClone(item))`, since `map` passes each index as the second argument.

```typescript
const tagged = Object.assign([1, 2, 3], { meta: { source: 'cache' } });

deepClone(tagged).meta; // undefined
deepClone(tagged, { arrayKeys: ['meta'] }).meta; // { source: 'cache' }, a copy
```

## Supported Types

| Type | Behavior |
| --- | --- |
| Primitives | Returned as-is (`number`, `string`, `boolean`, `bigint`, `symbol`, `null`, `undefined`) |
| Plain objects | Cloned with their own enumerable properties, a getter's value copied as a plain value. An object with a `null` prototype keeps it |
| Arrays | Cloned by index to the length they had when read, so the copy has the same length and a hole stays a hole. An index inherited from a prototype other than `Array.prototype` stays a hole too. A very sparse array is read by its entries rather than by every index (past a long run of holes, the rest is sampled at random to choose how to read it). A `Proxy` array whose traps disagree, or an array changed while it is copied, can be copied either way (by index or by entry). Named entries are copied for a match result and for keys in `arrayKeys` only (see [Options](#options)) |
| `Error`, `DOMException` | A real error on its own prototype (a subclass stays one. Another realm's `Error`, `EvalError`, `RangeError`, `ReferenceError`, `SyntaxError`, `TypeError`, `URIError`, `AggregateError`, `SuppressedError` and `DOMException` come back as this realm's, while a `WebAssembly` error keeps its own realm's prototype, as a subclass does): `message`, `stack`, `cause` and its other own properties (a `code`, an `AggregateError`'s `errors`) cloned, each writable as every clone's properties are. A subclass's private fields are not copied |
| `Date` | New `Date` with the same time value |
| `RegExp` | New `RegExp` from its own source and flags. Its `lastIndex` is copied as it is held: a number or other primitive as it is, and an object cloned with the rest of the graph, so an object the clone shares elsewhere is the same copy there |
| `Map` | New `Map` with cloned keys and values, read by its entries |
| `Set` | New `Set` with cloned values, read by its values |
| Boxed primitives | A new wrapper of the same value (`new Number(1)`, `new String('a')`, a `Boolean`, `BigInt` or `Symbol` wrapper) |
| `ArrayBuffer`, `SharedArrayBuffer` | Copied whole into a new one of the same kind, its memory its own (a subclass's species aside, see below). The copy is resizable or growable if the original is, except that a subclass's copy is fixed-length |
| Typed arrays, `DataView` | A copy of the bytes the view covers, in a new buffer of the same kind, same type (a `Buffer` stays a `Buffer`) |
| Functions | Returned by reference (not cloned) |
| `JSON.rawJSON` values | Returned by reference: frozen, like a primitive, and kept so `JSON.stringify` still writes their text |

## Notes

- Circular references are detected via an internal `WeakMap`: each reaches the one clone of what it pointed at, a `Map` whose key is the map and a `Set` that holds itself included.
- Nesting depth is not limited by the call stack: plain objects are filled by recursion up to 250 levels deep, and every other entry, and those past that depth, from a work list.
- Symbol keys are **not** cloned, and neither are non-enumerable properties of a plain object. A frozen or sealed value's clone is neither.
- A `Date`, `RegExp`, `Map`, `Set` or boxed primitive is told by its internal state, so one from another realm (a `vm` context, an iframe) is cloned as this realm's type - even behind a class there that takes another built-in's name (`class Date extends Map`). Within this realm it is asked about only when its chain holds the type's prototype: one reparented onto another prototype (`Object.setPrototypeOf(new Date(), Map.prototype)`) clones as a plain object. Entries and getters are read in the order a recursive clone reads them, each container's as soon as it is met. A `Map` or `Set` is cloned up to the size it had when it was met, as an array is up to its length then, its entries read live as the walk reaches them: an entry a getter changes or deletes before then is cloned as it is by then, and one a getter adds is cloned only within that size, in place of one it deleted. A subclass's instance comes back as its base type, and other own properties it carries are not copied. An object that only inherits from one of these prototypes, or a `Proxy` around one, holds none of that state and clones as a plain object.
- Any other class instance clones as a plain object of its own enumerable properties: its prototype, and so its methods and `instanceof`, are not kept. So do `WeakMap`, `WeakSet`, `Promise`, `URL` and other host objects, which come back as `{}`.
- A match result is told by its first entry being a string and an own `index`.
- A view copies only the bytes it covers, so a small view of a large buffer does not copy the buffer behind it. Unlike `structuredClone`, two views of one buffer, or a view and its buffer, do not share memory in the clone, and a `SharedArrayBuffer`'s copy does not share memory with the original (one gap: a `SharedArrayBuffer` subclass whose species hands back the original's own memory, see below).
- A typed array or buffer subclass (a `Buffer`, a class extending `Uint8Array` or `ArrayBuffer`) is built through its own constructor, its `Symbol.species`, so its fields are set up. A typed array subclass's species is called as `subarray` calls it, `(buffer, 0, length)`, with a new, fixed, unshared `ArrayBuffer` of the copy's own, and the copy must be a view of the same type over exactly that buffer, still attached. The bytes are read once, into a snapshot. It is written in before the species runs, so a constructor that reads the bytes (a header it caches) sees them, and again after, so the copy holds exactly those bytes whatever the constructor or a worker writes meanwhile. A field the constructor derives after writing its own view may not match them. A source the species left out of bounds is refused. A subclass whose constructor expects only a length breaks here, as it breaks under its own `subarray()`: it throws, or it takes the buffer where it expects a number (a `capacity` field set from its argument holds the buffer). A buffer subclass's species is called with the original's length, as `slice` calls it, and the copy must be exactly that length and fixed. The bytes are written in only once it passes, so a species that hands back an existing buffer of another class or length leaves it untouched. One of the same class and length is the copy, and is written over. Either way the copy must have exactly the prototype the original had before its species ran, so it has the original's methods. Its instance fields and private state are whatever the species's constructor sets up. A species that skips the class's constructor (one that builds a plain view and sets its prototype), or a constructor that sets a field only for some arguments, leaves them out. A parent class or the base type makes `deepClone` throw. So does an instance whose prototype was swapped for one of its own (with `Object.create(Sub.prototype)` or `Object.setPrototypeOf`), unless its species returns a copy with that same prototype. A copy of another type (a `Uint16Array` for a `Uint8Array` subclass), or a longer or resizable buffer, is refused too. The source's length is read once, so a worker growing shared memory meanwhile cannot make the copy disagree with itself. For a buffer, no more than the bytes it still holds are copied. One gap: a `SharedArrayBuffer` subclass's species that hands back another wrapper over the original's own memory cannot be told from a new buffer, so that copy shares the original's memory. A typed array or `DataView` moved onto some realm's `Object.prototype` or a null prototype has no class of its own, and is cloned as its base type. A buffer moved there is no longer told as one, and is cloned as a plain object, its bytes not copied. A `DataView` subclass comes back a `DataView`. Built-in buffers and views from another realm (a `vm` context, an iframe) are cloned as this realm's. A subclass, from any realm, is cloned through its own constructor.
- A view's copy is a fixed-length buffer of its own bytes, even when the original view is over a resizable buffer. Cloning a resizable buffer directly keeps it resizable.
- A detached `ArrayBuffer`, a view over one, and a `DataView` past the end of a shrunk resizable buffer throw a `TypeError`.
