import { isNullish } from '../internal/is-nullish';
import {
  MAX_COPIED_ARRAY_LENGTH,
  readArrayLength,
} from '../internal/array-copy';
import { isObjectLike } from '../internal/is-object-like';
import {
  noop,
  observeRejection,
  queueMicrotaskSafely,
} from '../internal/promise-reactions';
import { EventEmitter } from '../event-emitter';
import { ms } from '../unix-time-helpers';
import {
  reportCallbackError,
  safeHandleCallbackAndWait,
} from '../safe-handle-callback';
import {
  installGlobalEventTarget,
  isGlobalEventTargetAvailable,
} from '../global-event-target';
import { CurlyBrackets, type CurlyBracketsOptions } from '../curly-brackets';
import {
  capToMaxRenderLength,
  LOG_LINE,
  MAX_RENDER_LENGTH,
} from '../internal/render-budget';
import {
  adoptResult,
  containDeferredResult,
  UnreadableReturn,
} from '../internal/adopt-promise';
import { errorToString } from '../error-to-string';
import { describeError, isErrorValue, toError } from '../to-error';
import { readMember, readUnknownMember } from '../internal/read-member';
import { renderEventName } from '../internal/render-name';
import {
  ConsoleReportOnce,
  isConsoleReportActive,
  reportToConsole,
} from '../internal/report-to-console';
import {
  createFormatReporter,
  type FormatFailureKind,
  type FormatErrorHandler,
  type ReportFormatFailure,
} from '../internal/format-reporter';
import type {
  LogEntry,
  LogSink,
  DiagnosticSink,
  RedactFunction,
  LogType,
  LoggerOptions,
  LogOptions,
  BeforeExitResult,
  LoggerDiagnostic,
  LoggerExitPhase,
  LoggerExitRequest,
  LoggerExitState,
} from './types';
import {
  snapshotLogOptions,
  type SnapshotLogOptions,
} from './internal/log-options';
import { ArraySink } from './sinks/array';
import { CONSOLE_SINK_BRAND, ConsoleSink } from './sinks/console';
import { applyRedaction, markAllRedactionFailed } from './utils/redaction';
import { snapshotList } from '../internal/redact-paths';
import { describeNonStringMessage } from './utils/non-string-message';
import {
  joinErrorObject,
  prepareErrorObjectPrefix,
} from './utils/error-object';
import { ERROR_OBJECT_ENTRY, ERROR_OBJECT_TOKEN } from './internal-types';
import { LoggerService } from './logger-service';
import { diagnosticEntry } from './internal/diagnostic-entry';
import { registerSinkFailureReporter } from './internal/sink-failure-routing';
import { resolveTimeoutMS } from '../internal/timer-limits';
import { readCopiedIndex } from '../internal/array-indices';
import {
  describeNumberOrType,
  describeValue,
} from '../internal/describe-value';
import { raceDeadline } from '../internal/race-deadline';

const DEFAULT_LOGGER_CLOSE_TIMEOUT_MS = 60_000;

/**
 * An exit between its first request and its commit (see `Logger.recordExitRequest`).
 * `code` is what the requests made so far settled on; the other two bound the
 * replacement reports to one line, plus a count reported at the commit.
 */
interface PendingExit {
  code: number;
  replacementReport: ConsoleReportOnce;
  suppressedReplacements: number;
  // Where the exit stands, the code it committed once it has, and the read-only
  // `LoggerExitState` over them that `beforeExitCallback` is passed.
  phase: LoggerExitPhase;
  committedCode: number | undefined;
  state: LoggerExitState;
}

/**
 * Whether the event was dispatched on a DOM element rather than on the global object.
 *
 * A DOM element is identified by a string `tagName`, which the global object and the
 * polyfilled backing `EventTarget` both lack. Used to tell an event belonging to the
 * page from a report meant for this library.
 */
function isElementTarget(event: Event): boolean {
  const target: unknown = readMember(event, 'target');

  if (target === null || target === undefined || typeof target !== 'object') {
    return false;
  }

  let tagName: unknown;

  try {
    tagName = (target as Record<string, unknown>).tagName;
  } catch {
    return false;
  }

  return typeof tagName === 'string';
}

/**
 * Whether this `'error'` event is a `CustomEvent` somebody else dispatched.
 *
 * A genuine report reaching this listener is an `ErrorEvent` - what a browser dispatches
 * for an uncaught error, and what `safe-handle-callback` and the polyfill dispatch on the
 * global - or the bare `Event` a resource failure fires. A `CustomEvent` named `'error'`
 * is the page's own: `window.dispatchEvent(new CustomEvent('error', { cancelable: true }))`
 * whose result the dispatcher is about to branch on.
 *
 * {@link describeResourceTarget} already refuses one, but only on the element path, so a
 * `CustomEvent` aimed at `window` or `document` fell through to being logged as "Unknown
 * error reported by an error event" *and* canceled, flipping the `dispatchEvent()` answer
 * its dispatcher reads.
 */
function isForeignCustomEvent(event: Event): boolean {
  try {
    return typeof CustomEvent === 'function' && event instanceof CustomEvent;
  } catch {
    // A hostile or exotic global: not classifiable, and guessing wrong here only ever
    // suppresses a genuine report, so this answers no and lets the checks below decide.
    return false;
  }
}

/**
 * Describe an `'error'` event target when it is a failed page resource.
 *
 * A resource failure (a broken `<img>`, `<script>`, `<link>`, media element) fires an
 * `'error'` event *on the element*, which does not bubble — only a listener registered
 * with `capture: true` sees it. It is a plain `Event`: no `error`, and usually no
 * `message`, so the target is the only place a useful description can come from.
 *
 * Classification is deliberately narrow, because a capturing listener on the global
 * object sees *every* `'error'` event dispatched anywhere in the document, not just
 * resource failures. Three things are required beyond an element target:
 *
 * - The event must be trusted. Only the user agent dispatches a genuine load failure;
 *   anything an application sends through `dispatchEvent()` is untrusted without
 *   exception, and is that application's own signal.
 * - The event must be a plain `Event`. An `ErrorEvent` carries its own error, and a
 *   `CustomEvent` is an application's own signal — a component that dispatches
 *   `new CustomEvent('error', { cancelable: true })` on itself and branches on the
 *   return value must not have that answer changed by a logger.
 * - The element must actually name a resource (`src`, `href`, `currentSrc`, or `data` -
 *   the last for `<object>`, which names its resource nowhere else). An arbitrary element
 *   that happens to be an event target is not a failed load.
 *
 * Every read of the target is guarded, and so is the `instanceof` pair: the target is a
 * DOM object belonging to the page, so an accessor on it may throw, and a prototype
 * chain can be one a revoked `Proxy` refuses to walk. This runs on an error path that
 * must not raise one of its own.
 *
 * @returns A description such as `Failed to load IMG: /logo.png`, or `undefined` when
 *          the event is not a resource failure this can describe.
 */
function describeResourceTarget(event: Event): string | undefined {
  const target: unknown = readMember(event, 'target');

  if (
    target === null ||
    target === undefined ||
    (target as unknown) === globalThis ||
    typeof target !== 'object'
  ) {
    return undefined;
  }

  // A real resource failure comes from the user agent, which is the only dispatcher that
  // can produce a trusted event: `dispatchEvent()` leaves `isTrusted` `false` always. A
  // wrapper component re-announcing a failure — `<my-video src="...">` doing
  // `this.dispatchEvent(new Event('error'))` — is an element target, a bare `Event`, and
  // names a resource, so it satisfies every other test here while never having failed a
  // load this listener saw. Describing it would log a load failure that did not happen,
  // and canceling it would change the answer its dispatcher branches on.
  //
  // Read through the guard, and compared against `true` rather than coerced: the event is
  // whatever was dispatched, so `isTrusted` may be an accessor that throws or a plain
  // property set to anything at all.
  if (readMember(event, 'isTrusted') !== true) {
    return undefined;
  }

  // A real resource failure is a bare `Event`. Anything richer belongs to whoever
  // dispatched it; claiming and canceling it would change their semantics. Kept
  // alongside the trust check rather than replaced by it: the trust check rules out
  // everything the *page* dispatched, and this rules out a trusted event that carries its
  // own payload — an `ErrorEvent` the user agent aimed at an element describes itself
  // better than this function could.
  try {
    if (
      (typeof ErrorEvent === 'function' && event instanceof ErrorEvent) ||
      (typeof CustomEvent === 'function' && event instanceof CustomEvent)
    ) {
      return undefined;
    }
  } catch {
    // A hostile or exotic global: treat the event as not classifiable rather than
    // guessing, since guessing wrong means canceling somebody else's event.
    return undefined;
  }

  const read = (key: string): unknown => {
    try {
      return (target as Record<string, unknown>)[key];
    } catch {
      return undefined;
    }
  };

  const tagName = read('tagName');

  if (typeof tagName !== 'string') {
    // Not an element, so not a resource failure this can describe.
    return undefined;
  }

  // `data` alongside the three obvious ones: `<object data="...">` names its resource
  // there and nowhere else, so a broken `<object>` failed to classify and its load
  // failure was neither logged nor canceled, unlike an equivalent `<img>` or `<script>`.
  for (const key of ['src', 'href', 'currentSrc', 'data']) {
    const url = read(key);

    if (typeof url === 'string' && url.length > 0) {
      return `Failed to load ${tagName}: ${url}`;
    }
  }

  // An element that names no resource did not fail to load one.
  return undefined;
}

/**
 * A service or entity name as the sinks may frame it.
 *
 * Each run of control characters - C0, DEL, C1, and the Unicode line and paragraph
 * separators - becomes one space and the result is trimmed, so a name cannot break a text sink's line or
 * hide inside its `[service] [entity]` prefix. Empty after that means no name.
 */
function sanitizeScopeName(name: unknown): string | undefined {
  if (typeof name !== 'string') {
    return undefined;
  }

  const cleaned = name
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ')
    .trim();

  return cleaned || undefined;
}

/**
 * Main Logger class with sink-based architecture and EventEmitter support
 */
export class Logger extends EventEmitter {
  public readonly isLoggerClass = true;

  private sinks: LogSink[];
  private diagnosticSinks: DiagnosticSink[];
  private readonly sinkFailureSubscriptions = new Map<
    DiagnosticSink,
    () => void
  >();
  private redactFunction?: RedactFunction;
  private callProcessExit: boolean;
  private closeTimeoutMS: number;
  private beforeExitCallback?: (
    request: LoggerExitRequest,
  ) => BeforeExitResult | Promise<BeforeExitResult>;
  private _didExit = false;
  private _exitCode: number = 0;
  private _exitRequested = false;
  private readonly _invalidExitCodeReport = new ConsoleReportOnce();
  private readonly _ignoredFailureExitReport = new ConsoleReportOnce();
  // The exit in hand until one of its requests proceeds and `processExit` commits its
  // code. Its first request creates it, and every request made before the commit
  // settles `code` (see `recordExitRequest`). Undefined while no exit is pending. A
  // request keeps a reference to the exit it joined, so one that proceeds after that
  // exit committed can tell it has nothing left to publish. Also the source of
  // `isPendingExit`, so that answer holds for every exit - a simulated exit after the
  // first included - rather than only until the first one commits.
  private _pendingExit: PendingExit | undefined;
  // Whether a request is writing its console reports or running its `exit-called`
  // listeners: an `exit()` made then is absorbed into it (see `exit`).
  private _isAbsorbingExitRequests = false;
  // Held while `endsProcessOnExit` is read (`readEndsProcessOnExit`). A request that
  // getter makes, directly or through a log entry's exit code, is queued in
  // `_modeReadRequests` rather than read the mode again, which would call the getter
  // again without bound, and joins the exit once the read that made it is done.
  private _isReadingExitMode = false;
  private readonly _modeReadRequests: number[] = [];
  // The last failure code a request absorbed during that emit stood for, so the
  // `beforeExit` that follows is told it (see `exit`). Undefined otherwise.
  private _absorbedExitCode: number | undefined;
  // Set by the log path around the `exit()` its entry requests when the entry's request
  // was already recorded as its options were read (see `reserveEntryExit`): that
  // `exit()` announces it without recording it again. Taken and cleared as it starts.
  private _isEntryExitReserved = false;
  private _hasScheduledProcessExit = false;
  // Whether a committed exit is still closing the sinks: from `processExit` committing its
  // code until the close it joined settles, real or simulated. A request made then belongs
  // to that exit and is ignored rather than starting the next one (see
  // `ignoreAfterCommit`), so a simulated exit settles on the code a real one exits with.
  private _isFinishingExit = false;
  private _closed = false;

  private _closePromise: Promise<void> | undefined;
  private _activeSinkClose: DiagnosticSink | undefined;
  private _reportedCloseReentryErrors = new WeakSet<object>();

  private _reportErrorListenerRegistered = false;
  private _isHandlingReportedError = false;
  private _reportErrorListener: ((event: Event) => void) | null = null;
  private _reportErrorListenerCapture = false;

  constructor(options: LoggerOptions = {}) {
    super();

    this.closeTimeoutMS = resolveTimeoutMS(
      options.closeTimeoutMS,
      DEFAULT_LOGGER_CLOSE_TIMEOUT_MS,
      'Logger closeTimeoutMS',
    );

    this.sinks = copySinkList(options.sinks, 'Logger sinks');
    this.diagnosticSinks = copySinkList(
      options.diagnosticSinks,
      'Logger diagnosticSinks',
      true,
    );
    this.redactFunction = options.redactFunction;
    this.callProcessExit = options.callProcessExit ?? true;
    this.beforeExitCallback = options.beforeExitCallback;
    for (let index = 0; index < this.sinks.length; index++) {
      this.ownSinkFailures(this.sinks[index]);
    }
    for (let index = 0; index < this.diagnosticSinks.length; index++) {
      this.ownSinkFailures(this.diagnosticSinks[index]);
    }
  }

  public get didExit(): boolean {
    return this._didExit;
  }

  /**
   * The code of the last exit to commit (0 before any has). It changes when an exit
   * commits, not while one is pending: during a later simulated exit it still reads the
   * previous exit's code until that exit commits, just before it publishes `exit-process`.
   */
  public get exitCode(): number {
    return this._exitCode;
  }

