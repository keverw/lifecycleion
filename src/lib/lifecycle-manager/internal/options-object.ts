import { containDeferredResult } from '../../internal/adopt-promise';
import { isObjectLike } from '../../internal/is-object-like';

/**
 * Whether a value given where an options object belongs is one: an object that is not
 * an array, a function, or a promise or other thenable. Telling a thenable reads its
 * `then`, once, and a thenable - one passed as a whole options object, or found inside
 * an array or function - has its rejection observed here, so the caller can refuse the
 * value without leaving that rejection unhandled. A value `Array.isArray` cannot
 * classify (a revoked proxy) is not one either.
 */
export function isOptionsObject(value: unknown): value is object {
  if (!isObjectLike(value)) {
    return false;
  }
  if (containDeferredResult(value) !== false) {
    return false;
  }
  if (typeof value !== 'object') {
    return false;
  }
  try {
    return !Array.isArray(value);
  } catch {
    return false;
  }
}
