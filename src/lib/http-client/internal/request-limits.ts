/**
 * Validating and resolving the per-request limits - the attempt timeout and the response
 * size limit - as the client, its builders and the adapters read them.
 */

import { describeNumberOrType } from '../../internal/describe-value';
import { isNullish } from '../../internal/is-nullish';
import {
  assertDurationMS,
  clampTimerDelayMS,
} from '../../internal/timer-limits';
import { DEFAULT_MAX_RESPONSE_BYTES, DEFAULT_TIMEOUT_MS } from '../consts';

/**
 * Reject a request timeout that {@link resolveRequestTimeoutMS} would refuse, without
 * resolving it. Builders validate when the value is set but keep nullish as-is, so it
 * still inherits the client value at dispatch. One check keeps both sites agreeing on
 * what is invalid and on the error's label.
 */
export function validateRequestTimeoutMS(
  requested: unknown,
  label = 'HTTP request timeout',
): asserts requested is number | null | undefined {
  if (!isNullish(requested)) {
    assertDurationMS(requested, label);
  }
}

/**
 * The per-attempt timeout a request will actually run under.
 *
 * Null and undefined select the configured default. `<= 0` disables the per-attempt
 * timer, as `HTTPClientConfig.timeout` and `HTTPRequestOptions.timeout` document, and so
 * does `Infinity`, which is what a caller writes to mean "no timeout". A finite value past
 * `MAX_TIMER_MS` is clamped there, the closest wait a timer can keep. `NaN` and any
 * non-nullish value that is not a number fail clearly: `NaN` - `Number(process.env.UNSET)`
 * - fits neither "armed" nor "disabled", and would leave the attempt without a timer while
 * the upload-settle wait could never expire.
 */
export function resolveRequestTimeoutMS(
  requested: unknown,
  defaultMS: number = DEFAULT_TIMEOUT_MS,
  label?: string,
): number {
  validateRequestTimeoutMS(requested, label);
  if (isNullish(requested)) {
    return defaultMS;
  }

  if (requested <= 0 || requested === Number.POSITIVE_INFINITY) {
    return 0;
  }

  return clampTimerDelayMS(requested);
}

/**
 * Reject a response size limit that {@link resolveMaxResponseBytes} would refuse, without
 * resolving it. Builders validate when the value is set but keep nullish as-is, so it
 * still inherits the client value at dispatch, as {@link validateRequestTimeoutMS} does
 * for the timeout.
 *
 * A positive integer, or `Infinity` for no limit. `0` is refused rather than read as
 * "disabled" the way a zero timeout is: a limit of nothing would fail every response with
 * a body, and a caller who wants no limit says so with `Infinity`. A fraction, `NaN` and a
 * non-number are refused for the reason `NaN` is refused for a timeout - each is a mistake
 * upstream, not a request for a default.
 */
export function validateMaxResponseBytes(
  requested: unknown,
  label = 'HTTP request maxResponseBytes',
): asserts requested is number | null | undefined {
  if (isNullish(requested) || requested === Number.POSITIVE_INFINITY) {
    return;
  }

  if (
    typeof requested !== 'number' ||
    !Number.isInteger(requested) ||
    requested <= 0
  ) {
    throw new TypeError(
      `${label} must be a positive integer, or Infinity for no limit (got ${describeNumberOrType(requested)})`,
    );
  }
}

/**
 * The response size limit a request will actually run under: null and undefined select
 * `defaultBytes`, anything else is validated by {@link validateMaxResponseBytes} and kept
 * as given. `Infinity` is kept too, and adapters read it as no limit.
 */
export function resolveMaxResponseBytes(
  requested: unknown,
  defaultBytes: number = DEFAULT_MAX_RESPONSE_BYTES,
  label?: string,
): number {
  validateMaxResponseBytes(requested, label);

  return isNullish(requested) ? defaultBytes : requested;
}
