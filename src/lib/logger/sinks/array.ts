import {
  defineEntry,
  describeContainer,
  namedArrayKeys,
} from '../../internal/container-entries';
import { adoptResult, UnreadableReturn } from '../../internal/adopt-promise';
import { observeRejection } from '../../internal/promise-reactions';
import {
  isConsoleReportActive,
  reportToConsole,
} from '../../internal/report-to-console';
import { isPlainContainer } from '../../internal/is-plain-container';
import { MAX_REDACTION_ENTRIES } from '../../internal/redact-paths';
import { MAX_RENDER_DEPTH, TRUNCATED } from '../../internal/render-budget';
import {
  createFormatReporter,
  type FormatFailureKind,
  type FormatErrorHandler,
  type ReportFormatFailure,
} from '../../internal/format-reporter';
import type {
  ArrayLogTransformer,
  LogEntry,
  LogSink,
  LoggerDiagnostic,
} from '../types';
import { diagnosticEntry } from '../internal/diagnostic-entry';
import {
  isDiagnosticEntry,
  markDiagnosticEntry,
  reportSinkFailure,
} from '../internal/sink-failure-routing';

/**
 * What this sink writes to the console about a failure. It leaves out the failure's text, which
 * can quote a value the entry masks.
 */
function consoleLine(kind: FormatFailureKind, path: string): string {
  return `${kind === 'redaction' ? 'Redaction' : kind === 'render' ? 'Render' : 'Transform'} failed for ${path}`;
}

const consoleHandler: FormatErrorHandler = (_error, kind, path): void => {
  reportToConsole(consoleLine(kind, path));
};

/**
 * Stands in for a value whose read threw, so the snapshot could not copy it.
 *
 * Nothing of the original is kept, which is the safe direction: handing back the caller's
 * own value is exactly what the snapshot exists to avoid. Not {@link TRUNCATED}, which
 * says the walk stopped short of something readable, and not the redaction markers, which
 * would claim a masking happened here.
 */
const UNCOPYABLE_MARKER = '<value could not be copied>';

/**
 * Stands where the snapshot stopped because it had copied all it is allowed to.
 *
 * Distinct from {@link TRUNCATED}, which says the walk hit the depth cap, and from
 * {@link UNCOPYABLE_MARKER}, which says a read threw: this one says the payload was
 * simply bigger than one entry may keep, and everything after it is missing.
 */
const TRUNCATED_ENTRIES = '[max entries exceeded]';

/** Entries left to copy in one snapshot, shared by every level of it. */
interface SnapshotBudget {
  entriesLeft: number;
}

/**
 * Copy the structure of `redactedParams` so what is stored stops tracking the caller.
 *
 * `redactedParams` is not a snapshot: copies below the bag are built only along the
 * branches that led to a mask, so every subtree that held nothing redacted is the
 * caller's own object by reference. `FileSink` and `NamedPipeSink` settle this by
 * rendering their line inside `write()`, but this sink's whole purpose is to keep the
 * entry itself, so it takes the copy instead. Without it, a caller reusing one params
 * object across log calls could set `params.user.token = '<secret>'` *after* the log
 * call and read that token back in clear text from `logs[i].redactedParams`, under a
 * `redactedKeys: ['user.token']` that masked nothing because the key did not exist yet.
 *
 * Only plain objects and arrays are rebuilt. An `Error`, a `Date`, a `URL`, a class
 * instance is a value rather than structure - the same rule the redaction and rendering
 * walks turn on - and copying one either flattens it (an `Error`'s `message` and `stack`
 * are not enumerable) or reconstructs it wrongly, so it is kept by reference. A caller
 * that mutates one of those after the fact is outside what this can promise.
 *
 * Guarded and bounded the way the renderer is, and for the same reasons: keys and values
 * are caller code that can throw, and a structure deeper than {@link MAX_RENDER_DEPTH}
 * is past where the rendered `message` stopped printing it, so the copy stops at the same
 * place and says so with the same marker.
 */