  /**
   * Whether an exit has been requested and has not yet committed its code - true from its
   * first `exit()` until that commit, just before `exit-process`, for every exit,
   * including a simulated exit made after an earlier one completed. A request ignored
   * because an exit has already committed - real, or simulated and still closing its
   * sinks - starts nothing, so it
   * leaves this false.
   */
  public get isPendingExit(): boolean {
    return this._pendingExit !== undefined;
  }

  /**
   * Whether a committed exit is still closing the sinks - true from `exit-process` until
   * `exit-completed`, real or simulated. A request made then belongs to that exit and is
   * ignored. Once a simulated exit's `exit-completed` fires, the next request starts the
   * next exit.
   */
  public get isFinishingExit(): boolean {
    return this._isFinishingExit;
  }

  /**
   * The code the pending exit will commit, while {@link isPendingExit} is true; otherwise
   * `undefined`. Every request made for that exit settles it - the last non-zero code
   * wins - so it can differ from the code of the request that started the exit, and from
   * the `requestedCode` a `beforeExitCallback` request carries. Normalized as `exit()`
   * normalizes it (an invalid code reads `1` for a real exit).
   */
  public get pendingExitCode(): number | undefined {
    return this._pendingExit?.code;
  }

  /**
   * Whether a proceeding `exit()` ends the process: `callProcessExit` is on and the
   * runtime has a `process.exit()` to call. False for a simulated exit, which closes the
   * logger and leaves the process running.
   */
  public get endsProcessOnExit(): boolean {
    return (
      this.callProcessExit && typeof globalThis.process?.exit === 'function'
    );
  }

  public get hasExitedOrPending(): boolean {
    return this._didExit || this.isPendingExit;
  }

  public get closed(): boolean {
    return this._closed;
  }

  /**
   * Exit the process with the specified code, or 0 when none is given. Unlike
   * `process.exit()`, an omitted code does not read `process.exitCode`. An `exit()` with
   * no code overlapping a pending failure never downgrades it.
   */
  public exit(code: number = 0): void {
    // Keep real exits in the portable 0–255 range; larger codes can wrap to
    // success at the OS boundary. Decide before closing sinks so a bad caller
    // value cannot strand a live process with a closed logger. Simulated exits
    // keep the requested code for inspection.
    //
    // Only a request that runs is normalized and reported: one ignored behind an exit
    // that has already committed its code leaves the invalid-code report for a request
    // that would use it. Normalized before every other early return, so those paths - an
    // absorbed request included - judge the code the request stands for. A request queued
    // during a mode read is the exception: it is normalized when it is folded in, in the
    // mode that read answers.
    const requestedCode = code;
    // A log entry's request, recorded - or queued - as its options were read, so before
    // anything its getters, its sinks or the mode getter request while it is written.
    // This call announces it, and records nothing again.
    const isReserved = this._isEntryExitReserved;
    this._isEntryExitReserved = false;
    if (this.ignoreAfterCommit(requestedCode)) {
      return;
    }
    // Made by an `endsProcessOnExit` getter while the mode is read - an override that
    // calls back into the logger. Queued, and folded into the exit once the read that
    // made it is done (`recordModeReadRequests`): after the request whose read it was,
    // when `exit()` read the mode, and before the sinks run, when a log entry's exit code
    // was being normalized. It counts under the last-non-zero rule, with no notification
    // or callback of its own.
    if (this._isReadingExitMode) {
      if (!isReserved) {
        this._modeReadRequests.push(requestedCode);
      }
      return;
    }
    // Console reports wait until this request's state is recorded: a console shim may
    // call `exit()` from one, and must find this request already counted rather than
    // half-made. They are written where `exit-called` listeners run, so such a request is
    // absorbed as a listener's is. See `flushReports`.
    const reports: string[] = [];
    const doesEndProcess = this.readEndsProcessOnExit();
    if (this.isInvalidExitCode(code, doesEndProcess)) {
      if (!isReserved && this._invalidExitCodeReport.claim()) {
        reports.push(
          `Logger exit code ${describeNumberOrType(code)} is invalid; treating it as code 1`,
        );
      }
      code = 1;
    }
    // An `exit-called` listener that exits again is absorbed too: its nested emit
    // reaches the same listener, so an unconditional one recursed until the stack
    // overflowed. So is an `exit()` a console shim makes from this request's own reports,
    // which would otherwise announce itself ahead of the request that made it. The outer
    // exit is already in flight and carries this request: its code still counts toward
    // the pending one, but it runs no listeners or `beforeExit` of its own.
    if (this._isAbsorbingExitRequests) {
      // A reserved entry's code was noted as absorbed when it was recorded, so a failure
      // requested while the entry was written stays the later one.
      if (!isReserved) {
        this.recordExitRequest(requestedCode, code, reports);
        if (code !== 0) {
          this._absorbedExitCode = code;
        }
      }
      this.recordModeReadRequests(doesEndProcess, reports);
      flushReports(reports);
      return;
    }
    // Recorded before `exit-called` and `beforeExit` run, so a request either of them
    // makes - and one `beforeExit` answers 'wait' for - is judged against this one.
    const pendingExit =
      isReserved && this._pendingExit !== undefined
        ? this._pendingExit
        : this.recordExitRequest(requestedCode, code, reports);
    this.recordModeReadRequests(doesEndProcess, reports);
    const isFirstExit = !this._exitRequested;

    this._exitRequested = true;

    // Neither these listeners nor `beforeExit` is the sink close hook that may have
    // called this; see `withoutActiveSinkClose`.
    const beforeExit = this.withoutActiveSinkClose(() => {
      // Only the emit is guarded, not `beforeExit`: its request carries `isFirstExit`,
      // and the callback decides repeats itself (`LifecycleManager` relies on seeing them).
      //
      // The event names this request's code: it fires before its listeners run, so it
      // cannot describe what they go on to request. `beforeExit` runs after them and is
      // the only callback an absorbed request reaches, so it is told the code this
      // request and those absorbed into it settle on - by the pending-code rule, the
      // last absorbed failure, else this request's own code. So an `exit(0)` whose
      // listener calls `exit(1)` tells `beforeExit` 1, the code it exits with.
      this._isAbsorbingExitRequests = true;
      this._absorbedExitCode = undefined;
      try {
        flushReports(reports);
        this.emit('logger', { eventType: 'exit-called', code, isFirstExit });
      } finally {
        this._isAbsorbingExitRequests = false;
      }
      const beforeExitCode = this._absorbedExitCode ?? code;
      this._absorbedExitCode = undefined;

      return this.beforeExitCallback
        ? safeHandleCallbackAndWait<BeforeExitResult>(
            'beforeExit',
            this.beforeExitCallback,
            Object.freeze({
              requestedCode: beforeExitCode,
              isFirstExit,
              exitState: pendingExit.state,
            }) satisfies LoggerExitRequest,
          )
        : undefined;
    });

    if (beforeExit) {
      let hasStartedProcessExit = false;
      const continuation = beforeExit.then((result) => {
        // Check if callback returned a result indicating we should wait
        if (result.success && result.value?.action === 'wait') {
          // Shutdown is already in progress, don't proceed with exit
          // The ongoing shutdown will handle the exit when it completes
          //
          // Its code needs nothing more: it was recorded when this request was made, so
          // a failure arriving while that shutdown runs (SIGTERM's `exit(0)` stopping
          // components when one fails and logs `exitCode: 1`) is the code it exits with.
          return;
        }

        // Proceed with exit (either callback returned 'proceed' or failed)
        hasStartedProcessExit = true;
        this.processExit(pendingExit);
      });
      observeRejection(continuation, (error: unknown) => {
        // A malformed callback result may throw while reading action; still proceed.
        // Once processExit has claimed the attempt, however, retrying would publish
        // the exit event twice. Report a failed attempt instead of invoking it again.
        if (hasStartedProcessExit) {
          reportToConsole(
            `Logger process exit failed: ${describeError(error)}`,
          );
          return;
        }
        // The failure that got us here is reported either way. `safeHandleCallbackAndWait`
        // already reports a callback that threw or rejected, so the only value reaching
        // here is a throw from reading `action` off the result it returned - a
        // `beforeExit` contract violation that exited silently, leaving an operator
        // nothing to read. Reported on the standard host path, as the documented
        // `beforeExit` error contract says: global `'error'` first, console only as the
        // fall-through rung.
        reportCallbackError('beforeExit result', error);
        try {
          this.processExit(pendingExit);
        } catch (exitError) {
          reportToConsole(
            `Logger process exit failed: ${describeError(exitError)}`,
          );
        }
      });
    } else {
      this.processExit(pendingExit);
    }
  }

  /**
   * Set or update the beforeExit callback
   *
   * This allows setting the callback after Logger construction, which is useful
   * when the callback needs to reference objects that depend on the Logger instance.
   *
   * **Note:** This method overwrites any existing beforeExit callback (including
   * one set in the Logger constructor). Pass `undefined` to remove the callback.
   *
   * **Error Handling:** If the callback throws an error or rejects, the logger will
   * proceed with exit anyway to prevent the process from hanging. The error will be
   * reported on the standard global `'error'` channel.
   *
   * @param callback - Function to call before process exit. It receives one
   *                   `LoggerExitRequest`: `requestedCode`, `isFirstExit`, and the
   *                   `exitState` of the exit the request belongs to.
   *                   `requestedCode` is this request's code (normalized as `exit()`
   *                   normalizes it), or the last failure code an `exit-called` listener
   *                   requested during it, since those requests run no callback of their
   *                   own. It is not the code the exit will settle on: overlapping
   *                   requests settle on the last non-zero one, which `exitState.code`
   *                   reports.
   *                   Must return BeforeExitResult indicating whether to proceed with exit or wait.
   *                   Return `{ action: 'proceed' }` to continue with exit.
   *                   Return `{ action: 'wait' }` to prevent exit (e.g., shutdown already in progress).
   *                   If the callback throws, exit proceeds automatically.
   *
   *                   Pass undefined to remove the callback.
   *
   * @example
   * ```typescript
   * const logger = new Logger();
   * const lifecycle = new LifecycleManager({ logger });
   *
   * // Set callback after both are constructed
   * let handledExit: LoggerExitState | undefined;
   * logger.setBeforeExitCallback(async ({ exitState }) => {
   *   // A repeat of the exit being handled - a component that fails while stopping and
   *   // logs `exitCode: 1` - shares its `exitState` and must wait until the logger
   *   // commits it: 'proceed' would commit the exit there, closing the sinks and calling
   *   // process.exit() mid-shutdown. Its code still counts toward that exit.
   *   if (exitState === handledExit) {
   *     return { action: 'wait' };
   *   }
   *   handledExit = exitState;
   *   await lifecycle.stopAllComponents();
   *   return { action: 'proceed' };
   * });
   *
   * // Later, remove the callback
   * logger.setBeforeExitCallback(undefined);
   * ```
   */
  public setBeforeExitCallback(
    callback:
      | ((
          request: LoggerExitRequest,
        ) => BeforeExitResult | Promise<BeforeExitResult>)
      | undefined,
  ): void {
    this.beforeExitCallback = callback;
  }

  /**
   * Log an error message
   */
  public error(message: string, options?: LogOptions): void {
    this.handleLog('error', message, options);
  }

  /**
   * Log an error object with optional prefix
   */
  public errorObject(
    prefix: string,
    error: unknown,
    options?: LogOptions,
  ): void {
    this.handleLog('error', prefix, {
      ...snapshotLogOptions(options),
      error,
      [ERROR_OBJECT_ENTRY]: ERROR_OBJECT_TOKEN,
    });
  }

  /**
   * Log an informational message
   */
  public info(message: string, options?: LogOptions): void {
    this.handleLog('info', message, options);
  }

  /**
   * Log a warning message
   */
  public warn(message: string, options?: LogOptions): void {
    this.handleLog('warn', message, options);
  }

  /**
   * Log a success message
   */
  public success(message: string, options?: LogOptions): void {
    this.handleLog('success', message, options);
  }

  /**
   * Log a notice message
   */
  public notice(message: string, options?: LogOptions): void {
    this.handleLog('notice', message, options);
  }

  /**
   * Log a debug message
   */
  public debug(message: string, options?: LogOptions): void {
    this.handleLog('debug', message, options);
  }

  /**
   * Log a raw message without any formatting
   */
  public raw(message: string, options?: LogOptions): void {
    this.handleLog('raw', message, options);
  }

  /**
   * Create a scoped logger with a service name
   */
  public service(serviceName: string): LoggerService {
    return new LoggerService(this.handleLog.bind(this), serviceName);
  }

  /**
   * Registers a listener for the standard global `'error'` event, so errors reported by
   * Lifecycleion's callback safety net (`safe-handle-callback`) are logged to this
   * logger's sinks instead of being lost.
   *
   * The listener observes the platform channel, so in browsers it also sees genuine
   * uncaught script errors. Those can arrive without an `error` property; the event's
   * `message` is used instead. Resource-load failures are not included by default: those
   * `error` events fire on the element and do not bubble, so a non-capturing global
   * listener never sees them. Set `captureResourceErrors` to register with capture and
   * take them too.
   *
   * By default the listener calls `preventDefault()` on every event it handles, which
   * claims the report: `safe-handle-callback` skips its `console.error` fall-through, and
   * the browser suppresses its own console line. Pass `preventDefault: false` to log to
   * the sinks *and* let the error reach the console as well.
   *
   * If the listener is already registered, it returns 'already_registered'.
   * If the logger has been closed, it returns 'closed' and registers nothing: `close()`
   * unregisters the listener and `_closed` is never cleared, so a listener attached after
   * that point could never log or claim anything and would simply stay on `globalThis`.
   * If the required global event primitives are unavailable, it returns 'not_available'.
   * Otherwise, it registers the listener and returns 'success'.
   *
   * @param prefix - The prefix to use when logging the error object. Default is 'Uncaught exception'.
   * @param options - `preventDefault` (default `true`): whether to cancel the event so the
   *                  error is not also written to the console. `captureResourceErrors`
   *                  (default `false`): register with capture so browser resource-load
   *                  failures are logged too, described from the failing element and
   *                  tagged `'resource'` so a sink can route or drop them.
   * @returns 'success' if the listener is registered successfully,
   *          'already_registered' if the listener is already registered,
   *          'closed' if the logger has been closed,
   *          'not_available' if the required global event primitives are not available.
   */

