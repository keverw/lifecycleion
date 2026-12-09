/**
 * `compute` run the first time the answer is asked for, and its outcome kept: the value it
 * returned, answered to every later ask, or the error it threw, thrown again to each -
 * never computed a second time. `compute` is let go of once it has run, so what it holds
 * is not kept beside its outcome. An ask made while `compute` is still running - from a
 * getter it reads that reaches the same answer - throws an error that says so, which is
 * the outcome only if `compute` lets it escape.
 */
export function once<T>(compute: () => T): () => T {
  let pending: (() => T) | undefined = compute;
  // Told apart by `isError`, which each outcome holds as its own, not by `in`: an `error`
  // polluted onto `Object.prototype` would read as every outcome's.
  let outcome:
    | { isError: false; value: T }
    | { isError: true; error: unknown }
    | undefined;

  return () => {
    if (outcome === undefined) {
      const run = pending;

      if (run === undefined) {
        throw new Error(
          'HTTPClient value read again while it was being computed',
        );
      }

      pending = undefined;
      try {
        outcome = { isError: false, value: run() };
      } catch (error) {
        outcome = { isError: true, error };
      }
    }

    if (outcome.isError) {
      throw outcome.error;
    }

    return outcome.value;
  };
}