function snapshotParams(
  params: Record<string, unknown>,
  report: ReportFormatFailure,
): Record<string, unknown> {
  const snapshot = snapshotValue(
    params,
    new WeakMap(),
    0,
    '<params>',
    report,
    // One allowance for the whole snapshot rather than a per-container cap: a payload
    // splits the same total cost across any shape it likes, and a bound that reset at
    // each level would be no bound at all.
    { entriesLeft: MAX_REDACTION_ENTRIES },
  );

  // The top level is a bag this sink owns, so a marker there would replace the whole
  // thing. Unreadable keys leave an empty bag instead - it carries no caller values.
  return isPlainContainer(snapshot)
    ? (snapshot as Record<string, unknown>)
    : {};
}

function snapshotValue(
  value: unknown,
  seen: WeakMap<object, unknown>,
  depth: number,
  path: string,
  report: ReportFormatFailure,
  budget: SnapshotBudget,
): unknown {
  if (!isPlainContainer(value)) {
    return value;
  }

  // A cycle resolves to the copy already made for it, so the shape survives instead of
  // recursing forever. A subtree referenced twice shares one copy for the same reason:
  // the snapshot only has to stop tracking the caller, not reproduce identity.
  const existing = seen.get(value);

  if (existing !== undefined) {
    return existing;
  }

  if (depth >= MAX_RENDER_DEPTH) {
    return TRUNCATED;
  }

  // The shared enumeration, so "what does this container hold, and did asking throw" is
  // answered the same way here as in every other walk. `unreadable` is a case rather than
  // an empty result, which is what keeps a container that refused from being copied as one
  // that was genuinely empty.
  const shape = describeContainer(value);

  if (shape.kind === 'unreadable') {
    // Nothing can be enumerated, so nothing of the original may survive. Recorded after
    // this, never before, so a second reference to a container that cannot be read gets
    // the marker too rather than an empty copy this had started.
    report(shape.error, path);

    return UNCOPYABLE_MARKER;
  }

  if (shape.kind === 'array') {
    const source = value as unknown[];
    const copy: unknown[] = [];

    seen.set(value, copy);

    // A counted index loop rather than `for...of`, matching the redaction walk: iteration
    // resolves `Symbol.iterator` off the value, which on a subclass is caller code.
    for (let index = 0; index < shape.length; index++) {
      // Billed per element, before the element is read. `shape.length` is not a fact -
      // `Array.isArray` is true for a `Proxy` whose `length` trap may answer any number,
      // and a real `new Array(20_000_000)` costs the same - so a claim of billions had
      // this loop allocating a slot per claimed element synchronously inside `write()`,
      // which runs inside the caller's `logger.info()`. An unchanged large subtree
      // reaches this snapshot by reference whenever something *else* in the params was
      // redacted, so the claim does not even have to be on the redacted branch.
      if (budget.entriesLeft <= 0) {
        copy.push(TRUNCATED_ENTRIES);

        return copy;
      }

      budget.entriesLeft--;

      const elementPath = `${path}[${String(index)}]`;

      try {
        copy.push(
          snapshotValue(
            source[index],
            seen,
            depth + 1,
            elementPath,
            report,
            budget,
          ),
        );
      } catch (error) {
        report(error, elementPath);
        copy.push(UNCOPYABLE_MARKER);
      }
    }

    // All indices fit. Inspect named keys before claiming anything was omitted;
    // the final index may have spent the budget exactly. Arrays whose indices
    // exceed the budget already returned above, without enumerating their keys.
    // An array's *named* properties, which the redaction walks carry and the renderers
    // print - `maskValueDeep` and `redactPathsInner` both call `namedArrayKeys` precisely
    // because they exist. Copied by index alone, a bag whose `items` is
    // `Object.assign([1, 2], { cursor: 'abc' })` reached this sink as `[1, 2]`, so
    // `ArraySink` held less than every other sink rendered from the same entry - including
    // a redaction marker sitting on one of those keys, which simply vanished.
    let namedKeys: string[] = [];

    try {
      namedKeys = namedArrayKeys(source);
    } catch (error) {
      // Reported and marked: an enumeration that refused is not an array without named
      // properties. The marker goes in as a trailing element, since a key that was never
      // enumerated cannot be named - the same answer `maskValueDeep` gives.
      report(error, path);
      copy.push(UNCOPYABLE_MARKER);
    }

    for (const namedKey of namedKeys) {
      if (budget.entriesLeft <= 0) {
        copy.push(TRUNCATED_ENTRIES);

        return copy;
      }

      budget.entriesLeft--;

      const namedPath = `${path}.${namedKey}`;

      try {
        defineEntry(
          copy as unknown as Record<string, unknown>,
          namedKey,
          snapshotValue(
            (source as unknown as Record<string, unknown>)[namedKey],
            seen,
            depth + 1,
            namedPath,
            report,
            budget,
          ),
        );
      } catch (error) {
        report(error, namedPath);
        defineEntry(
          copy as unknown as Record<string, unknown>,
          namedKey,
          UNCOPYABLE_MARKER,
        );
      }
    }

    return copy;
  }

  const copy: Record<string, unknown> = {};

  seen.set(value, copy);

  for (const key of shape.keys) {
    // Counted against the same allowance as the array branch: an `ownKeys` trap is as
    // free to invent a million keys as a `length` trap is to invent a million elements.
    // The marker goes in under a key of its own, so a reader sees the copy stopped
    // rather than reading a bag that looks complete.
    if (budget.entriesLeft <= 0) {
      defineEntry(copy, TRUNCATED_ENTRIES, TRUNCATED_ENTRIES);

      return copy;
    }

    budget.entriesLeft--;

    let entry: unknown;

    try {
      entry = snapshotValue(
        (value as Record<string, unknown>)[key],
        seen,
        depth + 1,
        `${path}.${key}`,
        report,
        budget,
      );
    } catch (error) {
      report(error, `${path}.${key}`);
      entry = UNCOPYABLE_MARKER;
    }

    // Defined rather than assigned: a plain assignment to `__proto__` reparents the copy
    // instead of storing the entry.
    defineEntry(copy, key, entry);
  }

  return copy;
}

