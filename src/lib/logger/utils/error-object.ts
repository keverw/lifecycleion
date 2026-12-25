import { DOUBLE_EOL } from '../../constants';
import type { FormatErrorHandler } from '../../internal/format-reporter';
import { capToMaxRenderLength } from '../../internal/render-budget';
import { describeNonStringMessage } from './non-string-message';

/**
 * The prefix of an `errorObject()` entry as text, trimmed. Empty for no prefix, which a
 * JavaScript caller can also mean by `null` or `undefined`.
 */
export function prepareErrorObjectPrefix(
  prefix: unknown,
  onFormatError?: FormatErrorHandler,
): string {
  return (
    typeof prefix === 'string'
      ? prefix
      : describeNonStringMessage(prefix ?? '', onFormatError)
  ).trim();
}

/**
 * An `errorObject()` line: the prefix, set apart from the rendered error after it, which
 * the logger has already held to the render limit. The prefix gets a limit of its own, so
 * a long one cannot push out the error, and gets it before the two are joined, since
 * joining strings near the engine's own limit throws.
 */
export function joinErrorObject(prefix: string, errorText: string): string {
  return prefix === ''
    ? errorText
    : `${capToMaxRenderLength(prefix)}: ${DOUBLE_EOL}${errorText}`;
}
