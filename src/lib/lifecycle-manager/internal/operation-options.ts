import type {
  BroadcastOptions,
  GetValueOptions,
  RegisterOptions,
  RestartAllOptions,
  RestartComponentOptions,
  SendMessageOptions,
  StartComponentOptions,
  StartupOptions,
  StopAllOptions,
  StopComponentOptions,
  UnregisterOptions,
} from '../types';
import { containDeferredResult } from '../../internal/adopt-promise';
import { isObjectLike } from '../../internal/is-object-like';
import { copyBoundedArray } from './bounded-array-copy';
import { isOptionsObject } from './options-object';
import { invalidOperationOptionError } from './operation-policy';

/*
 * A caller's options object, read once, at the start of the operation it configures.
 * Fields are read in the order each snapshot's object literal lists them.
 *
 * The object is the caller's: any field can be a getter, or the object a `Proxy`, and a
 * read runs the caller's code - which can throw, answer differently the second time, or
 * re-enter the manager. Each operation reads every field it may use exactly once, in a
 * fixed order, after the refusals that need no options, and then makes one re-entry
 * check. Everything after that works from the frozen snapshot.
 *
 * The snapshot types are branded, so internal code that takes one cannot be handed the
 * caller's object instead: re-reading it deeper in is a compile error. A read that
 * throws is not caught here; the public safety net classifies it as `operation_crashed`.
 * Each value's type is checked as it is read, before the next is read - the options
 * object itself and any nested one must be an object that is not an array, a function
 * or a thenable, read through its properties, a flag a boolean, a timeout a number - and anything else, a promise
 * included, is refused as `invalid_options` ({@link refuseOption}). A value left out, or
 * `null`, takes its default. Further validation (a timeout's range, say) stays with the code
 * that uses it, so an operation can still refuse for availability before it refuses a
 * range it would never use.
 */

declare const snapshotBrand: unique symbol;

/** `T`, read once and frozen, branded so the caller's own object does not satisfy it. */
type Snapshot<T, Brand extends string> = Readonly<T> & {
  readonly [snapshotBrand]: Brand;
};

/** Every field of an options type, present and neither `null` nor `undefined`. */
type Resolved<T> = { [K in keyof T]-?: Exclude<T[K], null | undefined> };

function freezeSnapshot<S extends { readonly [snapshotBrand]: string }>(
  values: Omit<S, typeof snapshotBrand>,
): S {
  return Object.freeze(values) as S;
}

export type StartOptionsSnapshot = Snapshot<
  Resolved<StartComponentOptions>,
  'StartComponentOptions'
>;

/** What a start reads when it is handed no options: nothing overridden. */
export const DEFAULT_START_OPTIONS: StartOptionsSnapshot = freezeSnapshot({
  allowDuringBulkStartup: false,
  forceStalled: false,
  allowNonRunningDependencies: false,
});

export function snapshotStartOptions(
  options: StartComponentOptions | null | undefined,
): StartOptionsSnapshot {
  return readStartOptions(objectOption(options, 'options'));
}

function readStartOptions(
  options: StartComponentOptions | null | undefined,
): StartOptionsSnapshot {
  return freezeSnapshot<StartOptionsSnapshot>({
    allowDuringBulkStartup: flagOption(
      options?.allowDuringBulkStartup,
      'allowDuringBulkStartup',
      false,
    ),
    forceStalled: flagOption(options?.forceStalled, 'forceStalled', false),
    allowNonRunningDependencies: flagOption(
      options?.allowNonRunningDependencies,
      'allowNonRunningDependencies',
      false,
    ),
  });
}

/** `timeout` is kept as read: it is validated where it is used, against the component's own. */
export type StopOptionsSnapshot = Snapshot<
  {
    allowStopWithRunningDependents: boolean;
    forceImmediate: boolean;
    timeout: StopComponentOptions['timeout'];
  },
  'StopComponentOptions'
>;

export function snapshotStopOptions(
  options: StopComponentOptions | null | undefined,
): StopOptionsSnapshot {
  return readStopOptions(objectOption(options, 'options'));
}

function readStopOptions(
  options: StopComponentOptions | null | undefined,
): StopOptionsSnapshot {
  return freezeSnapshot<StopOptionsSnapshot>({
    allowStopWithRunningDependents: flagOption(
      options?.allowStopWithRunningDependents,
      'allowStopWithRunningDependents',
      false,
    ),
    forceImmediate: flagOption(
      options?.forceImmediate,
      'forceImmediate',
      false,
    ),
    timeout: numberOption(options?.timeout, 'timeout'),
  });
}

