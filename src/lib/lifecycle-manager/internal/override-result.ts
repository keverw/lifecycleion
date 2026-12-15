import {
  adoptPromise,
  containDeferredResult,
} from '../../internal/adopt-promise';
import { isObjectLike } from '../../internal/is-object-like';

/**
 * Await what an overridable public method of the manager answered - `stopComponent()`,
 * `startAllComponents()`, `checkComponentHealth()` and the rest the manager calls on
 * itself - through `adoptPromise()`, as every caller-supplied promise is: an override
 * may answer a promise with its own `then`, or another realm's, which a plain `await`
 * would follow into a hang or leave a rejection unobserved. The fulfilled value is
 * handed back as it is, never resolved again.
 */
export async function awaitOverrideResult(answer: unknown): Promise<unknown> {
  return (await adoptPromise(answer)).value;
}

/**
 * For a value a component's synchronous metadata method - `getName()`,
 * `getDependencies()`, `isOptional()`, `_isRegisteredWithManager()` - or a removed hook
 * property answered, which the manager does not wait for: a promise or other thenable
 * there, from an accidentally `async` override, has its rejection observed and contained
 * (`containDeferredResult()`), so refusing or ignoring the value does not leave that
 * rejection unhandled. Anything else is left alone.
 */
export function containStrayPromise(value: unknown): void {
  if (isObjectLike(value)) {
    void containDeferredResult(value);
  }
}
