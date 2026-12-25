import { containDeferredResult } from '../../internal/adopt-promise';
import { isObjectLike } from '../../internal/is-object-like';
import {
  createFormatReporter,
  type FormatErrorHandler,
} from '../../internal/format-reporter';
import { capToMaxRenderLength } from '../../internal/render-budget';
import { UNRENDERABLE_TEXT } from '../../internal/stringify-template-value';
import { isErrorValue } from '../../to-error';

/**
 * The text logged for a message that is not a string, as a JavaScript caller or a caught
 * `any` can pass. Never throws, and runs no `toString()` of the value's own: an async one
 * would reject with nothing to observe it.
 *
 * An object's fields are never written out. `redactedKeys` names paths in `params`, so
 * nothing would mask a secret in them, whether or not the caller asked for redaction.
 */
export function describeNonStringMessage(
  value: unknown,
  onFormatError?: FormatErrorHandler,
): string {
  if (isErrorValue(value)) {
    const report = createFormatReporter('render', onFormatError);
    const readText = (key: 'name' | 'message'): unknown => {
      try {
        const read: unknown = value[key];
        // Held to the limit before the two are joined, since joining strings near the
        // engine's own limit throws.
        return typeof read === 'string' ? capToMaxRenderLength(read) : read;
      } catch (error) {
        report(error, key);
        return UNRENDERABLE_TEXT;
      }
    };
    const name = readText('name');
    const message = readText('message');
    // A getter can answer with a promise, whose rejection nothing else would observe.
    for (const read of [name, message]) {
      if (isObjectLike(read)) {
        containDeferredResult(read);
      }
    }
    const label = typeof name === 'string' && name !== '' ? name : 'Error';

    return capToMaxRenderLength(
      typeof message === 'string' && message !== ''
        ? `${label}: ${message}`
        : label,
    );
  }

  if (typeof value === 'function') {
    return '[message is a function, not a string]';
  }

  return typeof value === 'object' && value !== null
    ? '[message is an object, not a string]'
    : String(value);
}
