import { DOUBLE_EOL } from '../../constants';
import type { FormatErrorHandler } from '../../internal/format-reporter';
import {
  capToMaxRenderLength,
  MAX_RENDER_LENGTH,
} from '../../internal/render-budget';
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
 * How long the prefix of an `errorObject()` line can be: a tenth of what the line may be.
 * JSON output holds the whole line to {@link MAX_RENDER_LENGTH} once encoded, which can
 * make a character six long, and cuts it from the end, where the error is.
 */
const MAX_PREFIX_LENGTH = MAX_RENDER_LENGTH / 10;

/**
 * An `errorObject()` line: the prefix, set apart from the rendered error after it, which
 * the logger has already held to the render limit. The prefix has a lower limit of its
 * own, so a long one cannot push out the error. It is cut before the two are joined, since
 * joining strings near the engine's own limit throws.
 */
export function joinErrorObject(prefix: string, errorText: string): string {
  return prefix === ''
    ? errorText
    : `${capToMaxRenderLength(prefix, MAX_PREFIX_LENGTH)}: ${DOUBLE_EOL}${errorText}`;
}