  public registerReportErrorListener(
    prefix: string = 'Uncaught exception',
    options: {
      preventDefault?: boolean;
      captureResourceErrors?: boolean;
    } = {},
  ): 'success' | 'already_registered' | 'closed' | 'not_available' {
    if (this._reportErrorListenerRegistered) {
      return 'already_registered';
    }

    // A closed logger can never log again — `_closed` is never cleared — so a listener
    // registered now would sit on `globalThis` forever doing nothing, keeping this logger
    // and its sinks alive and telling the caller 'success' while capturing nothing.
    if (this._closed) {
      return 'closed';
    }

    // Node.js needs the global event methods supplied before listeners can be
    // registered; idempotent and a no-op where they already exist.
    installGlobalEventTarget();

    if (!this.isReportErrorAvailable()) {
      return 'not_available';
    }

    const shouldPreventDefault = options.preventDefault !== false;
    const useCapture = options.captureResourceErrors === true;

    this._reportErrorListener = (event: Event): void => {
      // Re-entrancy guard, for reports raised *by this listener's own logging*.
      // `handleLog` writes to every sink, and a sink is user code: one that itself drives
      // `safeHandleCallback` (or any non-`Logger` Lifecycleion emitter) with a failing
      // callback reports on this very channel, synchronously, while this listener is
      // still on the stack. Without the flag a sink that fails on every write loops.
      //
      // Failures of this logger's own `'logger'` handlers are *not* what this guards:
      // `handleEventHandlerFailure` is overridden below to keep those off the global
      // channel entirely, so they never re-enter here.
      //
      // The cost is that such a nested report is neither logged nor canceled, so
      // `safe-handle-callback`'s console fall-through reports it once, without this
      // logger's formatting, instead of feeding it back through the failing sink.
      if (this._isHandlingReportedError) {
        return;
      }

      // A closed logger cannot record anything: `handleLog` returns early, so logging
      // here writes nothing. Canceling the event as well would leave the error with
      // nowhere to go at all, since the cancel is what suppresses the console fall-through.
      // `close()` unregisters this listener, so reaching here means a close raced with a
      // report already in flight.
      if (this._closed) {
        return;
      }

      const resource = describeResourceTarget(event);

      // Registered with capture, this listener is in the event path of *every* `'error'`
      // event dispatched anywhere in the document, not just the ones meant for it. An
      // event targeting an element that did not classify as a resource failure above
      // belongs to whoever dispatched it — a component's own
      // `new CustomEvent('error', { cancelable: true })`, say, whose result that
      // component is about to branch on. Leave it entirely alone: not logged, and above
      // all not canceled.
      //
      // Keyed on the target being an element rather than on it not being `globalThis`,
      // because on Node the reports meant for this listener arrive through the polyfill's
      // backing `EventTarget` and so do not target the global object either.
      //
      // Deliberately *not* excluded: a bare, untrusted `new Event('error')` dispatched on
      // the global object with no payload. It is logged as an unknown error and, by
      // default, canceled. The channel is open to anything that wants to report rather
      // than swallow a failure - that is the library's reporting pattern - and the global
      // object is where reports go. A page that wants a global `'error'` event of its own
      // to stay uncanceled dispatches a `CustomEvent`, which is left alone above. See
      // the "Scope" note in the logger docs.
      if (
        resource === undefined &&
        (isElementTarget(event) || isForeignCustomEvent(event))
      ) {
        return;
      }

      // Uncaught errors can carry a message but no `error` object, and a resource
      // failure is a plain `Event` with neither, so a value is always synthesized
      // rather than logging `undefined`. Read through the guard for the same reason the
      // target is: the event is whatever was dispatched, accessors included.
      const reported: unknown = readMember(event, 'error');

      const reportedMessage: unknown = readMember(event, 'message');

      // Emptiness is checked, not just `undefined`: `ErrorEvent`'s `message` defaults to
      // `''`, so a plain `new ErrorEvent('error')` would satisfy `??` and produce an
      // `Error` with no message at all instead of reaching the description below.
      const message: string | undefined =
        typeof reportedMessage === 'string' && reportedMessage.length > 0
          ? reportedMessage
          : undefined;

      // The shared brand check, not a bare `instanceof`, and for two reasons.
      //
      // It crosses realms. An error thrown out of an iframe, a `vm` context, or a jsdom
      // window has a different `Error` constructor and fails this realm's `instanceof`
      // while being an error in every way a consumer cares about. Wrapping it discarded
      // its identity, `stack` and `cause` and handed the wrapper to both the sink entry
      // and the `'logger'` event — the exact case `toError` documents itself as handling,
      // which this listener had quietly opted out of.
      //
      // And it is guarded, which is what the local `try` was for: the payload comes from
      // whoever dispatched the event, and `instanceof` walks a prototype chain, which a
      // revoked `Proxy` makes throw. A throw here would escape the listener, skipping the
      // `preventDefault()` below and — on Bun and Node — killing the process from inside
      // the error-reporting path.
      let error: Error;

      if (isErrorValue(reported)) {
        error = reported;
      } else {
        // The reported value is kept reachable as the cause: a browser
        // `throw { code: 'E42' }` puts that object here, and the synthesized message
        // ('Uncaught [object Object]') carries none of it.
        //
        // Passed to the constructor rather than assigned afterwards: the constructor
        // form defines `cause` non-enumerable, matching `toError` and the rest of the
        // library, so `JSON.stringify` of the logged error does not suddenly carry an
        // arbitrary — possibly large or cyclic — payload. The options object is omitted
        // entirely when there was nothing to keep, so an event that genuinely carried no
        // error does not gain a `cause: undefined`.
        //
        // `null` counts as nothing here as well as `undefined`, and that is not an
        // oversight about `throw null`. `ErrorEventInit.error` is declared `any error =
        // null` by WHATWG, so `null` is the value the platform supplies when *no* error
        // was given: `new ErrorEvent('error', { message: 'x' }).error` is `null` on Bun
        // and in browsers (Node answers `undefined`). A genuine `throw null` therefore
        // arrives indistinguishable from an event that carried no payload at all, so
        // there is no information to preserve by keeping it - only a `cause: null` on
        // every payload-less report, which is the noise the omission exists to avoid.
        // `readMember` also answers `undefined` for a read that threw, which has
        // nothing to keep either.
        error = new Error(
          resource ?? message ?? 'Unknown error reported by an error event',
          isNullish(reported) ? undefined : { cause: reported },
        );
      }

      this._isHandlingReportedError = true;

      try {
        // Tagged so a custom sink can route or drop resource noise; see the logger docs.
        this.errorObject(
          prefix,
          error,
          resource === undefined ? undefined : { tags: ['resource'] },
        );
        this.emit('logger', {
          eventType: 'uncaughtException',
          error,
        });
      } catch (error_) {
        // Logging is user code all the way down: a sink, a redaction rule, or rendering
        // an error whose `stack` accessor throws can all fail here. Letting that escape
        // would leave the event uncanceled and, on Bun and Node, terminate the process
        // from a listener whose whole job is reporting a failure. The console is the only
        // rung left, as it is for a failing sink.
        //
        // Through `reportToConsole`, because `console.error` is itself a call that can
        // throw - a replaced or missing console, or one that throws on write - and a throw here defeats
        // this very guard: it escapes the listener *and* skips the `preventDefault()`
        // below, so the report is neither logged nor claimed.
        reportToConsole(describeError(error_));
      } finally {
        // Cleared in `finally` so a sink or handler that throws its way out cannot leave
        // the listener permanently deaf.
        //
        // Cleared *here*, synchronously, and not in a microtask. Deferring it bounds one
        // more case - `runCallbackSafely` reports a rejected async handler through
        // `result.catch(...)`, which lands after this body and so escapes the guard - but
        // it also holds the guard for the remainder of the current task, and every
        // *unrelated* report raised in that same task is then neither logged nor
        // canceled. `for (const failure of failures) reportError(failure)` loses all but
        // the first, which is a far more ordinary shape than the loop it would close.
        //
        // So the bound this gives is synchronous re-entry only: a sink that reports on
        // this channel from inside its own `write()`. A reporter that answers in a later
        // microtask or turn is outside it.
        this._isHandlingReportedError = false;
      }

      if (shouldPreventDefault) {
        try {
          // Only meaningful because the event is dispatched with `cancelable: true`;
          // `preventDefault()` on an uncancelable event is a silent no-op.
          event.preventDefault();
        } catch {
          // The last statement in the listener, and the error is already logged by this
          // point, so a `preventDefault` that throws costs only the cancellation. It
          // must not cost the process, which is what an escaping throw would do here.
        }
      }
    };

    // Guarded, exactly as the matching `removeEventListener` in
    // `unregisterReportErrorListener` is. `isReportErrorAvailable()` only probes that the
    // members *read* as functions; it cannot know whether calling one throws, so a global
    // that passes the probe and refuses the call would otherwise throw out of a method
    // whose whole contract is a return code.
    //
    // The listener is dropped on failure rather than left assigned: keeping it with
    // `_reportErrorListenerRegistered` still `false` is worse than not having it, since
    // `unregisterReportErrorListener` answers `'not_registered'` on that flag, so neither
    // it nor `close()` could ever take back a listener the add may have partially
    // installed.
    try {
      globalThis.addEventListener(
        'error',
        this._reportErrorListener,
        useCapture,
      );
    } catch {
      this._reportErrorListener = null;

      return 'not_available';
    }

    this._reportErrorListenerCapture = useCapture;
    this._reportErrorListenerRegistered = true;

    return 'success';
  }

  /**
   * Unregister the global `'error'` event listener.
   *
   * If the listener is not registered, it returns 'not_registered'. If the global refused
   * the removal on a live logger, the listener is still attached and it returns
   * 'not_available', matching what `registerReportErrorListener` answers when the global
   * refuses the add.
   *
   * @returns 'success' if the listener is unregistered successfully,
   *          'not_registered' if the listener is not registered,
   *          'not_available' if the global refused to remove it.
   */

  public unregisterReportErrorListener():
    'success' | 'not_registered' | 'not_available' {
    if (!this._reportErrorListenerRegistered || !this._reportErrorListener) {
      return 'not_registered';
    }

    // The capture flag has to match the one used to register, or the listener is not
    // the one being removed and stays attached.
    try {
      globalThis.removeEventListener(
        'error',
        this._reportErrorListener,
        this._reportErrorListenerCapture,
      );
    } catch {
      // The global was usable when the listener went on and is not now. Rethrowing buys
      // nothing and costs a great deal: this runs from `close()` *before* the sinks are
      // closed, so a throw here left every file and pipe sink holding its handle for the
      // life of the process. Guarded here rather than at `close()` so all of the other
      // callers are covered by the same fix.
      //
      // The state is kept rather than cleared, and only on a *live* logger. A listener
      // that could not be taken off is still attached: after `close()` that is harmless,
      // since `_closed` is set first and the listener returns early on it, so the state is
      // cleared below exactly as before - but a direct `unregisterReportErrorListener()`
      // on a live logger left the closure attached and still logging and canceling
      // events while `isReportErrorListenerRegistered()` answered `false`, so the next
      // `register...()` attached a *second* one and every reported error was logged twice.
      // Keeping the registration is the honest answer to a removal that did not happen,
      // and it is what stops the duplicate. So is the return code: `'success'` here said
      // the listener was off while the closure went on receiving every global `'error'`
      // and, by default, canceling it - and it contradicted
      // `isReportErrorListenerRegistered()`, which still answered `true`, so a caller had
      // no way to tell the two apart. `'not_available'` is what the matching `add` answers
      // for the same refusal.
      if (!this._closed) {
        return 'not_available';
      }
    }

    this._reportErrorListener = null;
    this._reportErrorListenerRegistered = false;
    this._reportErrorListenerCapture = false;

    return 'success';
  }

  /**
   * Check if the global `'error'` event listener is registered
   *
   * @returns 'true' if the listener is registered, 'false' otherwise.
   */
  public isReportErrorListenerRegistered(): boolean {
    return this._reportErrorListenerRegistered;
  }

  /**
   * Check if the global event primitives used for error reporting are available:
   * the `EventTarget` methods on `globalThis` plus the `ErrorEvent` constructor.
   *
   * On Node.js the event methods are supplied by Lifecycleion's `global-event-target`
   * polyfill, which is installed when this module is imported.
   *
   * @returns 'true' if the required global event primitives are available, 'false' otherwise.
   */
  public isReportErrorAvailable(): boolean {
    return isGlobalEventTargetAvailable();
  }

  /**
   * Add a sink to the logger. Throws once closing begins; a refused sink remains
   * the caller's responsibility to close.
   */
  public addSink(sink: LogSink): void {
    this.assertCanAddSink();
    assertLogSink(sink, 'Logger.addSink() sink');
    // Reading the sink's members can close the logger; refuse it then too, so the caller
    // knows it still owns it.
    this.assertCanAddSink();
    this.sinks = [...this.sinks, sink];
    this.ownSinkFailures(sink);
  }

  /**
   * Remove a sink from the logger
   * Returns true if the sink was found and removed, false otherwise
   */
  public removeSink(sink: LogSink): boolean {
    const index = this.sinks.indexOf(sink);
    if (index !== -1) {
      this.sinks = this.sinks.filter((_, sinkIndex) => sinkIndex !== index);
      this.releaseSinkFailuresIfUnused(sink);
      return true;
    }
    return false;
  }

  /**
   * Get a readonly copy of the current sinks
   */
  public getSinks(): readonly LogSink[] {
    return [...this.sinks];
  }

  /**
   * Add a sink used only for failures raised by the logging system itself.
   * Throws once closing begins; refused sinks remain caller-owned.
   */
  public addDiagnosticSink(sink: DiagnosticSink): void {
    this.assertCanAddSink();
    assertLogSink(sink, 'Logger.addDiagnosticSink() sink', true);
    // Reading the sink's members can close the logger; refuse it then too, so the caller
    // knows it still owns it.
    this.assertCanAddSink();
    this.diagnosticSinks = [...this.diagnosticSinks, sink];
    this.ownSinkFailures(sink);
  }

  /** Remove a diagnostic sink. */
  public removeDiagnosticSink(sink: DiagnosticSink): boolean {
    const index = this.diagnosticSinks.indexOf(sink);

    if (index === -1) {
      return false;
    }

    this.diagnosticSinks = this.diagnosticSinks.filter(
      (_, sinkIndex) => sinkIndex !== index,
    );
    this.releaseSinkFailuresIfUnused(sink);
    return true;
  }

