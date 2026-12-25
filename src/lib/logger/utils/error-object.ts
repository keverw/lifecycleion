import { errorToString } from '../../error-to-string';
import { DOUBLE_EOL } from '../../constants';
import type { ErrorToStringOptions } from '../../error-to-string';
import { describeNonStringMessage } from './non-string-message';

/**
 * Escape every placeholder in `text`, so that rendering it as part of a template gives
 * `text` back exactly. `CurlyBrackets.escape()` is not that: it also escapes braces that
 * are no placeholder, such as the `}}` that ends nested JSON, and rendering keeps those
 * backslashes.
 */
function escapePlaceholders(text: string): string {
  return text.replace(/{{[^{}]+}}/g, (match) =>
    // A backslash before the closing braces would be read as part of the escape.
    match.endsWith('\\}}') ? `\\${match.slice(0, -2)}\\}}` : `\\${match}`,
  );
}

/**
 * Prepare an error object for logging with an optional prefix.
 *
 * `options` carries the logger's own `redactFunction` and `onFormatError` through to
 * the render. Without them this rendered the error with the library defaults, so an error
 * logged through `errorObject()` masked differently from the same values logged as params,
 * and a redaction failure here went to `console.error` even when the caller had provided a
 * handler - twice for one log call, since `handleLog` reports separately for the params.
 *
 * `willRender` says whether the log call has params, so the result is rendered as a
 * template: only the prefix is one. The error's own text can hold `{{...}}` too, and is
 * data to log as it is.
 */
export function prepareErrorObjectLog(
  prefix: string | null | undefined,
  error: unknown,
  options?: ErrorToStringOptions,
  willRender = false,
): string {
  // A JavaScript caller can leave the prefix out, or pass a value of another type.
  prefix = (
    typeof prefix === 'string' ? prefix : describeNonStringMessage(prefix ?? '')
  ).trim();

  let prefixLine = '';

  if (prefix.length > 0) {
    prefixLine = prefix + ': ' + DOUBLE_EOL;
  }

  const errorText = errorToString(error, undefined, options);

  return prefixLine + (willRender ? escapePlaceholders(errorText) : errorText);
}
