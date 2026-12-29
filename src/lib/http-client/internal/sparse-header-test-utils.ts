import { MAX_COPIED_ARRAY_LENGTH } from '../../internal/array-copy';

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
  target[MAX_COPIED_ARRAY_LENGTH - 1] = 'x';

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