  /** Get a readonly copy of the explicitly configured diagnostic sinks. */
  public getDiagnosticSinks(): readonly DiagnosticSink[] {
    return [...this.diagnosticSinks];
  }

  /**
   * Close all sinks and cleanup resources
   * After closing, the logger is marked as closed and all sinks are removed
   *
   * Callers outside the synchronous sink-close invocation stack share one completion,
   * published before sink hooks run. Re-entry during a sink close getter/call rejects
   * and reports immediately; returning or awaiting it does not duplicate the report
   * or wait on its own completion. Only synchronous return inspection is guarded.
   * A thenable's deferred then invocation, like a hook that yields, runs after that
   * boundary. Shared JavaScript has no caller provenance there; if one joins this
   * logger's close, the finite close deadline eventually reports unconfirmed cleanup.
   *
   * The logger is marked closed *before* the sinks are, and stays so: from the first line
   * of this method `handleLog` writes nothing. The one thing it still does with an entry
   * is forward an `exitCode` to `exit()`, so `logger.error('x', { exitCode: 1 })` on a
   * closed logger with no exit pending starts a full exit - `exit-called`,
   * `beforeExitCallback`, `exit-process` and, for a real exit, `process.exit(1)` - exactly
   * as a direct `exit(1)` would. Being marked closed first is deliberate - the global
   * error listener and every other `_closed` reader rely on it - but it has a
   * consequence for sink `onError` handlers. Close is when `FileSink` and `NamedPipeSink`
   * report the entries they gave up on, as `'close'` failures carrying `'lost'` or
   * `'no_entry'`, and a handler that logs those through *this* logger logs into one that
   * is already closed: the line is dropped, with no second report and no fallback count.
   * Report close-time failures somewhere else - `console.error`, or a sink that is not
   * being closed - as the sink docs show. Dispatching to sinks that are mid-close instead
   * would hand the same handler a write that fails for the same reason, and recurse.
   */
  public close(): Promise<void> {
    if (this._activeSinkClose !== undefined) {
      const error = new Error(
        'Cannot close a logger from its own sink close hook',
      );
      // Report at detection, even if the wrapper ignores the returned promise.
      // Remember this specific error so returning/awaiting it does not report the
      // same close failure again. Ordinary failures are not deduplicated.
      this.handleSinkError(error, 'close', this._activeSinkClose);
      this._reportedCloseReentryErrors.add(error);
      const rejected = Promise.reject<void>(error);
      // Mark it handled without changing the rejection seen by awaiting callers.
      observeRejection(rejected, () => {});
      return rejected;
    }
    if (this._closePromise) {
      // Preserve the outcome of this cleanup, including an unexpected internal
      // failure. Retrying could close partially released resources twice. Ordinary
      // sink and listener failures are contained at their own boundaries below.
      return this._closePromise;
    }
    this._closed = true;

    // Publish the shared completion before any sink getter, close hook, or error
    // listener can re-enter close. Merely checking _closed would let later callers
    // return while resources are still open; assigning an async helper's result
    // after invoking it would allow synchronous hooks to start a second cleanup.
    let resolveClose!: () => void;
    let rejectClose!: (error: unknown) => void;
    this._closePromise = new Promise<void>((resolve, reject) => {
      resolveClose = resolve;
      rejectClose = reject;
    });
    // Marked handled, as the re-entry rejection above is: `void logger.close()` is an
    // ordinary call, and an unexpected internal cleanup failure must not become an
    // unhandled rejection that kills the process. Awaiting callers still see it.
    observeRejection(this._closePromise, () => {});
    void this.closeOwnedSinks().then(resolveClose, rejectClose);
    return this._closePromise;
  }

  /**
   * Create a logger optimized for testing.
   * Includes an ArraySink by default for easy log inspection.
   * Process exit is disabled to prevent tests from terminating.
   */
  public static createTestOptimizedLogger(options?: {
    sinks?: LogSink[];
    arrayLogTransformer?: (entry: LogEntry) => LogEntry | false;
    includeConsoleSink?: boolean;
    muteConsole?: boolean;
  }): { logger: Logger; arraySink: ArraySink; consoleSink?: ConsoleSink } {
    const arraySink = new ArraySink({
      transformer: options?.arrayLogTransformer,
    });

    const consoleSink = options?.includeConsoleSink
      ? new ConsoleSink({ muted: options?.muteConsole ?? true })
      : undefined;

    // The constructor validates and owns the caller list once. Prepend only our
    // factory-created sinks with replace-on-write, preserving delivery order.
    const logger = new Logger({
      sinks: options?.sinks,
      callProcessExit: false,
    });
    logger.sinks = consoleSink
      ? [arraySink, consoleSink, ...logger.sinks]
      : [arraySink, ...logger.sinks];
    logger.ownSinkFailures(arraySink);
    if (consoleSink !== undefined) {
      logger.ownSinkFailures(consoleSink);
    }
    return { logger, arraySink, consoleSink };
  }

  /**
   * Create a logger optimized for frontend/browser use.
   * Includes a ConsoleSink by default for browser devtools output.
   * Process exit is disabled since browsers don't have process.exit.
   */
  public static createFrontendOptimizedLogger(options?: {
    sinks?: LogSink[];
    muteConsole?: boolean;
  }): { logger: Logger; consoleSink: ConsoleSink } {
    const consoleSink = new ConsoleSink({
      muted: options?.muteConsole ?? false,
    });

    const logger = new Logger({
      sinks: options?.sinks,
      callProcessExit: false,
    });
    logger.sinks = [consoleSink, ...logger.sinks];
    logger.ownSinkFailures(consoleSink);
    return { logger, consoleSink };
  }

