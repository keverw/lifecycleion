/**
 * Internal types used by Logger and LoggerService
 * These are not part of the public API
 */

import type { LogOptions } from './types';

/**
 * Marks the options of an `errorObject()` call: the key, whose value must be
 * {@link ERROR_OBJECT_TOKEN}. A symbol, so that it survives a `handleLog()` override that
 * spreads the options it forwards, and no name a caller's own options hold can be it.
 */
export const ERROR_OBJECT_ENTRY = Symbol('errorObject entry');

/**
 * The value of {@link ERROR_OBJECT_ENTRY}. A separate object, since the key is handed to
 * any `Proxy` a caller passes as options, which can answer with it. An ordinary log call
 * must never write out an `error` its options happen to hold.
 */
export const ERROR_OBJECT_TOKEN: object = Object.freeze({});

/**
 * Internal options for handleLog method
 * Extends LogOptions with internal-only fields
 */
export interface HandleLogOptions extends LogOptions {
  serviceName?: string;
  entityName?: string;
  error?: unknown;
  /** An `errorObject()` call: the message is the prefix, and `error` is rendered after it. */
  [ERROR_OBJECT_ENTRY]?: object;
}
