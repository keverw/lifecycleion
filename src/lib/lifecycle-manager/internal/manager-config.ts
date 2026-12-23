import { containDeferredResult } from '../../internal/adopt-promise';
import { isObjectLike } from '../../internal/is-object-like';
import { isNullish } from '../../internal/is-nullish';
import { isOptionsObject } from './options-object';
import { isFunction } from '../../is-function';
import { finiteClampMin } from '../../clamp';
import {
  assertDurationMS,
  resolveTimeoutMS,
  toTimerDelayMS,
} from '../../internal/timer-limits';
import { DEFAULT_SHUTDOWN_TIMEOUT_MS } from '../constants';
import type {
  LifecycleManagerOptions,
  RepeatedShutdownRequestPolicy,
} from '../types';

/**
 * A shutdown pass's options, resolved against the manager's defaults.
 *
 * Resolved by the acceptance step rather than by the pass, so the validation that could
 * throw happens on the side of the latch where a throw costs nothing. The caller's
 * options were read before that, into a snapshot.
 */
export interface ShutdownPassOptions {
  /**
   * Already validated and clamped to a usable timer delay by `resolveOperationTimeoutMS()`
   * - the call's own value, or the constructor's `shutdownOptions.timeoutMS` (itself
   * resolved by `resolveTimeoutMS()`); `0` means no timer.
   */
  readonly timeoutMS: number;
  readonly retryStalled: boolean;
  readonly keepStuckDependencies: boolean;
  readonly allowStopWithPendingStarts: boolean;
  readonly waitForAbandonedStarts: boolean;
  readonly abortPendingStarts: boolean;
}

/** The constructor's `repeatedShutdownRequestPolicy`, validated and defaulted. */
export interface RepeatedShutdownPolicyConfig {
  readonly forceAfterCount: number;
  readonly withinMS: number;
  readonly armedAfterFailureMS: number;
  readonly countManualRetriesTowardEscalation: boolean;
  readonly hasExplicitArmedAfterFailureMS: boolean;
  readonly onForceShutdown: RepeatedShutdownRequestPolicy['onForceShutdown'];
}

/**
 * The manager's constructor options, validated and defaulted once. Frozen: nothing
 * here changes after construction.
 */
export interface ManagerConfig {
  /** The service name the manager's log lines are scoped to. */
  readonly name: string;
  readonly shutdownWarningTimeoutMS: number;
  readonly messageTimeoutMS: number;
  readonly startupTimeoutMS: number;
  readonly startupOptions: { readonly keepStuckDependencies: boolean };
  readonly shutdownOptions: ShutdownPassOptions;
  readonly attachSignalsBeforeStartup: boolean;
  readonly attachSignalsOnStart: boolean;
  readonly detachSignalsOnStop: boolean;
  readonly repeatedShutdownRequestPolicy:
    RepeatedShutdownPolicyConfig | undefined;
  readonly onReloadRequested: LifecycleManagerOptions['onReloadRequested'];
  readonly onInfoRequested: LifecycleManagerOptions['onInfoRequested'];
  readonly onDebugRequested: LifecycleManagerOptions['onDebugRequested'];
}

/**
 * Validate and default the constructor's options, reading each one once, in this
 * order: `name` first, which the constructor builds its service logger from once every
 * option is validated.
 *
 * Invalid configuration is refused before registering signal/exit hooks. Constructor
 * failures are synchronous and have no lifecycle result net to classify, so they use
 * the unbranded shared timer helpers: a caller can construct another manager inside a
 * component getter, and its validation error must not become this manager's refusal.
 */