  /**
   * Internal method to handle all log operations
   */
  protected handleLog(
    type: LogType,
    template: string,
    callerOptions?: SnapshotLogOptions,
  ): void {
    const shouldSuppressFailureReport = isConsoleReportActive();
    // A closed logger writes nothing, but an exit request on the entry still counts.
    // Committing an exit closes the logger synchronously, so returning before the exit
    // dropped every `{ exitCode }` logged from then on without a trace: a failure logged
    // behind a committed exit 0 never reached the ignored-failure report, and one
    // logged after a simulated exit completed never started the next exit, though a
    // direct `exit()` did both. The same held for an exit still pending when `close()`
    // was called: a failure logged then never replaced the pending code. With no exit in
    // progress at all - a plain `close()` - the request starts a full exit, real or
    // simulated, exactly as a direct `exit()` on the closed logger does. One logged while
    // a committed exit still closes the sinks - from a sink's own `close()` - belongs to
    // that exit, so `exit()` ignores it as a direct call is ignored. Only the
    // member that matters is read, through the guard, since nothing else is used here.
    if (this._closed) {
      const closedExitCode = readUnknownMember(callerOptions, 'exitCode');
      if (isExitCodeRequest(closedExitCode)) {
        this.exitForEntry(closedExitCode);
      }
      return;
    }

    // Read once, into an object this method owns, before anything below asks the bag a
    // question. See `snapshotLogOptions`: every read below used to go straight at the
    // caller's object, above the guards, so one throwing getter threw out of
    // `logger.info()` itself - and a getter that answered twice could tell the gate one
    // thing and the walk another.
    const options = snapshotLogOptions(callerOptions);

    const timestamp = ms();

    // Extract options
    const exitCode = options?.exitCode;
    // The entry's exit request is made with the log call, so it is recorded as soon as
    // its options are read: before the entry is rendered, its exit mode is read or it
    // reaches the sinks. A request any of those make is then the later one, and a sink's
    // `exit(0)` that commits on the spot exits with the entry's failure.
    //
    // Unless `exit()` is replaced - a test's mock, or a subclass that maps or suppresses
    // codes: the request then goes through that `exit()` alone, when the entry has been
    // written, so what it does with the code is what counts.
    const entryExit = isExitCodeRequest(exitCode)
      ? this.reserveEntryExit(exitCode, this.isOriginalExit())
      : undefined;
    // Control characters are stripped as well as the ends trimmed. The text sinks frame
    // these as `[service] [entity]` prefixes with nothing escaped, so a name carrying a
    // line break - one built from request data, say - ended the line early and started
    // a second one that read as a whole separate entry with any prefix it liked.
    const serviceName = sanitizeScopeName(options?.serviceName);
    const entityName = sanitizeScopeName(options?.entityName);
    const params = options?.params;
    // Snapshotted like `redactedKeys` below, and for the reasons given there: `tags` is a
    // caller-supplied list, so `length` can be a trap that throws - `logger.info('x',
    // { tags: proxyWhoseLengthThrows })` threw straight out of the log call - and the
    // caller's own array was handed to every sink by reference, which is the retention
    // `inertKeys` was introduced to remove. A list too hostile to copy leaves this
    // `undefined`, exactly as a hostile `redactedKeys` does.
    const snapshotTags = snapshotList(options?.tags) as string[] | null;

    // Strings only, the check `redactedKeys` gets below and for the same reason:
    // `snapshotList` reports what a list *holds*, not what its elements are, so
    // `tags: [{ toString() { throw } }]` was copied and handed to every sink with the
    // caller's object and its traps intact - the retention the copy exists to remove. A
    // sink then does the ordinary thing with the field, `.join(',')`, and throws inside
    // `sink.write`, turning one bad list into a sink diagnostic per registered sink.
    //
    // A list that is not all strings leaves this `null`, the same answer an unreadable
    // one already gets: `tags` is an optional label, so dropping it costs the entry a
    // field rather than its content.
    const tags =
      snapshotTags !== null &&
      snapshotTags.every((tag) => typeof tag === 'string')
        ? snapshotTags
        : null;
    const requested = options?.redactedKeys;

    // The requested list, copied once, and everything below reads the copy.
    //
    // `redactedKeys` is caller-supplied, so neither `length` nor an element is
    // necessarily a data property - a `Proxy` can answer from a trap, and need not answer
    // the same way twice. The list is read four times over this call: to decide whether
    // to redact, inside `applyRedaction`, again by the walk, and once more when the entry
    // records what was redacted. Each read seeing something different is what let a list
    // say "one key" here and "no keys" inside `applyRedaction`, which returned `params`
    // untouched - so the values redaction was asked to hide were rendered into the
    // message and handed to every sink. The last read was outside every guard as well, so
    // a list that refused it threw straight out of the `logger.info()` call after
    // redaction had already succeeded.
    //
    // Snapshotted with `snapshotList`, not spread. A spread asks the value to iterate,
    // and a `Proxy` over an array can answer that with nothing at all while still holding
    // the entries - `{ get: (t, k) => (k === 'length' ? 0 : t[k]) }` spreads to `[]`. That
    // read as "an empty list", so this gate concluded no redaction was requested,
    // `applyRedaction` was never called, and the params went to every sink in the clear
    // with `redactedKeys` on the entry reading `undefined` and nothing reported. Every
    // guard here was built for a list that *throws*; that one lies instead.
    // `snapshotList` catches it by the one invariant a real array cannot break - an own
    // index key at or beyond its own `length` - and refuses.
    //
    // A value it refuses is passed along as it is, since spreading `'password'` would turn
    // one plainly unusable list into a list of characters and lose the `<redactedKeys>`
    // report `applyRedaction` makes of it.
    //
    // The copy is also what reaches `entry.redactedKeys`, so a sink is handed an inert
    // array of strings rather than the caller's object with its traps still attached.
    let redactedKeys = requested;

    // The copy, and only ever the copy, once it has actually been made. The entry reads
    // this rather than `redactedKeys`, which still holds the caller's object whenever the
    // copy could not be made - a non-array, or an array whose spread threw. Handing that
    // object to a sink put the traps back exactly where this copy exists to remove them:
    // a sink reading `entry.redactedKeys.length` or `.join(',')` threw inside
    // `sink.write`, and one unreadable list became a sink diagnostic for every registered
    // sink on that call.
    let inertKeys: string[] | undefined;

    // Read once, here, and `null` whenever the list cannot be trusted - not an array, a
    // read that threw, or a length that contradicts the keys.
    const snapshot = snapshotList(requested);

    if (snapshot !== null) {
      redactedKeys = snapshot as string[];

      // Strings only, and that is not the same question `snapshotList` answered.
      // `snapshotList` reports what the list *holds*, not what its elements are, so a
      // `redactedKeys: [123, { a: 1 }]` was cast straight to `string[]` and stored -
      // putting a number, and the caller's own object with its traps still attached,
      // exactly where the copy exists to remove them. A sink then does the ordinary
      // thing with the field this hands it, `.join(',')` or `.map(k => k.toUpperCase())`,
      // and throws inside `sink.write`: one bad list becomes a sink diagnostic for every
      // registered sink on that call.
      //
      // A list that is not all strings leaves this `undefined`, which is the same answer
      // an untrustworthy list already gets: `parseRedactPaths` refuses a non-string entry,
      // so redaction has already failed closed and emitted a diagnostic, and
      // `redactedParams` carries the marker. There is nothing this field could honestly
      // name.
      if (redactedKeys.every((key) => typeof key === 'string')) {
        inertKeys = redactedKeys;
      }
    }

    // Decided from the snapshot, never from a second read of the caller's own object.
    // `length` is the wrong question for anything that is not an array - a `Set` of keys,
    // or any object without a numeric `length`, answered `undefined`, and `undefined > 0`
    // said "no redaction requested", so the params went to every sink in the clear and
    // `applyRedaction`'s fail-closed branch never ran because this gate had already
    // decided not to call it.
    //
    // A list `snapshotList` refused counts as *requested*, not as absent: something was
    // supplied, so redaction was asked for and this cannot tell what for. Treating it as
    // absent is what renders the params in the clear. It is failed closed below, on this
    // one read, and never handed to `applyRedaction` to be read a second time.
    //
    // Only a snapshot that came back genuinely empty means "nothing was asked for", and
    // that is now the one reading of an empty list this can reach: a lying `Proxy` no
    // longer arrives here wearing it.
    const didRequestRedaction =
      params !== undefined &&
      requested !== undefined &&
      (snapshot === null || snapshot.length > 0);

    let redactedParams: Record<string, unknown> | undefined;

    // Process template and apply redaction.
    //
    // Guarded because `applyRedaction` calls the user's `redactFunction` and stringifies
    // caller-supplied values, neither of which this method can vouch for, and `handleLog`
    // must not throw out of a `logger.info()`. It already fails closed per key; this is
    // the backstop for a failure that escapes it entirely.
    if (
      didRequestRedaction &&
      params !== undefined &&
      redactedKeys !== undefined
    ) {
      // The reporter for every fail-closed path below, set up only once redaction was
      // requested and each kind's built on first use, so an ordinary log call allocates
      // nothing for it.
      //
      // These paths were silent, which broke the diagnostic promise the formatter makes
      // everywhere else: a failure leaves a diagnosis and not only a marker. The other four
      // surfaces keep it - `applyRedaction` for params, `errorToString` for an error's
      // `sensitiveFieldNames`, `redactValue` and `stringifyValue` - because each builds a
      // reporter and hands every failure to it. Only these guards, which exist precisely
      // for the input nothing below them could read, dropped the cause on the floor and
      // left an operator with `(null)` or a marker and nothing to trace it with.
      //
      // One reporter per kind shared across all of them, so the several guards a single
      // unreadable list trips report once rather than once each - the same bound
      // `createFormatReporter` gives every other caller, which is once per *kind* per
      // operation and not once in total. These are handed to `applyRedaction` as well, so
      // that function's own two reporters nest inside these instead of carrying budgets of
      // their own: the params are one pass, and one pass reports once per kind.
      //
      // Per kind, because collapsing them loses a failure. `applyRedaction` raises both -
      // a `redactFunction` that throws is `'redaction'`, a leaf whose `toString` throws on
      // the way to the mask is `'render'` - and it splits its reporters for exactly that
      // reason. Funneled into a single `'redaction'` reporter here, a params bag that
      // failed both ways emitted once, with the kind of whichever failure arrived first
      // first written over it, and the other failure was never mentioned to anyone.
      const backstopReporters = new Map<
        FormatFailureKind,
        ReportFormatFailure
      >();

      const reportBackstopOfKind = (
        kind: FormatFailureKind,
        error: unknown,
        key: string,
      ): void => {
        let reporter = backstopReporters.get(kind);

        if (reporter === undefined) {
          reporter = createFormatReporter(kind, this.formatErrorHandler());
          backstopReporters.set(kind, reporter);
        }

        reporter(error, key);
      };

      // Everything this method fails closed on is a redaction failure: the list itself
      // could not be read, or could not be trusted.
      const reportBackstop = (error: unknown, key: string): void => {
        reportBackstopOfKind('redaction', error, key);
      };

      if (snapshot === null) {
        // Failed closed here, on the one read already made, rather than handed to
        // `applyRedaction` to be read again. Its own `snapshotList` is the same check,
        // but a second read is a second answer: a `Proxy` that refused the first read -
        // an own index key past its `length` - and answered as a plain empty array the
        // second time took `applyRedaction`'s "nothing was asked for" exit, and the
        // params went to every sink in the clear with nothing reported. The list was
        // supplied, so redaction was asked for; what for, nobody can say, so nothing is
        // returned rather than everything, exactly as `applyRedaction` answers the same
        // refusal.
        reportBackstop(
          new Error('redactedKeys is not a usable list'),
          '<redactedKeys>',
        );
        redactedParams = {};
      } else {
        try {
          redactedParams = applyRedaction(
            params,
            // Never `null` here - that is the branch above - but the snapshot's type says
            // it can be, which is the point of that type: the fail-closed case has to be
            // ruled out in code rather than assumed.
            redactedKeys ?? undefined,
            this.redactFunction,
            // One budget per kind for the whole params pass, rather than one set here and
            // another inside `applyRedaction`. Both are once-per-kind-per-pass, so nesting
            // them keeps that bound: the several guards a single unreadable list trips
            // report once between them, which is what `createFormatReporter` promises and
            // what two independent budgets quietly broke.
            //
            // The `kind` is carried through rather than dropped. `applyRedaction` raises
            // `'render'` as well as `'redaction'` - a leaf whose `toString` throws on its
            // way to the mask is a render failure - and it keeps the two on separate
            // reporters precisely so one cannot consume the other's report.
            (error, kind, key) => {
              reportBackstopOfKind(kind, error, key);
            },
          );
        } catch (error) {
          // Belt and braces. `applyRedaction` guards every step it owns, its own head read
          // included, so nothing is expected to arrive here - but a logger must not throw
          // out of a `logger.info()`, and that guarantee should not rest on a promise made
          // in another file.
          reportBackstop(error, '<redactedKeys>');

          // Never fall through to the raw params below: rendering the message from those
          // would print the very values redaction was asked to hide, to every sink.
          //
          // The same helper `applyRedaction` fails closed with, rather than a second copy
          // of it here. Two spellings of "everything marked" meant a sink saw a different
          // shape depending on which layer gave up, and the copy was written here only
          // because this one is itself guarded - marking reads the unusable list again.
          redactedParams = markAllRedactionFailed(redactedKeys);
        }
      }
    }

    const messageParams = redactedParams ?? params;

    // A message that is not a string - an `Error` a JavaScript caller or a caught `any`
    // passed - is written as its text, so the log call neither throws nor loses it. Not
    // rendered as a template: that text is data, not one the caller wrote.
    const isTemplate = typeof template === 'string';
    // An `errorObject()` entry's template is its prefix, which the rendered error follows.
    const isErrorObject = options?.[ERROR_OBJECT_ENTRY] === ERROR_OBJECT_TOKEN;
    let messageTemplate: string;
    if (isErrorObject) {
      messageTemplate = prepareErrorObjectPrefix(
        template,
        this.formatErrorHandler(),
      );
    } else if (isTemplate) {
      messageTemplate = template;
    } else {
      messageTemplate = describeNonStringMessage(
        template,
        this.formatErrorHandler(),
      );
    }

    const renderedMessage =
      isTemplate && messageParams
        ? this.renderTemplate(messageTemplate, messageParams)
        : messageTemplate;

    // Appended rather than rendered as part of the template, since text in the error that
    // looks like a placeholder is data. Rendered here rather than by the caller, since that
    // runs caller code, which must find the entry's exit already recorded.
    const errorText = isErrorObject
      ? this.renderErrorObject(options.error)
      : '';
    const message = isErrorObject
      ? joinErrorObject(renderedMessage, errorText)
      : renderedMessage;

    const entryExitCode = entryExit?.code;

    // Create log entry
    const entry: LogEntry = {
      timestamp,
      type,
      serviceName,
      entityName,
      template: isErrorObject
        ? joinErrorObject(messageTemplate, errorText)
        : messageTemplate,
      message,
      params,
      redactedParams,
      // The decision made above, not a second read of `redactedKeys`, and the inert copy
      // rather than the caller's object. A list too hostile to copy leaves this
      // `undefined`: the redaction itself has already failed closed and said so through
      // diagnostics, and `redactedParams` carries the marker, so there is nothing
      // this field could honestly name.
      redactedKeys: didRequestRedaction ? inertKeys : undefined,
      error: options?.error,
      // The code this entry's exit request stands for, normalized as `exit()` normalizes
      // it, so a sink never records `300` for a request that means 1 - unless an
      // `endsProcessOnExit` getter logs it while it is read, when the mode is not known
      // yet. `exit()` gets the requested value and reports the fix. A request, not an
      // outcome: when other exits overlap it, the process uses the code `exit()` settles
      // on (see `recordExitRequest`).
      exitCode: entryExitCode,
      tags: tags !== null && tags.length > 0 ? tags : undefined,
    };

    // Write to all sinks. Classify return values separately: a sink that returned
    // successfully did not throw just because its result has a broken then getter.
    // Lists are owned and replaced on mutation, so capturing one reference gives
    // stable membership without a per-entry copy. Re-entry affects later entries.
    //
    // Rendering runs caller code, such as a `redactFunction`, which can close the logger or
    // make an exit that does. Its sinks are closed then, so the entry is dropped as any
    // logged after that is. Its own exit request still runs below.
    const isClosedByRender = this._closed;
    const sinks = isClosedByRender ? [] : this.sinks;
    // eslint-disable-next-line unicorn/no-for-loop
    for (let sinkIndex = 0; sinkIndex < sinks.length; sinkIndex++) {
      const sink = sinks[sinkIndex];
      let result: unknown;
      try {
        result = sink.write(entry);
      } catch (error) {
        if (!shouldSuppressFailureReport) {
          this.handleSinkError(error, 'write', sink);
        }
        continue;
      }
      const pending = adoptResult(result);
      if (pending instanceof UnreadableReturn) {
        if (!shouldSuppressFailureReport) {
          this.handleSinkError(
            pending,
            'write',
            sink,
            `Log sink #${sinkIndex + 1}`,
          );
        }
        continue;
      }
      if (pending !== undefined) {
        observeRejection(pending, (error: unknown) => {
          if (!shouldSuppressFailureReport) {
            this.handleSinkError(error, 'write', sink);
          }
        });
      }
    }

    try {
      // Emit log event
      if (!isClosedByRender) {
        this.emit('logger', {
          eventType: 'log',
          logType: type,
          message,
          timestamp,
        });
      }
    } finally {
      // Handle exit if requested (any number, `NaN` included; see
      // `isExitCodeRequest`). Run even when the event's emit throws - an overridden
      // `emit` - so a recorded request is never left pending without its `exit()`.
      if (isExitCodeRequest(exitCode)) {
        this._isEntryExitReserved = entryExit?.isReserved === true;
        try {
          this.exitForEntry(exitCode);
        } finally {
          this._isEntryExitReserved = false;
        }
      }
    }
  }

  /**
   * Report a failure from one of this logger's own `'logger'` event handlers.
   *
   * Deliberately does **not** use the standard `'error'` channel the base class uses.
   * Logging emits a `'logger'` event, so a handler failure reported on that channel is
   * logged, which emits again, which fails again. The logger sends it through the separate
   * diagnostic event and sink path instead. A failure in a diagnostic listener itself is
   * already on the terminal path and goes directly to the guarded console rung.
   *
   * Failures from handlers on *other* Lifecycleion emitters are unaffected and still
   * reach this logger's sinks through `registerReportErrorListener()`.
   */
  protected override handleEventHandlerFailure(
    event: string,
    error: unknown,
    data?: unknown,
  ): void {
    if (isConsoleReportActive()) {
      return;
    }
    // Normalized rather than trusted: a handler is free to `throw null` or reject with a
    // string, and reading `.message` off that directly would throw a `TypeError` out of
    // the log call that emitted the event.
    const cause = toError(error);
    // Rendered as the base class does: a JavaScript caller can emit a symbol, which a
    // template literal would throw on.
    const eventName = renderEventName(event);

    const failure = new Error(
      `Error in a logger event handler for ${eventName}: ${describeError(cause)}`,
      { cause },
    );

    // The diagnostic event is already the logger's failure channel. A failure in one of
    // its listeners cannot be sent through it again, so it ends at the console rung. Keep
    // the original diagnostic in that terminal line too: when this listener is the only
    // destination, reporting only its secondary failure would discard the first one. The
    // payload is still untrusted because `Logger` inherits public `emit()`; a caller can
    // emit this event with a primitive or a throwing `message` accessor.
    if (event === 'diagnostic') {
      const message = readUnknownMember(data, 'message');
      reportToConsole(
        typeof message !== 'string'
          ? failure.message
          : `${message} (diagnostic listener also failed: ${describeError(cause)})`,
      );
      return;
    }

    this.reportDiagnostic({
      timestamp: ms(),
      kind: 'event-handler',
      error: failure,
      message: failure.message,
      event: eventName,
    });
  }

  /**
   * Whether `exit()` is still this class's own. A lookup that throws - a mock's `exit`
   * accessor - counts as a replacement: the entry is still written, and the same
   * lookup failing again in `exitForEntry()` is reported there.
   */
  private isOriginalExit(): boolean {
    try {
      return this.exit === ORIGINAL_EXIT;
    } catch {
      return false;
    }
  }

  /**
   * `exit()` for a log entry's `exitCode`. The log call contains its failure, as it does a
   * sink's: a throw, or - from an `async` override of the `void` method, which it cannot
   * wait for - a rejection. Reported on the console, as a failed `process.exit()` is: an
   * error listener that logs with `exitCode` would otherwise feed each report into the
   * same failing `exit()`. Not reported at all for an entry logged from inside a console
   * report - a `console.error` subscriber that logs with `exitCode`, say - whose
   * rejection lands after that report's guard has cleared: it is still observed, but a
   * report of it would start the same cycle again.
   */
  private exitForEntry(code: number): void {
    const shouldSuppressFailureReport = isConsoleReportActive();
    const report = (error: unknown): void => {
      if (shouldSuppressFailureReport) {
        return;
      }
      reportToConsole(`Logger exit(${code}) failed: ${describeError(error)}`);
    };
    let answer: unknown;
    try {
      answer = this.exit(code);
    } catch (error) {
      report(error);
      return;
    }
    const adopted = adoptResult(answer);
    if (adopted instanceof UnreadableReturn) {
      report(adopted);
    } else if (adopted !== undefined) {
      adopted.then(noop, report);
    }
  }

  /** Adapt the formatter callback shape to the logger's diagnostic channel. */
  private formatErrorHandler(): FormatErrorHandler {
    return (error: Error, kind: FormatFailureKind, path: string): void => {
      const failure = toError(error);

      // `FormatErrorHandler` is shared with ArraySink, the only surface that can report a
      // transformer failure. The logger itself only creates redaction and render
      // reporters. Keep that distinction honest in the public diagnostic union even if a
      // future internal caller accidentally hands this adapter the sink-owned kind.
      if (kind === 'transform') {
        reportToConsole(
          `Unexpected logger transform failure for ${path}: ${describeError(failure)}`,
        );
        return;
      }

      // The thrown text is deliberately *not* interpolated into `message`.
      //
      // `message` is what `diagnosticEntry` writes, and with no `diagnosticSinks`
      // configured a diagnostic falls back to the ordinary log sinks - the same files and
      // pipes the redacted line went to. A redaction failure's cause is derived from the
      // very value redaction was masking: a getter or a `redactFunction` that throws
      // `new Error('cannot read ' + secret)` is the shape `format-reporter` itself warns
      // about, and it produced a correctly masked `pw=***REDACTION FAILED***` line
      // followed by an `error` line carrying `hunter2` in the clear. Markers are kept free
      // of causes for exactly this reason; the message that accompanies them has to follow
      // the same rule or the channel is a way around it.
      //
      // The cause is not lost: it rides on `diagnostic.error`, which every `'diagnostic'`
      // listener and every `writeDiagnostic` sink is handed in full. An operator who wants
      // causes on disk asks for them by configuring a diagnostic sink, which is a decision
      // about where secrets may land rather than a default.
      this.reportDiagnostic({
        timestamp: ms(),
        kind,
        error: failure,
        message: `${kind === 'redaction' ? 'Redaction' : 'Render'} failed`,
        path,
      });
    };
  }

