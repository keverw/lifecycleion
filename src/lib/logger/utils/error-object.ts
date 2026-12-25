import { DOUBLE_EOL } from '../../constants';
import type { FormatErrorHandler } from '../../internal/format-reporter';
import { capToMaxRenderLength } from '../../internal/render-budget';
import { describeNonStringMessage } from './non-string-message';

/**
 * The template an `errorObject()` entry starts with: its prefix, trimmed, set apart from
 * the rendered error the logger puts after it. Empty for no prefix, which a JavaScript
 * caller can also mean by `null` or `undefined`.
 */
export function prepareErrorObjectPrefix(
  prefix: unknown,
  onFormatError?: FormatErrorHandler,
): string {
  const text = capToMaxRenderLength(
    (typeof prefix === 'string'
      ? prefix
      : describeNonStringMessage(prefix ?? '', onFormatError)
    ).trim(),
  );

  return text === '' ? '' : `${text}: ${DOUBLE_EOL}`;
}