export function resolveManagerConfig(
  options: LifecycleManagerOptions,
): ManagerConfig {
  const name = resolveManagerName(options.name);
  // Warning timeouts retain their documented negative opt-out; other durations do not
  // have a negative sentinel. Null and undefined select a configured default.
  const requestedWarningTimeout = options.shutdownWarningTimeoutMS;
  const warningTimeout = requestedWarningTimeout ?? 500;
  assertDurationMS(warningTimeout, 'shutdownWarningTimeoutMS');
  const shutdownWarningTimeoutMS =
    warningTimeout < 0 ? -1 : toTimerDelayMS(warningTimeout);
  const messageTimeoutMS = resolveTimeoutMS(
    options.messageTimeoutMS,
    5000,
    'messageTimeoutMS',
  );
  const startupTimeoutMS = resolveTimeoutMS(
    options.startupTimeoutMS,
    60000,
    'startupTimeoutMS',
  );
  // What `startupOptions` and `shutdownOptions` each fall back to, neither to the other.
  const shouldKeepStuckDependenciesByDefault = configFlag(
    options.keepStuckDependencies,
    'keepStuckDependencies',
    true,
  );
  const startupOptions = Object.freeze({
    keepStuckDependencies: configFlag(
      configObject(options.startupOptions, 'startupOptions')
        ?.keepStuckDependencies,
      'startupOptions.keepStuckDependencies',
      shouldKeepStuckDependenciesByDefault,
    ),
  });
  // Each field read once, off the caller's object itself, so inherited and
  // non-enumerable ones - a class getter's timeout - count like own fields; a spread
  // copy would drop them. Each is validated as it is read, before the next is read: a
  // flag is exactly a boolean, or left out for its default, and anything else - `0`,
  // `'yes'`, a promise - is refused rather than read as truthy or falsy.
  const requestedShutdownOptions = configObject(
    options.shutdownOptions,
    'shutdownOptions',
  );
  // The name `keepStuckDependencies` had: refused, so that a plain JavaScript caller's
  // setting is not silently dropped.
  const renamed: unknown = (
    requestedShutdownOptions as { haltOnStall?: unknown } | undefined
  )?.haltOnStall;
  if (!isNullish(renamed)) {
    refuseConfig(
      renamed,
      'shutdownOptions.haltOnStall is not an option, use shutdownOptions.keepStuckDependencies',
    );
  }
  const shutdownTimeoutMS = resolveTimeoutMS(
    requestedShutdownOptions?.timeoutMS,
    DEFAULT_SHUTDOWN_TIMEOUT_MS,
    'shutdownOptions.timeoutMS',
  );
  const shouldRetryStalled = configFlag(
    requestedShutdownOptions?.retryStalled,
    'shutdownOptions.retryStalled',
    true,
  );
  const shouldKeepStuckDependencies = configFlag(
    requestedShutdownOptions?.keepStuckDependencies,
    'shutdownOptions.keepStuckDependencies',
    shouldKeepStuckDependenciesByDefault,
  );
  const allowStopWithPendingStarts = configFlag(
    requestedShutdownOptions?.allowStopWithPendingStarts,
    'shutdownOptions.allowStopWithPendingStarts',
    false,
  );
  const shouldWaitForAbandonedStarts = configFlag(
    requestedShutdownOptions?.waitForAbandonedStarts,
    'shutdownOptions.waitForAbandonedStarts',
    false,
  );
  const shouldAbortPendingStarts = configFlag(
    requestedShutdownOptions?.abortPendingStarts,
    'shutdownOptions.abortPendingStarts',
    false,
  );
  const shutdownOptions: ShutdownPassOptions = Object.freeze({
    retryStalled: shouldRetryStalled,
    keepStuckDependencies: shouldKeepStuckDependencies,
    allowStopWithPendingStarts,
    waitForAbandonedStarts: shouldWaitForAbandonedStarts,
    abortPendingStarts: shouldAbortPendingStarts,
    timeoutMS: shutdownTimeoutMS,
  });

  // The rest are read in property order.
  return Object.freeze({
    name,
    shutdownWarningTimeoutMS,
    messageTimeoutMS,
    startupTimeoutMS,
    startupOptions,
    shutdownOptions,
    attachSignalsBeforeStartup: configFlag(
      options.attachSignalsBeforeStartup,
      'attachSignalsBeforeStartup',
      false,
    ),
    attachSignalsOnStart: configFlag(
      options.attachSignalsOnStart,
      'attachSignalsOnStart',
      false,
    ),
    detachSignalsOnStop: configFlag(
      options.detachSignalsOnStop,
      'detachSignalsOnStop',
      false,
    ),
    repeatedShutdownRequestPolicy: resolveRepeatedShutdownPolicy(
      configObject(
        options.repeatedShutdownRequestPolicy,
        'repeatedShutdownRequestPolicy',
      ),
    ),
    onReloadRequested: resolveOptionalCallback(
      options.onReloadRequested,
      'onReloadRequested',
    ),
    onInfoRequested: resolveOptionalCallback(
      options.onInfoRequested,
      'onInfoRequested',
    ),
    onDebugRequested: resolveOptionalCallback(
      options.onDebugRequested,
      'onDebugRequested',
    ),
  });
}

/**
 * The manager's name: `null` or omitted means the default, as it does for every other
 * option here. Anything else must be a non-empty string - it scopes every log line the
 * manager writes - refused now rather than handed to the caller's logger.
 */
function resolveManagerName(name: string | null | undefined): string {
  if (isNullish(name)) {
    return 'lifecycle-manager';
  }

  if (typeof name !== 'string' || name === '') {
    refuseConfig(name, 'name must be a non-empty string');
  }

  return name;
}

/**
 * An optional callback option: `null` or omitted means none, as it does for every other
 * option here. Anything else must be a function, refused now rather than reported the
 * first time a signal calls it.
 */