  /** Fill in a message's placeholders. Never throws. */
  private renderTemplate(
    template: string,
    params: Record<string, unknown>,
  ): string {
    // The logger's own handler, so a placeholder whose value cannot be read is reported.
    // It renders the same `(null)` a typo does.
    const onFormatError = this.formatErrorHandler();
    try {
      const options: CurlyBracketsOptions & { [LOG_LINE]: true } = {
        [LOG_LINE]: true,
        onFormatError,
        // Pinned rather than inherited. `maxRenderLength` exists for callers rendering
        // templates for something other than a log line - an email body, a document -
        // who may raise it or turn it off for their own payloads. A log line is the
        // other case entirely: this bounds what every sink is handed per line, so it
        // must not move because the template default did.
        //
        // No truncation handler: the `[max length exceeded]` marker lands in the
        // message a reader already sees, and a callback per truncated line is the flood
        // every other bound in this file exists to avoid.
        maxRenderLength: MAX_RENDER_LENGTH,
      };

      return CurlyBrackets(template, params, undefined, options);
    } catch (error) {
      // A template near the engine's string limit can pass it once its values are filled
      // in. The entry is written with what it has, so its exit is not left pending.
      createFormatReporter('render', onFormatError)(error, '<message>');
      return capToMaxRenderLength(template);
    }
  }

  /**
   * Render an error for `errorObject`, the logger's own and every `LoggerService`'s, so
   * none of them can mask or report differently from the others.
   */
  private renderErrorObject(error: unknown): string {
    return errorToString(error, undefined, {
      // The logger's own masking and its failure handler, so an error rendered here masks
      // the way params do and a failure reaches diagnostics rather than the console.
      redactFunction: this.redactFunction,
      // Never left to the default: see `formatErrorHandler`.
      onFormatError: this.formatErrorHandler(),
      // Pinned, exactly as the message render is: `maxRenderLength` exists for callers
      // rendering for something other than a log line, and this bounds what every sink is
      // handed per line. No truncation handler, for the reason the message render sets
      // none - the marker lands in the output a reader already sees.
      maxRenderLength: MAX_RENDER_LENGTH,
    });
  }

  private async closeOwnedSinks(): Promise<void> {
    try {
      // Give up the global listener rather than holding one that can no longer log: a
      // closed logger's `handleLog` writes nothing, so staying registered would claim
      // reports it cannot record and, with the default `preventDefault`, stop anything
      // else from reporting them either.
      this.unregisterReportErrorListener();

      // Close all sinks
      // Capture owned lists, which add/remove replaces rather than mutates.
      // This preserves identities and positions across re-entrant close hooks.
      // A later malformed return must still name the destination we actually closed.
      const logSinks = this.sinks;
      const diagnosticSinks = this.diagnosticSinks;
      // Each sink closes once, labeled by its first position in the configured lists
      // (log sinks first), not by the merged close order.
      const sinksToClose: DiagnosticSink[] = [];
      const labels: string[] = [];
      const collect = (sinks: DiagnosticSink[], kind: string): void => {
        // eslint-disable-next-line unicorn/no-for-loop
        for (let index = 0; index < sinks.length; index++) {
          const sink = sinks[index];
          if (!sinksToClose.includes(sink)) {
            sinksToClose.push(sink);
            labels.push(`${kind} sink #${index + 1}`);
          }
        }
      };
      collect(logSinks, 'Log');
      collect(diagnosticSinks, 'Diagnostic');
      const isPending = new Array<boolean>(sinksToClose.length).fill(true);
      let didReachDeadline = false;
      const closeSink = async (index: number): Promise<void> => {
        const sink = sinksToClose[index];
        try {
          let result: unknown;
          let pending: ReturnType<typeof adoptResult>;
          try {
            this._activeSinkClose = sink;
            // Read once, preserving the receiver, and contain property-access failures
            // separately from classifying the return of a successful close call.
            // `Reflect.apply` restores the original receiver.
            // eslint-disable-next-line @typescript-eslint/unbound-method
            const close = sink.close;
            if (close) {
              result = Reflect.apply(close, sink, []);
            }
            // Return inspection also runs caller code, including then/constructor
            // getters. Keep it guarded so these cannot join their own completion.
            pending = adoptResult(result);
          } catch (error) {
            this.handleSinkError(error, 'close', sink);
            return;
          } finally {
            this._activeSinkClose = undefined;
          }
          if (pending instanceof UnreadableReturn) {
            // Use the configured lists, not the merged/deduplicated close order.
            this.handleSinkError(
              pending,
              'close',
              sink,
              `${labels[index]} close`,
            );
            return;
          }
          try {
            await pending;
          } catch (error) {
            // A deadline reports uncertainty, not the eventual cause. Preserve a
            // later failure on the terminal channel without re-entering closed sinks
            // or emitting a second timeout diagnostic.
            if (this._reportedCloseReentryErrors.has(error as object)) {
              // Detection already reported this exact failure. A sink may forward
              // it after the deadline just as it may return it immediately; neither
              // path should duplicate the diagnostic for the same re-entry.
              return;
            }
            if (didReachDeadline) {
              reportToConsole(
                `${labels[index]} close failed after its deadline: ${describeError(error)}`,
              );
            } else {
              this.handleSinkError(error, 'close', sink);
            }
          }
        } finally {
          isPending[index] = false;
        }
      };

      // Started in order, each running synchronously up to its first await, exactly
      // as `map` invoked them.
      const closeOperations: Promise<void>[] = [];
      for (let index = 0; index < sinksToClose.length; index++) {
        closeOperations.push(closeSink(index));
      }

      // One budget for the whole close, started once every hook has been invoked
      // rather than before the first. The hooks run one after another, synchronously
      // up to their first await, and a timer cannot fire while they do: armed before
      // them, synchronous time spent in an earlier hook was charged to every later
      // sink, so a slow first hook could leave a later sink's asynchronous cleanup no
      // time at all and report it as timed out though it was given none. Synchronous
      // work is unbounded by any timer either way, so this costs the bound nothing.
      //
      // Zero still lets this turn's promise reactions run before the timer's next
      // task. The timer stays referenced: explicit cleanup must reach completion or
      // report its deadline even if a pending sink promise is the only other work
      // remaining.
      const expiredIndexes = await raceDeadline(
        Promise.all(closeOperations).then(noop),
        this.closeTimeoutMS,
        () => {
          didReachDeadline = true;
          const expired: number[] = [];
          // eslint-disable-next-line unicorn/no-for-loop
          for (let index = 0; index < isPending.length; index++) {
            if (isPending[index]) {
              expired.push(index);
            }
          }
          return expired;
        },
      );
      if (expiredIndexes !== undefined) {
        // eslint-disable-next-line unicorn/no-for-loop
        for (let position = 0; position < expiredIndexes.length; position++) {
          const index = expiredIndexes[position];
          this.handleSinkError(
            new Error(
              `${labels[index]} close timed out after ${String(this.closeTimeoutMS)}ms; sink cleanup/flush is unconfirmed`,
            ),
            'close',
            sinksToClose[index],
          );
        }
      }
    } finally {
      // Even an unexpected setup/reporting failure ends ownership of these lists.
      // Preserve the shared rejection rather than retrying partially closed sinks,
      // but publish finalization on that exit as well as on success or deadline.
      this.sinks = [];
      this.diagnosticSinks = [];
      // eslint-disable-next-line unicorn/no-array-for-each -- avoid caller-replaced Map iterators
      this.sinkFailureSubscriptions.forEach((unsubscribe) => {
        unsubscribe();
      });
      this.sinkFailureSubscriptions.clear();
      // The close diagnostics above - a deadline's timeouts are reported just before
      // this - reach 'diagnostic' listeners on a queued microtask, and 'close' is the
      // usual cue for a listener to unsubscribe. Waiting on a task queued through the
      // same queue lets every report already queued run first, so such a listener
      // still hears why cleanup was unconfirmed.
      await new Promise<void>((resolve) => {
        queueMicrotaskSafely(resolve);
      });
      this.emit('logger', { eventType: 'close' });
    }
  }

  private ownSinkFailures(sink: DiagnosticSink): void {
    if (this.sinkFailureSubscriptions.has(sink)) {
      return;
    }
    // Keep validation of malformed sink values at their existing write boundary.
    if (!isObjectLike(sink)) {
      return;
    }
    this.sinkFailureSubscriptions.set(
      sink,
      registerSinkFailureReporter(sink, (report) => {
        const { terminalLine, ...diagnostic } = report;
        this.reportDiagnostic(
          { ...diagnostic, timestamp: ms(), sink },
          true,
          terminalLine,
          true,
        );
      }),
    );
  }

  private releaseSinkFailuresIfUnused(sink: DiagnosticSink): void {
    if (
      (this.sinks as readonly DiagnosticSink[]).includes(sink) ||
      this.diagnosticSinks.includes(sink)
    ) {
      return;
    }
    this.sinkFailureSubscriptions.get(sink)?.();
    this.sinkFailureSubscriptions.delete(sink);
  }

  /**
   * Closing commits the set of resources the logger owns. Accepting a new sink
   * during an awaited close would discard it at the final list clear without
   * closing it. Refuse before taking ownership; callers must dispose refused sinks.
   * This also keeps a close hook from extending shutdown with an unbounded stream
   * of new destinations.
   */
  private assertCanAddSink(): void {
    if (this._closed) {
      throw new Error('Cannot add a sink to a closing or closed logger');
    }
  }

  /**
   * Handle a sink failure through the logger's diagnostic channel.
   *
   * Nothing here may throw. This is reached from `handleLog`'s synchronous `catch`, where
   * a throw leaves the caller's own `logger.info()`; from `result.catch(...)` on a sink
   * that returned a promise, where it becomes an unhandled rejection; and from `close()`,
   * where it would reject a shutdown. The console rung goes through `reportToConsole` for
   * that reason - `console.error` can throw synchronously, and shutdown, when `close()`
   * runs, is when a console is most likely to be replaced or torn down.
   */
  private handleSinkError(
    error: unknown,
    context: 'write' | 'close',
    sink: DiagnosticSink,
    returnSubject?: string,
  ): void {
    // WeakSet.has also safely returns false for primitive rejection values. Only
    // errors created by the re-entry guard are present, already reported there.
    if (
      context === 'close' &&
      this._reportedCloseReentryErrors.has(error as object)
    ) {
      return;
    }
    // Normalized rather than trusted, for the same reason as a failing event handler: a
    // sink is user-supplied and free to throw or reject with any value, and reading
    // `.message` off `null` would throw a `TypeError` out of the log call that wrote to
    // it. Normalizing here also makes `LoggerDiagnostic.error` reliably an `Error`.
    const failure = toError(error);

    // Routing depends on the boundary that failed, not how it failed. Invocation
    // throws, rejected promises and unreadable returns all reach diagnostics for
    // ordinary writes/closes. Only diagnostic delivery is terminal. Preserve the
    // distinct return-contract wording without assuming the sink delivered first.
    const line = (): string =>
      failure instanceof UnreadableReturn && returnSubject !== undefined
        ? failure.describe(returnSubject)
        : `Error ${context === 'write' ? 'writing to' : 'closing'} sink: ${describeError(failure)}`;

    this.reportDiagnostic(
      {
        timestamp: ms(),
        kind: 'sink',
        error: failure,
        message: line(),
        context,
        sink,
      },
      // Every configured destination is being closed by `Logger.close()`. Sending a
      // close failure through one would either violate its closed contract or silently
      // lose the diagnostic. The event remains available to an external observer; with
      // none, the guarded console is the terminal destination.
      context !== 'close',
    );
  }

  /**
   * Schedule one logger diagnostic for its listeners and every selected sink.
   *
   * Diagnostic writes deliberately bypass `handleLog`. A sink failure here therefore
   * reaches the guarded console directly instead of producing another diagnostic. This
   * single boundary is the recursion guard for the whole channel.
   */
  private reportDiagnostic(
    diagnostic: LoggerDiagnostic,
    shouldDeliverToSinks = true,
    terminalLine?: () => string,
    isOwnedSinkFailure = false,
  ): void {
    // A console bridge may log the terminal report successfully. Its failures must
    // not queue a fresh diagnostic after the synchronous console guard comes down.
    if (isConsoleReportActive()) {
      return;
    }
    const hasDiagnosticSinks = this.diagnosticSinks.length > 0;
    const selected = shouldDeliverToSinks
      ? hasDiagnosticSinks
        ? this.diagnosticSinks
        : this.sinks
      : [];
    const destinations =
      diagnostic.sink === undefined
        ? selected
        : selected.filter((sink) => sink !== diagnostic.sink);
    const consoleLine = (): string => {
      try {
        return terminalLine?.() ?? diagnostic.message;
      } catch {
        return diagnostic.message;
      }
    };

    queueMicrotaskSafely(
      () => {
        const hasListeners = this.hasListeners('diagnostic');

        this.emit('diagnostic', diagnostic);

        // A diagnostic queued by a failing write can run after close() has marked the
        // logger closed but before (or after) its sinks finish closing. Built-in sinks
        // refuse diagnostic writes in that state, and their void return cannot tell us
        // that nothing was delivered. Treat a closed logger like one with no destination
        // so a terminal write failure is not silently lost. An open, muted ConsoleSink
        // stays silent for the logger's own diagnostics, but it is no destination for a
        // failure an owned sink handed over in place of its console report: muting the
        // console's log output does not silence another sink's failure channel.
        if (
          destinations.length === 0 ||
          this._closed ||
          (isOwnedSinkFailure && destinations.every(isMutedConsoleSink))
        ) {
          if (!hasListeners) {
            reportToConsole(consoleLine());
          }
          return;
        }

        const entry = diagnosticEntry(diagnostic);

        // Keep the configured destination index without allocating entries tuples.
        // eslint-disable-next-line unicorn/no-for-loop
        for (let sinkIndex = 0; sinkIndex < destinations.length; sinkIndex++) {
          const sink = destinations[sinkIndex];
          let result: unknown;
          try {
            // Read the hook once without consulting caller-owned bind/call properties.
            // eslint-disable-next-line @typescript-eslint/unbound-method
            const writeDiagnostic = sink.writeDiagnostic;
            // A sink with no `writeDiagnostic` has a `write`: `assertLogSink` holds it to one.
            result = isNullish(writeDiagnostic)
              ? (sink as LogSink).write(entry)
              : Reflect.apply(writeDiagnostic, sink, [diagnostic]);
          } catch (deliveryError) {
            reportToConsole(
              `${consoleLine()} (diagnostic sink also threw: ${describeError(deliveryError)})`,
            );
            continue;
          }
          // A returned value does not prove delivery: a lazy destination may wait
          // until then is invoked. At this terminal boundary retain the original
          // diagnostic as well as the secondary return failure, just as for a throw
          // or rejection. Never emit another diagnostic from diagnostic delivery.
          const pending = adoptResult(result);
          if (pending instanceof UnreadableReturn) {
            pending.report(
              `${hasDiagnosticSinks ? 'Diagnostic' : 'Log'} sink #${selected.indexOf(sink) + 1}`,
              consoleLine(),
            );
            continue;
          }
          if (pending !== undefined) {
            observeRejection(pending, (deliveryError: unknown) => {
              reportToConsole(
                `${consoleLine()} (diagnostic sink also rejected: ${describeError(deliveryError)})`,
              );
            });
          }
        }
      },
      (error: unknown) => {
        reportToConsole(
          `${consoleLine()} (diagnostic dispatch failed: ${describeError(error)})`,
        );
      },
    );
  }

