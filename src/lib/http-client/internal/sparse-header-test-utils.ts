/**
 * An array of the most entries a header may claim, holding one, and how many reads were made
 * of it. Counted, since how long the reads take depends on the machine.
 */
export function countedSparseHeaderValue(): {
  value: string[];
  reads: () => number;
} {
  const target: string[] = [];
  let reads = 0;
  target[2 ** 24 - 2] = 'x';

  return {
    value: new Proxy(target, {
      has: (array, key) => {
        reads++;
        return Reflect.has(array, key);
      },
      get: (array, key, receiver) => {
        reads++;
        return Reflect.get(array, key, receiver) as unknown;
      },
      getOwnPropertyDescriptor: (array, key) => {
        reads++;
        return Reflect.getOwnPropertyDescriptor(array, key);
      },
    }),
    reads: () => reads,
  };
}

const WALKING_METHODS = [
  'every',
  'filter',
  'find',
  'flatMap',
  'forEach',
  'join',
  'map',
  'reduce',
  'some',
  Symbol.iterator,
] as const;

/**
 * The length of the longest array any of {@link WALKING_METHODS} is called on while `run`
 * runs. {@link countedSparseHeaderValue} counts reads of the original only: this catches
 * a copy as long as it being walked instead.
 */
export async function longestArrayWalked(run: () => unknown): Promise<number> {
  const prototype = Array.prototype as unknown as Record<
    PropertyKey,
    (...args: unknown[]) => unknown
  >;
  const originals = WALKING_METHODS.map(
    (name) => [name, prototype[name]] as const,
  );
  let longest = 0;

  try {
    for (const [name, original] of originals) {
      prototype[name] = function (this: unknown[], ...args) {
        // Compared by hand: nothing here may call a method that is being watched.
        if (this.length > longest) {
          longest = this.length;
        }

        return Reflect.apply(original, this, args);
      };
    }

    await run();
  } finally {
    for (const [name, original] of originals) {
      prototype[name] = original;
    }
  }

  return longest;
}