function resolveOptionalCallback<T>(
  callback: T | null | undefined,
  field: string,
): T | undefined {
  if (isNullish(callback)) {
    return undefined;
  }

  if (!isFunction(callback)) {
    refuseConfig(callback, `${field} must be a function`);
  }

  return callback;
}

/** The escalation window `withinMS` defaults to. */
const DEFAULT_REPEATED_SHUTDOWN_WITHIN_MS = 2000;

function resolveRepeatedShutdownPolicy(
  policy: RepeatedShutdownRequestPolicy | null | undefined,
): RepeatedShutdownPolicyConfig | undefined {
  // Null selects the default - no policy - as it does for every other option here.
  if (isNullish(policy)) {
    return undefined;
  }

  // Type-checked as it is read, so a refusal of a later field cannot leave a promise
  // here unobserved; its range is checked once the window it defaults from is known.
  const requestedArmedAfterFailureMS = configNumber(
    policy.armedAfterFailureMS,
    'repeatedShutdownRequestPolicy.armedAfterFailureMS',
  );
  // Require at least one follow-up request so threshold comparisons stay meaningful.
  const forceAfterCount = finiteClampMin(
    configNumber(
      policy.forceAfterCount,
      'repeatedShutdownRequestPolicy.forceAfterCount',
    ),
    1,
    3,
  );
  // A zero-width window is valid and counts only same-tick requests. Invalid
  // explicit durations fail instead of changing the operator's escalation policy.
  const withinMS = resolveTimeoutMS(
    policy.withinMS,
    DEFAULT_REPEATED_SHUTDOWN_WITHIN_MS,
    'repeatedShutdownRequestPolicy.withinMS',
  );
  // Derived from the default window when `withinMS` is zero: that option only narrows
  // the active-shutdown window, and a derived `0` would be the explicit sentinel that
  // disables post-failure arming.
  const armedAfterFailureMS = resolveTimeoutMS(
    requestedArmedAfterFailureMS,
    toTimerDelayMS(
      (withinMS === 0 ? DEFAULT_REPEATED_SHUTDOWN_WITHIN_MS : withinMS) *
        forceAfterCount,
    ),
    'repeatedShutdownRequestPolicy.armedAfterFailureMS',
  );

  return Object.freeze({
    forceAfterCount,
    withinMS,
    armedAfterFailureMS,
    countManualRetriesTowardEscalation: configFlag(
      policy.countManualRetriesTowardEscalation,
      'repeatedShutdownRequestPolicy.countManualRetriesTowardEscalation',
      false,
    ),
    hasExplicitArmedAfterFailureMS: !isNullish(requestedArmedAfterFailureMS),
    onForceShutdown: requireForceShutdownCallback(policy.onForceShutdown),
  });
}

/**
 * The policy's `onForceShutdown`, which it requires: a policy without one could only
 * report a missing callback at the moment escalation fires.
 */
function requireForceShutdownCallback(
  callback: RepeatedShutdownRequestPolicy['onForceShutdown'],
): RepeatedShutdownRequestPolicy['onForceShutdown'] {
  if (!isFunction(callback)) {
    refuseConfig(
      callback,
      'repeatedShutdownRequestPolicy.onForceShutdown must be a function',
    );
  }

  return callback;
}

/**
 * Refuse a configuration value, as the constructor refuses every invalid option. A
 * promise or other thenable there - an accidentally `async` getter's - has its
 * rejection observed first, so refusing it does not leave that rejection unhandled.
 */
export function refuseConfig(value: unknown, message: string): never {
  if (isObjectLike(value)) {
    void containDeferredResult(value);
  }
  throw new TypeError(message);
}

/** A configuration flag: `isOnByDefault` when left out or `null`, otherwise a boolean. */
export function configFlag(
  value: unknown,
  name: string,
  isOnByDefault: boolean,
): boolean {
  if (isNullish(value)) {
    return isOnByDefault;
  }
  if (typeof value !== 'boolean') {
    refuseConfig(value, `${name} must be a boolean`);
  }
  return value;
}

/** A configuration number, as read: left out or `null` for its default. */
function configNumber<T>(value: T, name: string): T {
  if (!isNullish(value) && typeof value !== 'number') {
    refuseConfig(value, `${name} must be a number`);
  }
  return value;
}

/**
 * A configuration object - the options themselves, or one nested in them: `undefined`
 * when left out or `null`, otherwise an object that is not an array, a function, or a
 * promise or other thenable ({@link isOptionsObject}).
 */
export function configObject<T>(
  value: T | null | undefined,
  name: string,
): T | undefined {
  if (isNullish(value)) {
    return undefined;
  }
  if (!isOptionsObject(value)) {
    throw new TypeError(`${name} must be an options object`);
  }
  return value;
}
