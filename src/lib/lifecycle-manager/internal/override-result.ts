import {
  adoptPromise,
  containDeferredResult,
  type PromiseResultBox,
} from '../../internal/adopt-promise';
import { isObjectLike } from '../../internal/is-object-like';

/**
 * Adopt what an overridable public method of the manager answered - `stopComponent()`,
 * `startAllComponents()`, `checkComponentHealth()` and the rest the manager calls on
 * itself - through `adoptPromise()`, as every caller-supplied promise is: an override
 * may answer a promise with its own `then`, or another realm's, which a plain `await`
 * would follow into a hang or leave a rejection unobserved. The fulfilled value stays
 * boxed: unwrap `.value` after the `await`, never return it from an `async` function,
 * which would resolve it - reading its `then` - again.
 */
export function adoptOverrideResult(
  answer: unknown,
): Promise<PromiseResultBox<unknown>> {
  return adoptPromise(answer);
}

/**
 * For a value a synchronous method or property answered that the manager does not wait
 * for - a component's `getName()`, `getDependencies()`, `isOptional()`,
 * `_isRegisteredWithManager()`, a configuration or hook property, or the manager's own
 * overridable `getComponentStatus()` or `isComponentRunning()`: a promise or other
 * thenable there, from an accidentally `async` override or getter, has its rejection
 * observed and contained (`containDeferredResult()`), so refusing or ignoring the value
 * does not leave that rejection unhandled. Answers whether it was one - or a value whose
 * `then` could not be read - for a caller that reports it or refuses it. Anything else is left alone.
 */
export function containStrayPromise(value: unknown): boolean {
  if (!isObjectLike(value)) {
    return false;
  }
  // A `then` that cannot be read (an `UnreadableReturn`) counts too: it is no plain
  // value, and a caller refusing promises must not take it as one.
  return containDeferredResult(value) !== false;
}

/**
 * A component's configuration or hook property, read as it is (`value`), with a promise
 * there - from a getter that is accidentally `async` - contained (`containStrayPromise()`):
 * a non-function hook is ignored and a non-number setting refused, and neither may leave
 * that rejection unhandled. A function is handed back without being inspected.
 */
export function readComponentSetting<T>(value: T): T {
  if (typeof value !== 'function') {
    containStrayPromise(value);
  }
  return value;
}

/**
 * A flag only an exact `true` sets, with a promise there - an accidentally `async`
 * getter's - contained (`containStrayPromise()`): it reads as unset, as it always has,
 * without leaving its rejection unhandled.
 */
export function isFlagSet(value: unknown): boolean {
  containStrayPromise(value);
  return value === true;
}