export type RestartComponentOptionsSnapshot = Snapshot<
  {
    stopOptions: StopOptionsSnapshot;
    startOptions: StartOptionsSnapshot;
  },
  'RestartComponentOptions'
>;

export function snapshotRestartComponentOptions(
  restartOptions: RestartComponentOptions | null | undefined,
): RestartComponentOptionsSnapshot {
  const options = objectOption(restartOptions, 'options');
  // Each nested object is read through before the next is fetched, stop first, so a
  // getter of `startOptions` cannot change the stop options already taken.
  const stopOptions = readStopOptions(
    objectOption(options?.stopOptions, 'stopOptions'),
  );
  const startOptions = readStartOptions(
    objectOption(options?.startOptions, 'startOptions'),
  );
  return freezeSnapshot<RestartComponentOptionsSnapshot>({
    stopOptions,
    startOptions,
  });
}

/**
 * `timeoutMS` is kept as read: it is validated after the availability refusals.
 * `keepStuckDependencies` is `undefined` when not given, for the manager's `startupOptions` default.
 */
export type StartupOptionsSnapshot = Snapshot<
  {
    ignoreStalledComponents: boolean;
    timeoutMS: StartupOptions['timeoutMS'];
    keepStuckDependencies: boolean | undefined;
  },
  'StartupOptions'
>;

export function snapshotStartupOptions(
  options: StartupOptions | null | undefined,
): StartupOptionsSnapshot {
  return readStartupOptions(objectOption(options, 'options'));
}

function readStartupOptions(
  options: StartupOptions | null | undefined,
): StartupOptionsSnapshot {
  return freezeSnapshot<StartupOptionsSnapshot>({
    ignoreStalledComponents: flagOption(
      options?.ignoreStalledComponents,
      'ignoreStalledComponents',
      false,
    ),
    timeoutMS: numberOption(options?.timeoutMS, 'timeoutMS'),
    keepStuckDependencies: optionalFlagOption(
      options?.keepStuckDependencies,
      'keepStuckDependencies',
    ),
  });
}

/**
 * Each field as read, `undefined` when not given: the shutdown pass resolves them
 * against the manager's `shutdownOptions` defaults.
 */
export type StopAllOptionsSnapshot = Snapshot<
  Pick<
    StopAllOptions,
    | 'timeoutMS'
    | 'retryStalled'
    | 'keepStuckDependencies'
    | 'allowStopWithPendingStarts'
    | 'waitForAbandonedStarts'
    | 'abortPendingStarts'
  >,
  'StopAllOptions'
>;

export function snapshotStopAllOptions(
  options: StopAllOptions | null | undefined,
): StopAllOptionsSnapshot {
  return readStopAllOptions(objectOption(options, 'options'));
}

function readStopAllOptions(
  options: StopAllOptions | null | undefined,
): StopAllOptionsSnapshot {
  // The name `keepStuckDependencies` had: refused, so that a plain JavaScript caller's
  // setting is not silently dropped.
  const renamed: unknown = (
    options as { haltOnStall?: unknown } | null | undefined
  )?.haltOnStall;
  if (renamed !== undefined && renamed !== null) {
    refuseOption(
      renamed,
      'haltOnStall is not an option, use keepStuckDependencies',
    );
  }
  return freezeSnapshot<StopAllOptionsSnapshot>({
    timeoutMS: numberOption(options?.timeoutMS, 'timeoutMS'),
    retryStalled: optionalFlagOption(options?.retryStalled, 'retryStalled'),
    keepStuckDependencies: optionalFlagOption(
      options?.keepStuckDependencies,
      'keepStuckDependencies',
    ),
    allowStopWithPendingStarts: optionalFlagOption(
      options?.allowStopWithPendingStarts,
      'allowStopWithPendingStarts',
    ),
    waitForAbandonedStarts: optionalFlagOption(
      options?.waitForAbandonedStarts,
      'waitForAbandonedStarts',
    ),
    abortPendingStarts: optionalFlagOption(
      options?.abortPendingStarts,
      'abortPendingStarts',
    ),
  });
}

/** Both timeouts are kept as read: restart validates them after its re-entry check. */
export type RestartAllOptionsSnapshot = Snapshot<
  {
    startupOptions: StartupOptionsSnapshot;
    shutdownTimeoutMS: RestartAllOptions['shutdownTimeoutMS'];
  },
  'RestartAllOptions'
>;