/**
 * ArraySink stores logs in memory for testing and debugging
 */
export class ArraySink implements LogSink {
  public logs: LogEntry[] = [];
  private transformer?: ArrayLogTransformer;
  private closed = false;

  private onFormatError?: FormatErrorHandler;

  /**
   * How many format failures are being reported right now, so an `onFormatError` that
   * logs through this same sink cannot feed the loop that reported it.
   *
   * The guard `FileSink` and `NamedPipeSink` hold over a `'format'` failure, which this
   * sink lacked. A handler that logs the failure it was handed is the natural one - a test
   * harness recording what went wrong into the very sink it is inspecting - and the
   * `write()` it makes runs the same transformer, or snapshots the same hostile params,
   * that just failed. Each write built a fresh reporter, so nothing remembered that a
   * report was already being delivered: write reported, the handler wrote, that write
   * reported, the handler wrote again, and the recursion ran until the stack gave out,
   * storing thousands of entries on the way.
   *
   * While a handler is pending, another format failure goes to the console instead
   * of re-entering that handler - apart from a transformer's late rejection, which
   * `deferredFormatReport` holds for it until it settles. The count rises during console reporting too, so a
   * console shim that logs back into this sink cannot recurse. Only that further
   * diagnostic is suppressed; write() still stores the entry.
   *
   * A count held until the handler *settles*, not a flag cleared on return, and for the
   * same reason the file sink gives: an `async` handler returns at its first `await`, and
   * a flag cleared there was down again by the time the handler resumed and logged - so
   * the chain ran on, one report per turn of the event loop.
   */
  private formatReportsInFlight = 0;

