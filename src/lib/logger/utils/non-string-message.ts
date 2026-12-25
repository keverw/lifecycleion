import { containDeferredResult } from '../../internal/adopt-promise';
import { isObjectLike } from '../../internal/is-object-like';
import { readUnknownMember } from '../../internal/read-member';
import { isErrorValue } from '../../to-error';

/**
 * The text logged for a message that is not a string, as a JavaScript caller or a caught
 * `any` can pass. Never throws, and runs no `toString()` of the value's own: an async one
 * would reject with nothing to observe it.
 *
 * An object's fields are never written out. `redactedKeys` names paths in `params`, so
 * nothing would mask a secret in them, whether or not the caller asked for redaction.
 */
export function describeNonStringMessage(value: unknown): string {
  if (isErrorValue(value)) {
    const name = readUnknownMember(value, 'name');
    const message = readUnknownMember(value, 'message');
    // A getter can answer with a promise, whose rejection nothing else would observe.
    for (const read of [name, message]) {
      if (isObjectLike(read)) {
        containDeferredResult(read);
      }
    }
    const label = typeof name === 'string' && name !== '' ? name : 'Error';

    return typeof message === 'string' && message !== ''
      ? `${label}: ${message}`
      : label;
  }

  if (typeof value === 'function') {
    return '[message is a function, not a string]';
  }

  return typeof value === 'object' && value !== null
    ? '[message is an object, not a string]'
    : String(value);
}
