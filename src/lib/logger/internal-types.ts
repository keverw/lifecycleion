/**
 * Internal types used by Logger and LoggerService
 * These are not part of the public API
 */

import type { LogOptions } from './types';

/**
 * Marks the options of an `errorObject()` call. A symbol, not a named option: a caller's
 * own options object can hold any name beside an `error`, and would then have that error
 * written out by an ordinary log call. Its value is the symbol itself, so an options
 * `Proxy` that answers `true` for every key does not set it either.
 */
export const ERROR_OBJECT_ENTRY = Symbol('errorObject entry');

/**
 * Internal options for handleLog method
 * Extends LogOptions with internal-only fields
 */
export interface HandleLogOptions extends LogOptions {
  serviceName?: string;
  entityName?: string;
  error?: unknown;
  /** An `errorObject()` call: the message is the prefix, and `error` is rendered after it. */
  [ERROR_OBJECT_ENTRY]?: typeof ERROR_OBJECT_ENTRY;
}