export function snapshotRestartAllOptions(
  restartOptions: RestartAllOptions | null | undefined,
): RestartAllOptionsSnapshot {
  const options = objectOption(restartOptions, 'options');
  // The startup timeout is read ahead of `ignoreStalledComponents` here, as restart
  // always has, and both ahead of the shutdown timeout.
  const startupOptions = objectOption(
    options?.startupOptions,
    'startupOptions',
  );
  const startupTimeoutMS = numberOption(
    startupOptions?.timeoutMS,
    'startupOptions.timeoutMS',
  );
  const shouldIgnoreStalledComponents = flagOption(
    startupOptions?.ignoreStalledComponents,
    'ignoreStalledComponents',
    false,
  );
  const shouldKeepStuckDependencies = optionalFlagOption(
    startupOptions?.keepStuckDependencies,
    'startupOptions.keepStuckDependencies',
  );
  return freezeSnapshot<RestartAllOptionsSnapshot>({
    startupOptions: freezeSnapshot<StartupOptionsSnapshot>({
      ignoreStalledComponents: shouldIgnoreStalledComponents,
      timeoutMS: startupTimeoutMS,
      keepStuckDependencies: shouldKeepStuckDependencies,
    }),
    shutdownTimeoutMS: numberOption(
      options?.shutdownTimeoutMS,
      'shutdownTimeoutMS',
    ),
  });
}

export type RegisterOptionsSnapshot = Snapshot<
  Resolved<RegisterOptions>,
  'RegisterOptions'
>;

export function snapshotRegisterOptions(
  options: RegisterOptions | null | undefined,
): RegisterOptionsSnapshot {
  return readRegisterOptions(objectOption(options, 'options'));
}

function readRegisterOptions(
  options: RegisterOptions | null | undefined,
): RegisterOptionsSnapshot {
  return freezeSnapshot<RegisterOptionsSnapshot>({
    autoStart: flagOption(options?.autoStart, 'autoStart', false),
  });
}

export type UnregisterOptionsSnapshot = Snapshot<
  Resolved<UnregisterOptions>,
  'UnregisterOptions'
>;

export function snapshotUnregisterOptions(
  options: UnregisterOptions | null | undefined,
): UnregisterOptionsSnapshot {
  return readUnregisterOptions(objectOption(options, 'options'));
}

function readUnregisterOptions(
  options: UnregisterOptions | null | undefined,
): UnregisterOptionsSnapshot {
  return freezeSnapshot<UnregisterOptionsSnapshot>({
    // Defaults to true: only an explicit `false` opts out.
    stopIfRunning: flagOption(options?.stopIfRunning, 'stopIfRunning', true),
    forceStop: flagOption(options?.forceStop, 'forceStop', false),
  });
}

/** `timeout` is kept as read: availability and handler refusals take precedence over it. */
export type SendMessageOptionsSnapshot = Snapshot<
  {
    includeStopped: boolean;
    includeStalled: boolean;
    timeout: SendMessageOptions['timeout'];
  },
  'SendMessageOptions'
>;

export function snapshotSendMessageOptions(
  options: SendMessageOptions | null | undefined,
): SendMessageOptionsSnapshot {
  return readSendMessageOptions(objectOption(options, 'options'));
}

function readSendMessageOptions(
  options: SendMessageOptions | null | undefined,
): SendMessageOptionsSnapshot {
  return freezeSnapshot<SendMessageOptionsSnapshot>({
    includeStopped: flagOption(
      options?.includeStopped,
      'includeStopped',
      false,
    ),
    includeStalled: flagOption(
      options?.includeStalled,
      'includeStalled',
      false,
    ),
    timeout: numberOption(options?.timeout, 'timeout'),
  });
}

export type GetValueOptionsSnapshot = Snapshot<
  Resolved<GetValueOptions>,
  'GetValueOptions'
>;

export function snapshotGetValueOptions(
  options: GetValueOptions | null | undefined,
): GetValueOptionsSnapshot {
  return readGetValueOptions(objectOption(options, 'options'));
}

function readGetValueOptions(
  options: GetValueOptions | null | undefined,
): GetValueOptionsSnapshot {
  return freezeSnapshot<GetValueOptionsSnapshot>({
    includeStopped: flagOption(
      options?.includeStopped,
      'includeStopped',
      false,
    ),
    includeStalled: flagOption(
      options?.includeStalled,
      'includeStalled',
      false,
    ),
  });
}

/**
 * `componentNames` is copied as it is read (see {@link copyTargetNames}); `timeout` is
 * kept as read and validated by the broadcast before it selects any target.
 */