  /**
   * How many of {@link formatReportsInFlight} are console reports, so a console shim that
   * logs back into this sink is told apart from a pending handler.
   */
  private consoleFormatReportsInFlight = 0;

  /** Whether the report in flight is the deferred one below, which keeps no successor. */
  private deliveringDeferredFormatReport = false;

  /**
   * At most one transformer-rejection report that arrived while a handler was still
   * pending, held until that handler settles and then given to it.
   *
   * `write()` reports a transformer's returned promise at once, and the promise's
   * rejection arrives a turn later - while an `async` handler is often still working on
   * that first report. Routed to the console like any other failure behind a pending
   * handler, the rejection never reached the handler, though it is promised the reason.
   * The same deferral `NamedPipeSink` keeps for its formatter, limited to this report:
   * an independent failure behind a pending handler still goes to the console, so a
   * handler that logs back into this sink after its first `await` is still contained.
   * One slot, and a deferred delivery keeps none of its own, so the handler never runs
   * twice at once and rejections behind a slot already taken go to the console.
   */
  private deferredFormatReport?: () => void;

  constructor(options?: {
    transformer?: ArrayLogTransformer;
    /**
     * Notified when a param could not be copied into the stored snapshot (`kind` is
     * `'render'`), or when the `transformer` threw, returned a promise, or returned
     * anything else that is neither an entry object nor `false`, and the
     * untransformed entry was stored instead (`kind` is `'transform'`, `path` is
     * `<transformer>`; a promise that later rejects is reported again with its reason, unless
     * it was returned while a report was being delivered - see `refuseNonEntryTransform`), so a
     * `<value could not be copied>` marker or a silently passed-through entry leaves a
     * diagnosis. With no handler, failures go to owning loggers and otherwise to
     * `console.error`. Failures of diagnostic entries go directly to the console.
     * Fires at most once per kind per entry
     * written.
     */
    onFormatError?: FormatErrorHandler;
  }) {
    this.transformer = options?.transformer;
    this.onFormatError = options?.onFormatError;
  }

  public write(entry: LogEntry): void {
    if (this.closed) {
      return;
    }

    const isDiagnostic = isDiagnosticEntry(entry);

    // Taken before the transformer runs, so a transformer that reads `redactedParams`
    // sees the same values a later reader of `logs` will. `params` is deliberately left
    // alone: it is documented as the caller's own object by reference, an escape hatch
    // for a sink that needs the real values.
    const stored =
      entry.redactedParams === undefined
        ? entry
        : {
            ...entry,
            redactedParams: snapshotParams(
              entry.redactedParams,
              // One reporter per entry: the bound that matters here is per snapshot, since
              // a sink writes many entries over its life and a budget shared across all of
              // them would report the first hostile param and stay silent thereafter.
              // See `createGuardedFormatReporter` for why the handler is never the
              // reporter's own default, and see
              // `formatReportsInFlight` for what the guard stops.
              this.createGuardedFormatReporter('render', { isDiagnostic }),
            ),
          };

    if (isDiagnostic) {
      markDiagnosticEntry(stored);
    }

    if (this.transformer) {
      try {
        const transformed = this.transformer(stored);

        this.refuseNonEntryTransform(transformed, entry);

        if (transformed !== false) {
          // Store the transformed entry
          this.logs.push(
            isDiagnostic ? markDiagnosticEntry(transformed) : transformed,
          );
          return;
        }
      } catch (error) {
        // Said, not swallowed. Falling through to the original entry is the right
        // recovery - a broken transformer must not cost you the log - but it was also
        // completely silent, so a transformer that threw on every entry looked exactly
        // like one that had chosen to pass every entry through untouched.
        this.createGuardedFormatReporter('transform', { isDiagnostic })(
          error,
          '<transformer>',
        );
      }
    }
    // Store the original entry
    this.logs.push(stored);
  }

