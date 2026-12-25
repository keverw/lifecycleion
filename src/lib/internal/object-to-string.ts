import { containDeferredResult } from './adopt-promise';
import { isObjectLike } from './is-object-like';

/**
 * `String(value)` for an object, run step by step as the language defines it, so that a
 * promise one of its methods returns is seen. `String()` throws for one and drops it, and
 * its rejection, from an async `toString()` say, would then end the process unhandled.
 *
 * @throws What the methods throw, or a `TypeError` when none returns a primitive.
 */
export function objectToString(value: object): string {
  const call = (method: unknown, args: unknown[]): { text?: string } => {
    const result: unknown = Reflect.apply(
      method as (...args: unknown[]) => unknown,
      value,
      args,
    );

    if (isObjectLike(result)) {
      containDeferredResult(result);

      return {};
    }

    // A template literal, which refuses a symbol as `String()` of the object would.
    return { text: `${result as string}` };
  };

  const toPrimitive: unknown = Reflect.get(value, Symbol.toPrimitive, value);
  let text: string | undefined;

  if (toPrimitive !== undefined && toPrimitive !== null) {
    text = call(toPrimitive, ['string']).text;
  } else {
    for (const name of ['toString', 'valueOf']) {
      const method: unknown = Reflect.get(value, name, value);

      if (typeof method === 'function') {
        text = call(method, []).text;
      }

      if (text !== undefined) {
        break;
      }
    }
  }

  if (text === undefined) {
    throw new TypeError('Cannot convert object to primitive value');
  }

  return text;
}