  /**
   * `endsProcessOnExit`, as an override answers it: only `true` ends the process. A
   * promise there - from a getter that is accidentally `async` - is no decision, so the
   * exit stays simulated rather than taking a truthy object for a real exit, and its
   * rejection is observed. A getter that throws is no decision either: the exit stays
   * simulated rather than throwing out of `exit()` or the log call that asked for it.
   * The commit passes `onUnreadable`, and reports that failure once the exit's state is
   * published, once per exit, on the standard host path: a process that stays up says
   * why.
   */
  private readEndsProcessOnExit(
    onUnreadable?: (error: unknown) => void,
  ): boolean {
    // A read the getter itself causes - a log entry's exit code it writes, say - does
    // not call it again. Its answer is not known yet, so the entry is judged simulated,
    // and the request it makes is queued (see `exit()`).
    if (this._isReadingExitMode) {
      return false;
    }
    // Held through the inspection of a non-boolean answer too: reading its `then` runs
    // caller code as well.
    this._isReadingExitMode = true;
    try {
      const endsProcess: unknown = this.endsProcessOnExit;
      if (endsProcess === true) {
        return true;
      }
      if (isObjectLike(endsProcess)) {
        void containDeferredResult(endsProcess);
      }
      return false;
    } catch (error) {
      onUnreadable?.(error);
      return false;
    } finally {
      this._isReadingExitMode = false;
    }
  }

  /**
   * Fold the requests an `endsProcessOnExit` getter made during the last mode read into
   * the pending exit, after the request whose read it was: normalized in `doesEndProcess`,
   * the mode that read answered, and reported as `exit()` reports an invalid code.
   */
  private recordModeReadRequests(
    doesEndProcess: boolean,
    reports: string[],
  ): void {
    // By count, not by the value taken, so no queued value can end the drain early.
    while (this._modeReadRequests.length > 0) {
      const requested = this._modeReadRequests.shift() as number;
      let code = requested;
      if (this.isInvalidExitCode(code, doesEndProcess)) {
        if (this._invalidExitCodeReport.claim()) {
          reports.push(
            `Logger exit code ${describeNumberOrType(code)} is invalid; treating it as code 1`,
          );
        }
        code = 1;
      }
      this.recordExitRequest(requested, code, reports);
    }
  }

  /**
   * Record a log entry's exit request as its options are read, ahead of the `exit()` the
   * log path makes once the entry is written. Answers the code the entry records -
   * normalized in the mode read here, or as written when the `endsProcessOnExit` getter
   * logs it while it is read - and whether the request was recorded, so that `exit()`
   * only announces it.
   *
   * A code that is valid for a real exit means the same in either mode, so it is recorded
   * before the mode is read, and the getter sees it pending. Any other code waits for
   * that read, which decides whether it stands for 1. A request the getter makes during
   * the read folds in after the entry's. One the getter logs during another read is
   * queued, in its place ahead of what its sinks request, for that read's caller to fold.
   *
   * Nothing is recorded once an exit has committed its code: the entry's `exit()` is
   * ignored then, and reports a failure it ignores, as a direct call does. Nor when
   * `shouldRecord` is false, for a replaced `exit()`: the mode is still read, to
   * normalize the entry's code and fold in the getter's requests.
   */
  private reserveEntryExit(
    requested: number,
    shouldRecord: boolean,
  ): { code: number; isReserved: boolean } {
    const isCommitted = this._hasScheduledProcessExit || this._isFinishingExit;
    const shouldReserve = shouldRecord && !isCommitted;
    if (this._isReadingExitMode) {
      if (shouldReserve) {
        this._modeReadRequests.push(requested);
      }
      return { code: requested, isReserved: shouldReserve };
    }
    const reports: string[] = [];
    const isPortable = !this.isInvalidExitCode(requested, true);
    if (shouldReserve && isPortable) {
      this.recordEntryRequest(requested, requested, reports);
    }
    const doesEndProcess = this.readEndsProcessOnExit();
    const isInvalid = this.isInvalidExitCode(requested, doesEndProcess);
    const code = isInvalid ? 1 : requested;
    if (shouldReserve && !isPortable) {
      if (isInvalid && this._invalidExitCodeReport.claim()) {
        reports.push(
          `Logger exit code ${describeNumberOrType(requested)} is invalid; treating it as code 1`,
        );
      }
      this.recordEntryRequest(requested, code, reports);
    }
    this.recordModeReadRequests(doesEndProcess, reports);
    this.flushReportsAbsorbingExits(reports);
    return { code, isReserved: shouldReserve };
  }

  /**
   * Record a log entry's request, noting it as absorbed when it is made where a request
   * is absorbed - from an `exit-called` listener - as `exit()` notes one.
   */
  private recordEntryRequest(
    requested: number,
    code: number,
    reports: string[],
  ): void {
    this.recordExitRequest(requested, code, reports);
    if (this._isAbsorbingExitRequests && code !== 0) {
      this._absorbedExitCode = code;
    }
  }

  /**
   * Write reports from the log path's entry request and the getter requests folded after
   * it, where no `exit()` is in flight yet. A console shim's `exit()` from one is
   * absorbed, as it is from an `exit()`'s own reports: the entry's own exit request follows once the sinks run and
   * announces the exit, so the shim's request counts toward its code with no
   * `exit-called` or `beforeExit` of its own.
   */
  private flushReportsAbsorbingExits(reports: string[]): void {
    if (reports.length === 0) {
      return;
    }
    const wasAbsorbing = this._isAbsorbingExitRequests;
    this._isAbsorbingExitRequests = true;
    try {
      flushReports(reports);
    } finally {
      this._isAbsorbingExitRequests = wasAbsorbing;
    }
  }

  /**
   * Whether a real exit must replace `code` with 1. Kept in the portable 0–255 range:
   * larger codes can wrap to success at the OS boundary. Simulated exits keep any code.
   */
  private isInvalidExitCode(code: number, doesEndProcess: boolean): boolean {
    return (
      doesEndProcess && (!Number.isInteger(code) || code < 0 || code > 255)
    );
  }

  /**
   * Fold an exit request into the code its exit will use, and return the pending exit
   * it joined. Only for a request that runs: one made once an exit has committed its code
   * is ignored before it gets here (see `ignoreAfterCommit`).
   *
   * Until an exit commits its code in `processExit`, the last non-zero request wins.
   * Requests overlap during a shutdown: SIGTERM's `exit(0)` is still stopping components
   * when one fails and logs `exitCode: 1`, and `LifecycleManager` answers 'wait' for it.
   * Keeping the first code there exited 0, so a supervisor read a failed shutdown as a
   * clean one. The latest failure is the most specific account of why the run ends.
   *
   * A success never downgrades a pending failure: a later `exit(0)` - a second signal, a
   * shutdown logging its own exit line - says the caller is done, not that the failure
   * already reported did not happen.
   *
   * Once an exit commits, its code is final - published by `exit-process`, with
   * `process.exit()` only waiting for the sinks to close - so a request made before that
   * close settles is ignored, and a failure ignored behind a success is reported (see
   * `ignoreAfterCommit`). Simulated exits follow the same rules, so a test that
   * runs a shutdown with `callProcessExit: false` sees the code production would exit
   * with: a sink's `close()` logging `exitCode: 0` during a simulated `exit(1)` cannot
   * start an exit that commits 0. They differ only once that close has settled, since a
   * simulated exit leaves the process running: a request made then starts the next exit.
   *
   * "Non-zero" is judged on the code the request stands for in its mode: normalized for
   * a real exit (`exit(300)` is a failure with code 1), as requested for a simulated one.
   * So a simulated `exit(NaN)` - like `-1` or `1.5` - is a failure: it replaces a pending
   * code and a later `exit(0)` does not downgrade it, as the real exit it stands in for
   * would fail with 1. Only `0` (or `-0`) is a success.
   *
   * @param requested The code as the caller wrote it, which is what a report names.
   * @param code The code that request stands for in its mode.
   * @param reports Where a replacement report goes, for the caller to flush once the
   *                request is recorded.
   */
  private recordExitRequest(
    requested: number,
    code: number,
    reports: string[],
  ): PendingExit {
    const pendingExit = this._pendingExit;
    if (pendingExit === undefined) {
      const created: PendingExit = {
        code,
        replacementReport: new ConsoleReportOnce(),
        suppressedReplacements: 0,
        phase: 'pending',
        committedCode: undefined,
        state: Object.freeze({
          get phase(): LoggerExitPhase {
            return created.phase;
          },
          get code(): number {
            return created.committedCode ?? created.code;
          },
        }),
      };
      this._pendingExit = created;
      return created;
    }
    const pendingCode = pendingExit.code;
    // `Object.is`, so a repeated simulated `exit(NaN)` is a repeat, not a replacement.
    if (code === 0 || Object.is(code, pendingCode)) {
      return pendingExit;
    }
    pendingExit.code = code;
    // One replacement per pending exit is reported, so the code changing is never a
    // surprise: the first whose report can be written - one made while a console report
    // runs would be dropped, so it does not claim it. Every other is counted rather than
    // written, as the file's other exit reports are bounded: requests alternating between
    // failure codes while a shutdown runs would otherwise write a line apiece to the
    // console the logger falls back to. The commit reports the count and the code they
    // settled on (see `processExit`). A repeat of the pending code changes nothing and is
    // neither reported nor counted. Names the normalized code when it differs from the
    // request, as `exit(300)` does.
    if (!pendingExit.replacementReport.claim()) {
      pendingExit.suppressedReplacements++;
      return pendingExit;
    }
    reports.push(
      `Logger exit(${describeNumberOrType(requested)}) replaces the pending exit code ${describeNumberOrType(pendingCode)}${
        Object.is(requested, code) ? '' : ` with ${describeNumberOrType(code)}`
      }`,
    );
    return pendingExit;
  }

  /**
   * Ignore a request made once an exit has committed its code: from then until that exit's
   * cleanup settles - for a real exit, until `process.exit()` is found missing or does
   * not end the process - it starts nothing - no `exit-called`, no
   * `beforeExit` - since that exit has published its code and is closing the sinks, and
   * telling listeners and the callback an exit was requested would describe one that never
   * runs. Answers whether `requested` was ignored.
   *
   * One ignored request is reported: a failure behind a committed 0, which would otherwise
   * let a run that asked to fail exit as a success. Any other changes nothing a supervisor
   * reads - the process still fails, or both requests succeed - and repeat exits are
   * ordinary: a sink exiting from its own `close()`, a shutdown logging its own exit
   * line. Once per logger, like the invalid-code report, so a loop of failing exits cannot
   * flood the console the logger falls back to while it closes its sinks. Judged on the
   * code as requested: any code but `0` (or `-0`) asks to fail, since a real exit
   * normalizes every invalid one to 1.
   *
   * @param requested The code as the caller wrote it, which is what the line names.
   */
  private ignoreAfterCommit(requested: number): boolean {
    if (!this._hasScheduledProcessExit && !this._isFinishingExit) {
      return false;
    }
    if (
      requested === 0 ||
      this._exitCode !== 0 ||
      !this._ignoredFailureExitReport.claim()
    ) {
      return true;
    }
    reportToConsole(
      `Logger exit(${describeNumberOrType(requested)}) ignored: the logger is already exiting with code 0`,
    );
    return true;
  }

  /**
   * Run `run` with no sink close marked active, restoring the mark afterwards.
   *
   * A sink close hook that calls `exit()` runs `exit-called` and `exit-process`
   * listeners and the synchronous part of `beforeExit` from inside its own close. None of
   * those is that hook, so a `close()` they make joins the shared completion rather than
   * being refused as the hook's own re-entry.
   */
  private withoutActiveSinkClose<T>(run: () => T): T {
    const activeSinkClose = this._activeSinkClose;
    this._activeSinkClose = undefined;
    try {
      return run();
    } finally {
      this._activeSinkClose = activeSinkClose;
    }
  }

