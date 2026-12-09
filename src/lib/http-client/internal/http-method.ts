import { isHTTPToken } from './http-token';
import { asciiUppercase } from '../../internal/ascii-text';

/**
 * What is wrong with `method` as a method name - completing "the method …" - or
 * `undefined` when nothing is: a method is a non-empty RFC 9110 token. Never the method
 * itself, which may be text pasted in whole. The rule `request()` and every adapter hold
 * a method to.
 */
export function describeNonTokenMethod(method: string): string | undefined {
  if (method === '') {
    return 'is empty';
  }
  if (!isHTTPToken(method)) {
    return 'is not a valid HTTP method name (got a string with characters an HTTP token does not allow)';
  }
  return undefined;
}

/**
 * `method` uppercased, whatever it is - so `'post'` is `POST` for the non-idempotent check
 * and method filters, and every transport sends one method for it: Node's `http`
 * uppercases every method, `fetch` only six, and node-fetch every one.
 */
export function normalizeMethod(method: string): string {
  return asciiUppercase(method);
}
