import { adoptPromise } from '../../internal/adopt-promise';
import { observeRejection } from '../../internal/promise-reactions';
import { reportCallbackError } from '../../safe-handle-callback';

/**
 * Contain what an overridable `void` hook returned. TypeScript accepts an `async`
 * override of a `void` method, and the manager does not wait for one: the hook's
 * synchronous part is what the operation acts on. A returned thenable's rejection is
 * observed and reported on the global `'error'` channel under `label`, so it cannot go
 * unhandled, and it does not change the operation's result. Anything that is not an
 * object or function is ignored.
 */
export function observeVoidHookResult(returned: unknown, label: string): void {
  if (
    (typeof returned !== 'object' || returned === null) &&
    typeof returned !== 'function'
  ) {
    return;
  }

  observeRejection(adoptPromise(returned), (error: unknown) => {
    reportCallbackError(label, error);
  });
}
