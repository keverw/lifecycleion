import { describe, expect, test } from 'bun:test';
import { DOUBLE_EOL } from '../../constants';
import { prepareErrorObjectPrefix } from './error-object';

describe('prepareErrorObjectPrefix', () => {
  test('sets the trimmed prefix apart from the error', () => {
    expect(prepareErrorObjectPrefix('  Failed to process  ')).toBe(
      `Failed to process: ${DOUBLE_EOL}`,
    );
  });

  test.each(['', '   ', undefined, null])('is empty for %p', (prefix) => {
    expect(prepareErrorObjectPrefix(prefix)).toBe('');
  });

  test('holds the prefix to the render limit', () => {
    const prefix = prepareErrorObjectPrefix('x'.repeat(2_000_000));
    expect(prefix.length).toBeLessThan(1_000_100);
    expect(prefix).toEndWith(`[max length exceeded]: ${DOUBLE_EOL}`);
  });

  test('does not write the fields of a prefix that is an object', () => {
    expect(prepareErrorObjectPrefix({ password: 'hunter2' })).toBe(
      `[message is an object, not a string]: ${DOUBLE_EOL}`,
    );
  });
});
