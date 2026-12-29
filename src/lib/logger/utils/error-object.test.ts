import { describe, expect, test } from 'bun:test';
import { DOUBLE_EOL } from '../../constants';
import { joinErrorObject, prepareErrorObjectPrefix } from './error-object';

describe('prepareErrorObjectPrefix', () => {
  test('trims the prefix', () => {
    expect(prepareErrorObjectPrefix('  Failed to process  ')).toBe(
      'Failed to process',
    );
  });

  test.each(['', '   ', undefined, null])('is empty for %p', (prefix) => {
    expect(prepareErrorObjectPrefix(prefix)).toBe('');
  });

  test('does not write the fields of a prefix that is an object', () => {
    expect(prepareErrorObjectPrefix({ password: 'hunter2' })).toBe(
      '[message is an object, not a string]',
    );
  });
});

describe('joinErrorObject', () => {
  test('sets the prefix apart from the error', () => {
    expect(joinErrorObject('Failed', 'boom')).toBe(`Failed: ${DOUBLE_EOL}boom`);
  });

  test('is the error alone with no prefix', () => {
    expect(joinErrorObject('', 'boom')).toBe('boom');
  });

  test('holds the prefix to a tenth of the render limit and keeps the error', () => {
    const line = joinErrorObject('x'.repeat(2_000_000), 'boom');
    expect(line.length).toBeLessThan(100_100);
    expect(line).toEndWith(`[max length exceeded]: ${DOUBLE_EOL}boom`);
  });
});