  public writeDiagnostic(diagnostic: LoggerDiagnostic): void {
    if (!this.closed) {
      this.logs.push(diagnosticEntry(diagnostic));
    }
  }

  /**
   * Clear all stored logs
   */
  public clear(): void {
    this.logs = [];
  }

  /**
   * Get logs in a snapshot-friendly format for testing
   */
  public getSnapshotFriendlyLogs(): string[] {
    return this.logs.map((log) => `${log.type}: ${log.message}`);
  }

  /**
   * Close the sink and stop accepting new logs
   */
  public close(): void {
    this.closed = true;
  }

  /**
   * Throw if the transformer answered with anything but an entry object or `false`: a
   * promise or other thenable, or a primitive.
   *
   * The transformer is called synchronously, so a promise is never a transformed entry:
   * stored as one, `logs` held the promise rather than an entry, and a promise that
   * rejected - an `async` transformer that throws - had nothing observing it, which is an
   * unhandled rejection and fatal under Node's default `--unhandled-rejections=throw`.
   *
   * The throw lands in `write()`'s `catch`, so this is treated exactly as a throwing
   * transformer is: reported as `'transform'` and the untransformed entry stored. The
   * promise's rejection is observed and reported on the same channel when it arrives,
   * with its own reporter, since the contract failure has already spent this entry's
   * once-per-kind report - and held until the handler settles if it is still working on
   * that first report (see `deferredFormatReport`). A value whose `then` cannot be read
   * is thrown with the read's own failure.
   *
   * Where that rejection goes is decided when the promise is born, not when it rejects. A
   * promise returned while a report is being delivered came from a write that report
   * made - a handler logging the failure back into this sink - and handing its rejection
   * to the handler fed it the next one: each delivery logged, each log returned a fresh
   * promise, and each rejection arrived after the guard had come down, one handler call
   * per microtask without end. Born during a handler's report, the rejection goes to the
   * console instead; born during a console report, it is dropped, as the immediate
   * failure of that same nested write already was.
   *
   * A primitive - `undefined` from a transformer missing its `return`, `null`, a string -
   * was stored as the entry just as a promise was, leaving `logs` holding a value that is
   * no entry with nothing reported. It is refused the same way. Named by `typeof` alone,
   * as is every value here, since stringifying it would run caller code.
   */
  private refuseNonEntryTransform(transformed: unknown, entry: LogEntry): void {
    const pending = adoptResult(transformed);

    if (pending instanceof UnreadableReturn) {
      throw pending;
    }

    if (pending !== undefined) {
      const wasBornDuringConsoleReport =
        this.consoleFormatReportsInFlight > 0 || isConsoleReportActive();
      const wasBornDuringReport = this.formatReportsInFlight > 0;

      observeRejection(pending, (error: unknown) => {
        if (wasBornDuringConsoleReport) {
          return;
        }

        // Still through a reporter, which normalizes the reason and never throws.
        const report = wasBornDuringReport
          ? createFormatReporter('transform', (failure, kind, path): void => {
              this.reportFormatFailureToConsole(failure, kind, path);
            })
          : this.createGuardedFormatReporter('transform', {
              canDefer: true,
              isDiagnostic: isDiagnosticEntry(entry),
            });

        report(error, '<transformer>');
      });

      throw new TypeError(
        'ArraySink transformer returned a promise; it is called synchronously and must return an entry or false directly',
      );
    }

    if (
      transformed !== false &&
      (transformed === null || typeof transformed !== 'object')
    ) {
      throw new TypeError(
        `ArraySink transformer returned ${transformed === null ? 'null' : typeof transformed}; it must return an entry or false`,
      );
    }
  }