export type BroadcastOptionsSnapshot = Snapshot<
  {
    componentNames: ReadonlySet<unknown> | undefined;
    includeStopped: boolean;
    includeStalled: boolean;
    timeout: BroadcastOptions['timeout'];
  },
  'BroadcastOptions'
>;

export function snapshotBroadcastOptions(
  options: BroadcastOptions | null | undefined,
): BroadcastOptionsSnapshot {
  return readBroadcastOptions(objectOption(options, 'options'));
}

function readBroadcastOptions(
  options: BroadcastOptions | null | undefined,
): BroadcastOptionsSnapshot {
  return freezeSnapshot<BroadcastOptionsSnapshot>({
    componentNames: copyTargetNames(options?.componentNames ?? undefined),
    includeStopped: flagOption(
      options?.includeStopped,
      'includeStopped',
      false,
    ),
    includeStalled: flagOption(
      options?.includeStalled,
      'includeStalled',
      false,
    ),
    timeout: numberOption(options?.timeout, 'timeout'),
  });
}

/**
 * The most `componentNames` a broadcast filter is read for. Far above any registry this
 * manager is meant to hold - and duplicates or unknown names only cost a set entry each -
 * yet small enough that copying a list this long cannot stall the event loop.
 */
const MAX_BROADCAST_TARGET_NAMES = 100_000;

/**
 * The broadcast's `componentNames` filter, copied once by index - with the same bounded
 * copy `tryReadDependencies()` makes of a dependency list - into a set the filter
 * consults. The array is the caller's: a subclass or proxy runs its own code for
 * `length` and `includes`, and the filter would have asked it once per registered
 * component. A non-array, or a `length` that is not a plausible list size (a proxy can
 * claim `Infinity`), refuses the whole broadcast as an invalid option before it has
 * announced itself - as does a value `Array.isArray` cannot even classify (a revoked
 * proxy), which is no more usable as a list. A `length` or entry read that throws fails
 * it at the same point.
 */
function copyTargetNames(names: unknown): Set<unknown> | undefined {
  if (names === undefined) {
    return undefined;
  }
  let isArray: boolean;
  try {
    isArray = Array.isArray(names);
  } catch {
    isArray = false;
  }
  if (!isArray) {
    refuseOption(names, 'broadcastMessage componentNames must be an array');
  }
  const entries = copyBoundedArray(
    names as readonly unknown[],
    MAX_BROADCAST_TARGET_NAMES,
    (length) =>
      invalidOperationOptionError(
        `broadcastMessage componentNames has an implausible length: ${length} (at most ${String(MAX_BROADCAST_TARGET_NAMES)})`,
      ),
  );
  const copy = new Set<unknown>();
  // A non-string names no component; a promise there was observed as it was copied.
  for (const name of entries) {
    copy.add(name);
  }
  return copy;
}

/**
 * Refuse an option value as `invalid_options`. A promise or other thenable there - an
 * accidentally `async` getter's - has its rejection observed first, so refusing it does
 * not leave that rejection unhandled.
 */
function refuseOption(value: unknown, message: string): never {
  if (isObjectLike(value)) {
    void containDeferredResult(value);
  }
  throw invalidOperationOptionError(message);
}

/** A flag: `isOnByDefault` when left out or `null`, otherwise exactly a boolean. */
function flagOption(
  value: unknown,
  name: string,
  isOnByDefault: boolean,
): boolean {
  if (value === undefined || value === null) {
    return isOnByDefault;
  }
  if (typeof value !== 'boolean') {
    refuseOption(value, `${name} must be a boolean`);
  }
  return value;
}

/**
 * A flag whose default is applied later - from the manager's `shutdownOptions` or
 * `startupOptions` - kept `undefined` when left out or `null`.
 */
function optionalFlagOption(value: unknown, name: string): boolean | undefined {
  return value === undefined || value === null
    ? undefined
    : flagOption(value, name, false);
}

/**
 * A duration, as read: left out or `null` for the default, otherwise a number, whose
 * range the code that uses it validates.
 */
function numberOption<T>(value: T, name: string): T {
  if (value !== undefined && value !== null && typeof value !== 'number') {
    refuseOption(value, `${name} must be a number`);
  }
  return value;
}

/**
 * An options object - the operation's own, or one nested in it: `undefined` when left
 * out or `null`, otherwise an object that is not an array, a function, or a promise or
 * other thenable ({@link isOptionsObject}).
 */
function objectOption<T>(
  value: T | null | undefined,
  name: string,
): T | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (!isOptionsObject(value)) {
    throw invalidOperationOptionError(`${name} must be an options object`);
  }
  return value;
}