  /**
   * Process the exit
   */
  private processExit(pendingExit: PendingExit): void {
    // A real exit has already committed the process's exit code. A later one would only
    // publish a code the process never exits with and call process.exit() again. Not
    // reported here: `exit()` recorded this request when it was made - against the
    // pending code, or as ignored if the commit came first.
    if (this._hasScheduledProcessExit) {
      return;
    }
    // Another request of this exit proceeded first and committed the code this one was
    // folded into, so it has nothing left to publish - for a simulated exit too, which
    // would otherwise emit `exit-process` again with a code the exit already settled
    // past. That also covers a request proceeding while `exit-process` listeners run:
    // the exit was committed before they were called.
    if (pendingExit !== this._pendingExit) {
      return;
    }
    // The pending code applies to whichever request proceeds, in the mode it proceeds in:
    // it settled on every request made for this exit, so a pending real failure still
    // counts when the exit turns out simulated (`process.exit` removed since the
    // request). No special case is needed to keep it out of a later exit: it is cleared
    // here, a request made while this exit closes the sinks is ignored, and one made after
    // that starts a new pending exit.
    //
    // The mode is read once, first, while the exit is still pending: `endsProcessOnExit`
    // can be an overridden getter, and a request it makes joins this exit (see `exit()`).
    // Everything below uses this one read.
    let unreadableExitMode: { error: unknown } | undefined;
    const doesEndProcess = this.readEndsProcessOnExit((error) => {
      unreadableExitMode = { error };
    });
    // Written once the code is published, with the commit's other reports: a console
    // shim that exits from one is then ignored behind this exit.
    const modeReadReports: string[] = [];
    this.recordModeReadRequests(doesEndProcess, modeReadReports);
    this._pendingExit = undefined;
    this._isFinishingExit = true;
    this._hasScheduledProcessExit = doesEndProcess;
    // Each request was normalized in the mode that held when it was made, but the mode
    // that counts is the one this commit runs in. A code kept by a simulated request -
    // `exit(256)` while `process.exit` was absent - would otherwise reach a real
    // `process.exit()` here and wrap to 0 at the OS boundary: a failure exiting as
    // success. A real commit happens once per exit, so its report below is bounded as the
    // exit's other reports are.
    const isInvalidForRealExit =
      doesEndProcess &&
      this.isInvalidExitCode(pendingExit.code, doesEndProcess);
    const exitCode = isInvalidForRealExit ? 1 : pendingExit.code;
    // Published before any console report below: a console shim may call `exit()` from
    // one, and `ignoreAfterCommit` judges that request against the code committed here.
    this._didExit = true;
    this._exitCode = exitCode;
    // Its `LoggerExitState` turns 'finishing' with the committed code in place, not
    // before: a caller reading it then sees the code `exit-process` publishes.
    pendingExit.committedCode = exitCode;
    pendingExit.phase = 'finishing';
    // Reported outside a sink's `close()` that requested the exit, as the exit's events
    // are: a listener that closes the logger joins the cleanup rather than re-entering.
    if (unreadableExitMode !== undefined) {
      const { error } = unreadableExitMode;
      this.withoutActiveSinkClose(() => {
        reportCallbackError('endsProcessOnExit', error);
      });
    }
    for (const report of modeReadReports) {
      reportToConsole(report);
    }
    // Replacements past the first were counted rather than reported (see
    // `recordExitRequest`); say once what they settled on, so the bound costs no answer.
    if (pendingExit.suppressedReplacements > 0) {
      reportToConsole(
        `Logger exit code settled on ${describeNumberOrType(pendingExit.code)} after ${String(pendingExit.suppressedReplacements)} replacement${pendingExit.suppressedReplacements === 1 ? '' : 's'} not reported`,
      );
    }
    if (isInvalidForRealExit) {
      reportToConsole(
        `Logger exit code ${describeNumberOrType(pendingExit.code)} is invalid for a real exit; exiting with code 1`,
      );
    }

    // Nor are these listeners; see `withoutActiveSinkClose`. From here the exit is
    // committed, so nothing may throw past `finishExit` below: a throw would leave
    // `isFinishingExit` set for good - no `exit-completed`, every later `exit()` ignored.
    // `emit` contains a listener's throw; an overridden `emit` that throws is reported.
    try {
      this.withoutActiveSinkClose(() => {
        this.emit('logger', { eventType: 'exit-process', code: exitCode });
      });
    } catch (error) {
      reportToConsole(
        `Logger exit-process event failed: ${describeError(error)}`,
      );
    }

    // An exit request made by a sink hook must join the already-published cleanup,
    // not call the public self-await guard. Its exit continuation does not become a
    // dependency of the sink's return, and therefore runs once cleanup settles. An
    // overridden `close()` that throws synchronously fails cleanup as a rejection would.
    // Any other return is adopted rather than chained: one that returns nothing has
    // finished closing, and a thenable is followed without calling a `then` it owns. The
    // logger's own cleanup promise is chained directly, so the exit finishes in the same
    // turn `await logger.close()` resumes.
    let closing: Promise<unknown>;
    try {
      const result: unknown = this._closePromise ?? this.close();
      const pending =
        this._closePromise !== undefined && result === this._closePromise
          ? this._closePromise
          : adoptResult(result);
      closing =
        pending instanceof UnreadableReturn
          ? Promise.reject(pending)
          : (pending ?? Promise.resolve());
    } catch (error) {
      // Preserve the original failure for the report below.
      // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
      closing = Promise.reject(error);
    }
    // The decision `endsProcessOnExit` made above, re-checked live: listeners and sink
    // close ran since, and may have removed a stubbed `process.exit`. No exit happened,
    // so the latch is released and that is reported: the process is still running, so
    // this exit ends as a simulated one does. Left set, every later `exit()` would be
    // ignored as if `process.exit()` were already on its way, and nothing would ever end
    // the process. A later request - one a console shim makes from the report included -
    // starts the next exit, which re-decides whether it is real. Requests refused while
    // this exit's cleanup ran are not replayed: each was judged, and a dropped failure
    // reported, when it was made.
    const canCallProcessExit = (): boolean =>
      typeof globalThis.process?.exit === 'function';
    const reportSkipped = (): void => {
      reportToConsole(
        'Logger process exit skipped: process.exit is no longer callable',
      );
    };
    // Call `process.exit()` - which for a real one never returns. One bounded fallback: on
    // Node, an exit listener may throw even for code 1; the second exit bypasses that
    // listener. The first failure is reported before the fallback, which would otherwise
    // end the process with it unsaid. Both failures are reported while the exit is still
    // committed, so a request made from either is ignored, as one from an `exit-completed`
    // listener is: a console shim that exits on every failure would otherwise start a
    // real exit that fails the same way, without end. Reaching the end means the process
    // is still running - both calls threw, or one returned, as a stub, a mock or a host
    // shim does - so the latch is released as for a skipped exit, and a later request
    // starts the next exit. A return is not reported: it is what every test that stubs
    // `process.exit` does.
    const tryProcessExit = (): void => {
      try {
        globalThis.process.exit(exitCode);
      } catch (error) {
        reportToConsole(`Logger process exit failed: ${describeError(error)}`);
        try {
          globalThis.process.exit(1);
        } catch (fallbackError) {
          reportToConsole(
            `Logger fallback process exit failed: ${describeError(fallbackError)}`,
          );
        }
      }
      this._hasScheduledProcessExit = false;
    };
    const finishExit = (): void => {
      // Cleanup has settled, so a simulated exit is complete and the next request starts
      // the next exit. A real one stays latched by `_hasScheduledProcessExit` until
      // `process.exit()` is found missing or does not end the process. All of it is
      // settled before `exit-completed` and any report, so a request made from either
      // finds this exit complete.
      const doesEndProcess =
        this._hasScheduledProcessExit && canCallProcessExit();
      const isSkipped = this._hasScheduledProcessExit && !doesEndProcess;
      if (isSkipped) {
        this._hasScheduledProcessExit = false;
      }
      this._isFinishingExit = false;
      pendingExit.phase = 'completed';
      // Once per exit, on the close-failure path too. A listener that exits from here
      // starts the next exit when this one is simulated - it has settled - and is ignored
      // behind a real one, already committed. `emit` contains a listener's throw; an
      // overridden `emit` that throws is reported here, so it cannot keep a real exit
      // from reaching `process.exit()`.
      try {
        this.withoutActiveSinkClose(() => {
          this.emit('logger', {
            eventType: 'exit-completed',
            code: exitCode,
            endedProcess: doesEndProcess,
          });
        });
      } catch (error) {
        reportToConsole(
          `Logger exit-completed event failed: ${describeError(error)}`,
        );
      }
      if (isSkipped) {
        reportSkipped();
        return;
      }
      if (!doesEndProcess) {
        return;
      }
      // Re-checked after the listeners, which may have removed a stubbed `process.exit`.
      if (canCallProcessExit()) {
        tryProcessExit();
      } else {
        this._hasScheduledProcessExit = false;
        reportSkipped();
      }
    };
    const exiting = closing.then(finishExit, (error: unknown) => {
      reportToConsole(
        `Logger cleanup failed before exit: ${describeError(error)}`,
      );
      finishExit();
    });
    observeRejection(exiting, (error: unknown) => {
      reportToConsole(`Logger process exit failed: ${describeError(error)}`);
    });
  }
}

// Re-export types and sinks
export * from './types';
// Exported so a sink can recognize a value whose redaction failed without hard-coding
// the literal; see the redaction section of the logger docs.
export { REDACTION_FAILED_MARKER } from './utils/redaction';
export * from './sinks';
export type { LoggerService } from './logger-service';

/**
 * Write the console reports an exit step held back until its state was recorded.
 *
 * A console shim may call `exit()` from a report. Reported partway through a step, that
 * request would find the logger half-changed - a latch released but the exit not yet
 * complete, a code reported but not yet recorded - and be dropped, or run ahead of the
 * exit it belongs after, depending on which write the report fell between. Reported once
 * the step's state is settled, it meets the ordinary rules for when it was made.
 */
function flushReports(reports: string[]): void {
  for (const report of reports) {
    reportToConsole(report);
  }
}

/**
 * `Logger`'s own `exit()`, kept as the module loads. The log path compares the instance's
 * `exit` against it to tell a replaced one - a subclass override, a mock on the instance
 * or on `Logger.prototype` - from the logger's own, which a mock on the prototype also
 * replaces there.
 */
// eslint-disable-next-line @typescript-eslint/unbound-method -- compared, never called
const ORIGINAL_EXIT = Logger.prototype.exit;

/**
 * Whether a log entry's `exitCode` requests an exit: any number, `NaN` included.
 *
 * Not the shared `isNumber`, which rejects `NaN`: an entry logged with `exitCode: NaN`
 * was ignored outright - no exit, no report, `entry.exitCode` undefined - while
 * `exit(NaN)` fails with 1 (or, simulated, keeps `NaN` as a failure). A `NaN` is a broken
 * code, not a request not to exit, so the entry takes the path a direct call takes.
 * Non-numbers are still ignored, as documented.
 */
function isExitCodeRequest(value: unknown): value is number {
  return typeof value === 'number';
}

/**
 * Whether `sink` is a muted `ConsoleSink`, which delivers nothing. Recognized by
 * {@link CONSOLE_SINK_BRAND} rather than `instanceof`, so a `ConsoleSink` from another
 * bundled copy of the library counts too; any other sink is a destination, whatever an
 * `isMuted()` of its own answers. Guarded: a sink is caller-supplied, and calling its
 * `isMuted` - or reading it off a revoked `Proxy` - can throw. A sink that cannot be
 * classified counts as a destination.
 */
function isMutedConsoleSink(sink: DiagnosticSink): boolean {
  try {
    if (readUnknownMember(sink, CONSOLE_SINK_BRAND) !== true) {
      return false;
    }
    const isMuted: unknown = readUnknownMember(sink, 'isMuted');
    return (
      typeof isMuted === 'function' && Reflect.apply(isMuted, sink, []) === true
    );
  } catch {
    return false;
  }
}

/**
 * Own the list by numeric membership; caller iterators do not select destinations. Its own
 * entries only, to a length checked as an array's (see `readArrayLength`), each one
 * checked as a sink (see `assertLogSink`): a hole - one its prototype fills included - is
 * refused as no sink.
 */
function copySinkList<T extends DiagnosticSink>(
  source: readonly T[] | null | undefined,
  label: string,
  isDiagnostic = false,
): T[] {
  if (isNullish(source)) {
    return [];
  }
  // Preserve the typed view: Array.isArray narrows source to any[] in TypeScript.
  const entries = source;
  if (!Array.isArray(source)) {
    throw new TypeError('Logger sink lists must be arrays');
  }
  const length = readArrayLength(entries, label, MAX_COPIED_ARRAY_LENGTH);
  const sinks: T[] = [];
  for (let index = 0; index < length; index++) {
    const sink: unknown = readCopiedIndex(entries, index);
    // Named by its place in the list; a hole is no sink either.
    assertLogSink(sink, `${label}[${String(index)}]`, isDiagnostic);
    sinks.push(sink as T);
  }
  return sinks;
}

/**
 * Refuses, with a `TypeError` naming `label`, a value that is not a sink: an object (or a
 * function) with a `write` method - or, for a diagnostic sink, a `writeDiagnostic` one,
 * which it is handed every diagnostic through when it has one - whose `writeDiagnostic`,
 * if it has one, is a method: a regular sink is handed diagnostics through it when no
 * diagnostic sink is set. Checked where a sink is handed over, so a list with a hole or
 * a value that cannot be written to fails there, not once per entry on every log call.
 */
function assertLogSink(
  sink: unknown,
  label: string,
  isDiagnostic = false,
): asserts sink is DiagnosticSink {
  const needs = isDiagnostic
    ? 'a write() or writeDiagnostic() method'
    : 'a write() method';

  if (!isObjectLike(sink)) {
    throw new TypeError(
      `${label} must be a sink with ${needs} (got ${describeValue(sink)})`,
    );
  }

  const readMember = (name: 'write' | 'writeDiagnostic'): unknown => {
    try {
      return (sink as Partial<LogSink>)[name];
    } catch (error) {
      throw new TypeError(`${label} has a method that could not be read`, {
        cause: error,
      });
    }
  };

  const writeDiagnostic = readMember('writeDiagnostic');

  // A sink of either list is handed diagnostics through `writeDiagnostic` when it has
  // one - a regular sink when no diagnostic sink is set - so one it has must be a method.
  if (!isNullish(writeDiagnostic) && typeof writeDiagnostic !== 'function') {
    throw new TypeError(
      `${label} must be a sink whose writeDiagnostic, when set, is a method (got writeDiagnostic: ${describeValue(writeDiagnostic)})`,
    );
  }

  // A regular sink is handed entries through `write`, and a diagnostic sink with no
  // `writeDiagnostic` its diagnostics. A diagnostic sink with one is never handed
  // anything through `write`, which is not read.
  if (isDiagnostic && !isNullish(writeDiagnostic)) {
    return;
  }

  const write = readMember('write');
  if (typeof write !== 'function') {
    throw new TypeError(
      `${label} must be a sink with ${needs} (got write: ${describeValue(write)})`,
    );
  }
}