  /**
   * A reporter for this sink with a re-entry guard around its supplied handler.
   *
   * Built here rather than at each reporter, so the two places `write()` reports from -
   * the snapshot and the transformer - share one guard, and a handler's write that fails
   * the *other* way is stopped too. The reporters beneath stay per entry: the once-per-kind
   * bound is theirs and is not what this is for.
   *
   * A handler is always supplied, never left to the reporter's own default. A sink runs
   * *inside* a log call by definition, and that default broadcasts on the global `'error'`
   * channel - which a listening logger would log, reaching this sink again. The console is
   * the terminal fallback; a second guard also contains a console shim that logs back.
   *
   * The shared reporter owns return-value adoption and failure routing. Its settlement
   * callback releases this sink's guard on every exit, including throws and unreadable
   * then properties. A suppressed nested report did not enter the guard and cannot
   * decrement the outer report's count.
   */
  private createGuardedFormatReporter(
    kind: FormatFailureKind,
    options?: {
      canDefer?: boolean;
      isDeferred?: boolean;
      isDiagnostic?: boolean;
    },
  ): ReportFormatFailure {
    const handler =
      options?.isDiagnostic === true
        ? consoleHandler
        : (this.onFormatError ??
          ((error, kind, path): void => {
            if (
              !reportSinkFailure(this, {
                kind: 'sink',
                error,
                context: 'write',
                path,
                message: `ArraySink ${kind} failed`,
                // Without the cause, which can quote a value the entry masks. It is on
                // `diagnostic.error`.
                terminalLine: () => consoleLine(kind, path),
              })
            ) {
              consoleHandler(error, kind, path);
            }
          }));
    const isDeferred = options?.isDeferred === true;
    let didEnter = false;

    return createFormatReporter(
      kind,
      (error, reportKind, path): void => {
        // Keep the custom-handler guard until settlement: releasing it at the first
        // await lets a handler that logs its own failure create an endless async loop.
        // A pending handler must not hide independent failures forever, though. Send
        // those to the terminal console without invoking the handler again, and raise
        // the count while doing so to contain a console shim that logs back into us.
        // Even a suppressed console re-entry still stores its entry in write(). A
        // transformer's late rejection is held for the handler instead; see
        // `deferredFormatReport`.
        if (this.formatReportsInFlight > 0) {
          if (
            options?.canDefer === true &&
            this.formatReportsInFlight === 1 &&
            !this.deliveringDeferredFormatReport &&
            this.deferredFormatReport === undefined
          ) {
            this.deferredFormatReport = (): void => {
              this.createGuardedFormatReporter(reportKind, {
                isDeferred: true,
                isDiagnostic: options?.isDiagnostic,
              })(error, path);
            };
            return;
          }
          this.reportFormatFailureToConsole(error, reportKind, path);
          return;
        }

        didEnter = true;
        this.formatReportsInFlight++;
        this.deliveringDeferredFormatReport = isDeferred;
        return handler(error, reportKind, path);
      },
      () => {
        if (!didEnter) {
          return;
        }
        this.formatReportsInFlight--;
        if (isDeferred) {
          this.deliveringDeferredFormatReport = false;
          return;
        }
        const pending = this.deferredFormatReport;
        this.deferredFormatReport = undefined;
        pending?.();
      },
      'ArraySink onFormatError',
    );
  }

  /**
   * Report a format failure on the console, with the guard raised while it does, so a
   * console shim that logs back into this sink cannot recurse. A failure raised by such a
   * shim is suppressed; write() still stores its entry.
   */
  private reportFormatFailureToConsole(
    error: Error,
    kind: FormatFailureKind,
    path: string,
  ): void {
    if (this.consoleFormatReportsInFlight > 0) {
      return;
    }

    this.formatReportsInFlight++;
    this.consoleFormatReportsInFlight++;
    try {
      consoleHandler(error, kind, path);
    } finally {
      this.consoleFormatReportsInFlight--;
      this.formatReportsInFlight--;
    }
  }
}
