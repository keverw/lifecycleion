import { expect, test } from 'bun:test';
import { objectToString } from './object-to-string';

class Text {
  public toString(): string {
    return 'text';
  }
}

test.each([
  ['a class with toString()', new Text()],
  ['a Date', new Date(0)],
  ['an array', [1, [2, 3]]],
  ['a URL', new URL('https://host.test/a')],
  ['a wrapped number', new Object(5)],
  [
    'a null toPrimitive',
    Object.assign(new Text(), { [Symbol.toPrimitive]: null }),
  ],
  [
    'an object toString() and a valueOf()',
    { toString: () => ({}), valueOf: (): number => 7 },
  ],
  [
    'a toPrimitive told its hint',
    { [Symbol.toPrimitive]: (hint: string) => hint },
  ],
  ['a null result', { toString: () => null }],
])('answers as String() does for %s', (_name, value) => {
  // eslint-disable-next-line @typescript-eslint/no-base-to-string
  expect(objectToString(value)).toBe(String(value));
});

test.each([
  ['no conversion at all', Object.create(null) as object],
  ['only objects', { toString: () => ({}), valueOf: () => ({}) }],
  [
    'a toPrimitive that answers an object',
    { [Symbol.toPrimitive]: () => ({}) },
  ],
  ['a toPrimitive that is no function', { [Symbol.toPrimitive]: 5 }],
])('throws a TypeError as String() does for %s', (_name, value) => {
  // eslint-disable-next-line @typescript-eslint/no-base-to-string
  expect(() => String(value)).toThrow(TypeError);
  expect(() => objectToString(value)).toThrow(TypeError);
});

test('a member added to Object.prototype is not taken for the text', () => {
  const prototype = Object.prototype as { text?: string };
  prototype.text = 'inherited';
  try {
    const value = { toString: () => ({}), valueOf: (): number => 7 };
    expect(objectToString(value)).toBe('7');
  } finally {
    delete prototype.text;
  }
});
