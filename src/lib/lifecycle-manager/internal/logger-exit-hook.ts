import { observeVoidHookResult } from './void-hook-result';
import {
  adoptOverrideResult,
  callMethodOnce,
  containStrayPromise,
} from './override-result';
import { LIFECYCLE_MANAGER_LOG_LOGGER_EXIT_DURING_SHUTDOWN } from '../constants';
import type { BeforeExitResult, LoggerExitPhase } from '../../logger';
import type { ManagerCore } from './manager-core';
import { isObjectLike } from '../../internal/is-object-like';
import { toError } from '../../to-error';

/**
 * The leading logger exit: the exit its `logger.exit()` belongs to, and how it is settled
 * once the shutdown pass it depends on ends. See `LoggerExitHook.enable()`.
 */
interface LoggerExitLead {
  // The `LoggerExitState` the logger passed with the leading request, `undefined` if none.
  readonly exit: unknown;
  // Settles the lead when its pass ends: resolves one deferred behind a running shutdown,
  // and releases the lead for either kind.
  resolve: ((result: BeforeExitResult) => void) | null;
  // Set when a later exit of the logger took the lead from this one, whose own exit the
  // logger had already committed: nothing this one answers can reach the logger again.
  isSuperseded: boolean;
  // When the exit was requested: the shutdown that follows a requested pass gets only
  // what is left of one budget from then.
  readonly requestedAt: number;
}

/**
 * What the exit hook reads from the `LoggerExitRequest` its callback is passed: the
 * request's code, for its log lines, the `LoggerExitState` of the exit it belongs to, and
 * that exit's phase as of this call. The hook needs the request as the logger passes it,
 * forwarded synchronously. One a wrapper of the callback rebuilt without its `exitState`
 * still stops the components and proceeds, but the hook cannot tell its repeats from a
 * new exit (see docs/design-scope.md). A member missing, or whose read throws,
 * reads `undefined`, and a promise found in place of the request or its members has its
 * rejection observed.
 */
function readExitRequest(request: unknown): {
  exitCode: number | undefined;
  exit: unknown;
  phase: LoggerExitPhase | undefined;
} {
  containStrayPromise(request);

  if (!isObjectLike(request)) {
    return { exitCode: undefined, exit: undefined, phase: undefined };
  }

  const read = (key: string): unknown => {
    try {
      return Reflect.get(request, key);
    } catch {
      return undefined;
    }
  };
  const code = read('requestedCode');
  const exit = read('exitState');

  if (typeof code !== 'number') {
    containStrayPromise(code);
  }

  containStrayPromise(exit);

  return {
    exitCode: typeof code === 'number' ? code : undefined,
    exit,
    phase: readExitPhase(exit),
  };
}

/**
 * The phase of a `LoggerExitState` the logger passed to the exit hook, `undefined` for
 * anything else - a logger that passed none, or a value that is no `LoggerExitState`.
 */
function readExitPhase(exit: unknown): LoggerExitPhase | undefined {
  if (!isObjectLike(exit)) {
    return undefined;
  }

  try {
    const phase: unknown = Reflect.get(exit, 'phase');

    if (phase === 'pending' || phase === 'finishing' || phase === 'completed') {
      return phase;
    }

    // A promise there has its rejection observed.
    containStrayPromise(phase);
    return undefined;
  } catch {
    return undefined;
  }
}

/**
 * The logger exit hook: `logger.exit()` stops the components before the process exits,
 * and a logger exit that has proceeded keeps starts refused until it finishes.
 *
 * Owns the exit's own bookkeeping - which exit leads, whether it is in hand, whether the
 * process is committed to ending - and nothing else. The shutdown it runs is the
 * manager's public `stopAllComponents()`, called on the manager at call time, and the
 * shutdown pass settles a pending exit through `finalizePendingLoggerExit()` when its
 * latch comes down.
 */
export class LoggerExitHook {
  // The logger exit being handled - stopping components, or deferred behind a running
  // shutdown - or `null`. See `enable()`.
  private lead: LoggerExitLead | null = null;
  // Set once a logger exit that ends the process has been told to proceed. The logger
  // still closes its sinks before calling `process.exit()`, and nothing may start in that
  // window: it would be killed by the exit without a graceful stop. Never cleared - the
  // process is ending. That holds even if `process.exit` is removed or replaced after
  // this is set and the logger ends the exit as simulated: the app asked to exit, so
  // staying down is the safer failure than restarting. See `proceedWithLoggerExit()`.
  private isProcessExitCommitted = false;
  // The `LoggerExitState` of the exit that committed the process to ending, or `null` when
  // none has or the logger passed none. A later exit of the logger - one made after a
  // replaced `process.exit()` returned - proceeds rather than waiting on it for good.
  private committedExit: unknown = null;
  // The `LoggerExitState` of the simulated exit (`callProcessExit: false`) last told to
  // proceed. Starts stay refused while its phase is 'pending' or 'finishing' - from
  // 'proceed' until its sink cleanup settles - read from that exit itself, so neither the
  // logger's shared getters nor its events decide it. See `isLoggerExitInProgress()`.
  private proceededSimulatedExit: unknown = null;
  // How many logger exits have been told to proceed, simulated or not: a shutdown that
  // would follow a component-requested pass is not begun once one has proceeded since.
  private proceededExits = 0;
  // Held while a forced logger exit logs that it is exiting, so a sink that exits from
  // that line waits instead of re-entering the forced branch without bound.
  private isProceedingForcedExit = false;
  // Held while this hook reads the logger's `endsProcessOnExit`. An overridden getter
  // that calls `logger.exit()` makes a request of the exit this hook is proceeding, which
  // waits rather than proceeding it again from inside that read.
  private isReadingExitMode = false;

  constructor(private readonly core: ManagerCore) {}

  /**
   * Register the root logger's `beforeExit` callback, replacing any earlier one. The
   * body of the manager's public `enableLoggerExitHook()`, which documents it.
   */
  public enable(): void {
    // `setBeforeExitCallback()` is a `void` method of an overridable logger, which
    // TypeScript lets an `async` override implement: its rejection is reported rather
    // than left unhandled (`observeVoidHookResult()`).
    // Read once, and a promise there observed before it is refused.
    const installed: unknown = callMethodOnce(
      this.core.rootLogger,
      'setBeforeExitCallback',
      'logger',
      async (request: unknown) => {
        const { exitCode, exit, phase } = readExitRequest(request);

        // A request for an exit the logger has already committed - one a wrapper of the
        // callback held back and passes on late - has nothing left to stop for: the
        // logger ignores its answer, and a shutdown run for it now would stop components
        // started since that exit ended.
        if (phase === 'finishing' || phase === 'completed') {
          return { action: 'proceed' as const };
        }

        // An exit that ends the process has already proceeded, or a forced one is logging
        // that it is about to, and the logger is on its way to `process.exit()`. A later
        // request - one a sink makes from its own `close()` or from the forced exit's log
        // line - must not run a second shutdown, proceed on its own, or re-enter here from
        // a log line without bound. Its code is the logger's to settle: a failure still
        // replaces the pending code until the logger commits it, just before
        // `exit-process`.
        //
        // A later exit of the logger, though - one made after a replaced `process.exit()`
        // returned and the committed exit completed - proceeds, with no shutdown of its
        // own: the components were stopped for the committed exit, and starts stay
        // refused for good. Waiting on an exit that is over would leave it pending.
        if (this.isProceedingForcedExit || this.isReadingExitMode) {
          return { action: 'wait' as const };
        }

        if (this.isProcessExitCommitted) {
          return this.isAfterCommittedExit(exit, phase)
            ? this.proceedWithLoggerExit(exit, phase)
            : { action: 'wait' as const };
        }

        // Called from inside escalation handling - `onForceShutdown` calling
        // `logger.exit(1)`, the documented way to force - it is the force itself, so it
        // proceeds at once. Deferred like any other exit, it waited out the running pass
        // (its whole timeout, for the stall that prompted the force) or, from the armed
        // window, started and waited out a new one.
        if (this.core.state.forceHandlingDepth > 0) {
          if (this.core.shutdownPass.isShuttingDown) {
            this.core.shutdownPass.noteShutdownRequestDuringActivePass();
          }

          // Committed before the log line, so a sink behind it cannot start anything,
          // and held from before the commit, whose own warning is a log line too.
          this.isProceedingForcedExit = true;
          let result: BeforeExitResult;

          try {
            result = this.proceedWithLoggerExit(exit, phase);
            this.core.logger.info(
              'Logger exit during forced shutdown, exiting now',
              {
                params: { exitCode },
              },
            );
          } finally {
            this.isProceedingForcedExit = false;
          }

          return result;
        }

        // An exit leads when no earlier one is still being handled. The logger's own
        // `isFirstExit` is not enough: a logger that does not end the process
        // (`callProcessExit: false`) reports every exit after its first as a repeat,
        // even once that first exit has long finished, and each later exit must still
        // stop the components and keep a restart down.
        //
        // A repeat that arrives while a leading exit is still in hand waits, so it cannot
        // exit ahead of the leading exit or start a second shutdown. That holds before
        // the leading exit's shutdown has started too: a sink behind its "stopping
        // components" log line that calls `logger.exit()` synchronously would otherwise
        // be told to proceed, and exit with every component still running.
        //
        // Waiting does not drop the repeat's code. The logger recorded it when the repeat
        // was made, and a failure replaces the pending code: a component that fails while
        // stopping and logs `exitCode: 1` turns a SIGTERM's `exit(0)` into a non-zero exit.
        //
        // Not logged: this runs synchronously inside the repeat's `logger.exit()`, so a
        // sink that exits from the lines it writes would re-enter here from the log line
        // without bound - and before the leading exit's shutdown starts, there is no
        // shutdown for the line to describe. `logger.exit()` is a one-time request, and the
        // leading exit is already handling it. `isFirstExit` is not consulted: the logger
        // marks an exit requested before calling this, so a first exit never finds one
        // in hand.
        //
        // A request of a later exit of the logger does not wait, though: the leading
        // exit's own exit was committed for it - by a forced exit, say - and has finished,
        // so nothing the leading exit answers can reach the logger again, and waiting on
        // it would leave this exit pending for good. It takes the lead instead.
        //
        // A repeat of a simulated exit this hook already told to proceed - one a
        // `shutdown-completed` listener makes before the logger commits it - proceeds
        // too: that exit's shutdown is over, and running another would stop components
        // again for an exit already on its way.
        if (exit === this.proceededSimulatedExit && phase === 'pending') {
          return { action: 'proceed' as const };
        }

        const current = this.lead;

        if (current !== null) {
          if (!this.isLaterExit(exit, phase, current)) {
            return { action: 'wait' as const };
          }

          this.supersede(current);
        }

        // This exit stops being in hand when the pass it depends on releases its latch -
        // `finalizePendingLoggerExit()` calls its `resolve` from there - not when this
        // hook resumes, a microtask or more later. A `shutdown-completed` listener can
        // queue a start into that gap, and a repeat made there was told to wait for an
        // exit already over, leaving the new start running. The `finally` below releases
        // it only for an exit no pass finalized.
        const lead: LoggerExitLead = {
          exit,
          resolve: null,
          isSuperseded: false,
          requestedAt: Date.now(),
        };
        const isInHand = (): boolean => this.lead === lead;
        const releaseExit = (): void => {
          if (this.lead === lead) {
            this.lead = null;
          }
        };

        // Defer a logger.exit() that arrives during an already-running shutdown until
        // that shutdown completes.
        const waitForRunningShutdown = async (): Promise<BeforeExitResult> => {
          // A pass this exit's own `stopAllComponents()` was refused by can end, and
          // release the exit, before that refusal reaches it here - with another pass,
          // a restart's stop phase say, running by then. The exit waits for that one too,
          // in hand again - unless a later exit took the lead meanwhile, and waits for it.
          // One superseded by a later exit of the logger is over: its own exit committed.
          if (!isInHand()) {
            if (lead.isSuperseded) {
              return { action: 'proceed' as const };
            }
            if (this.lead !== null) {
              return { action: 'wait' as const };
            }
            this.lead = lead;
          }

          // The process is on its way out, so a restart stopping right now must not
          // start everything back up behind the exit. Recorded on the pass this exit
          // waits for, even after a refused `stopAllComponents()` recorded it already:
          // the pass that refused it may have ended since, and a restart's stop phase
          // taken its place. Noting the same pass twice raises the stay-down count
          // again, which only an individual restart that began between the two notes
          // sees - one that began after this exit was requested, so skipping its start
          // is still right.
          this.core.shutdownPass.noteShutdownRequestDuringActivePass();

          this.core.logger.debug(
            LIFECYCLE_MANAGER_LOG_LOGGER_EXIT_DURING_SHUTDOWN,
            {
              params: { exitCode, pendingExitCode: this.readPendingExitCode() },
            },
          );

          // Only the leading exit gets here, and it holds the lead until this is resolved,
          // or a later exit supersedes it, so no other deferred exit can be pending.
          return await new Promise<BeforeExitResult>((resolve) => {
            lead.resolve = (result) => {
              releaseExit();
              resolve(result);
            };
          });
        };

        this.lead = lead;

        try {
          if (this.core.shutdownPass.isShuttingDown) {
            return await waitForRunningShutdown();
          }

          this.core.logger.info(
            'Logger exit triggered, stopping components...',
            {
              params: {
                exitCode,
                pendingExitCode: this.readPendingExitCode(),
                timeoutMS: this.core.config.shutdownOptions.timeoutMS,
              },
            },
          );

          // A later exit of the logger can have superseded this one from the line above.
          if (lead.isSuperseded) {
            return { action: 'proceed' as const };
          }

          // Released when the pass ends, as a deferred exit is - by whichever pass ends
          // first, should a sink have begun one ahead of this call.
          lead.resolve = releaseExit;

          // Stop all components with a copy of the manager's `shutdownOptions`, through
          // the public method so an override of it runs and is handed those options.
          // Guarded as `autoAttachSignals()` guards `attachSignals()`: an override that
          // throws, rejects or answers with something other than a result must not keep
          // this exit from proceeding.
          let shutdownCode: unknown;
          let didStopFail = false;

          try {
            // Marked for the call's synchronous part, where the pass records its
            // requesters: the hook whose log line triggered this exit did not request it.
            let shutdownRequest: unknown;
            const wasLoggerExitShutdownCall =
              this.core.state.isLoggerExitShutdownCall;
            this.core.state.isLoggerExitShutdownCall = true;
            try {
              shutdownRequest = this.core.manager.stopAllComponents({
                ...this.core.config.shutdownOptions,
              });
            } finally {
              this.core.state.isLoggerExitShutdownCall =
                wasLoggerExitShutdownCall;
            }
            const shutdownResult = (await adoptOverrideResult(shutdownRequest))
              .value;
            shutdownCode = isObjectLike(shutdownResult)
              ? Reflect.get(shutdownResult, 'code')
              : undefined;
            // Only compared below: one that is a promise was read all the same, so its
            // rejection is contained.
            if (typeof shutdownCode !== 'string') {
              containStrayPromise(shutdownCode);
            }
          } catch (error) {
            didStopFail = true;
            this.core.logger.error(
              'Logger exit could not stop components: {{error.message}}',
              { params: { error: toError(error), exitCode } },
            );
          }

          // A sink behind the log line above can start the shutdown first. This call
          // was then refused, and the exit waits for the running pass like any other -
          // as it does for a pass a failed override left running, and for any pass
          // running while the exit is still in hand, whatever this call answered: the
          // exit's own shutdown that a requested pass began as it ended, say, when an
          // override that awaits before forwarding let this call's pass take a
          // component's requester marks.
          if (
            (didStopFail ||
              shutdownCode === 'already_in_progress' ||
              isInHand()) &&
            this.core.shutdownPass.isShuttingDown
          ) {
            return await waitForRunningShutdown();
          }

          // Proceed with exit - already done by the pass that released this exit, whose
          // `finalizePendingLoggerExit()` committed it; proceeding a second time would
          // only repeat that commit. One superseded is over too.
          return isInHand()
            ? this.proceedWithLoggerExit(exit)
            : { action: 'proceed' as const };
        } finally {
          lead.resolve = null;
          releaseExit();
        }
      },
    );
    observeVoidHookResult(installed, 'logger setBeforeExitCallback');

    this.core.logger.debug('Logger exit hook enabled', {
      params: { timeoutMS: this.core.config.shutdownOptions.timeoutMS },
    });
  }

  /** How many logger exits have been told to proceed, simulated or not. */
  public get proceededExitCount(): number {
    return this.proceededExits;
  }

  /** When the exit in hand was requested, or `undefined` when none is in hand. */
  public get leadRequestedAt(): number | undefined {
    return this.lead?.requestedAt;
  }

  /**
   * Whether a shutdown pass that just ended, one a component requested itself, must be
   * followed at once by a shutdown of this exit's own before the exit is settled.
   *
   * That pass does not wait for the requesting `start()` or `stop()` and keeps what it
   * depends on up for it, and nothing else will stop them: an exit still in hand would
   * otherwise commit with them running. The pass that follows has no requester, so it
   * waits for that hook and stops its dependencies, and it never calls for another.
   * Begun by the ending pass itself, before it releases the latch, so nothing can start
   * in between, and through no public method, so it logs no exit line for a sink to
   * answer and counts toward no escalation. Only for an exit not yet committed: one a
   * forced exit already committed, or a later exit superseded, has nothing to wait for,
   * and neither does one while a simulated exit this hook told to proceed - a forced one
   * from `onForceShutdown`, say - is still on its way. Read from this hook's own records,
   * not the logger's getters: called as the ending pass releases the latch, where caller
   * code could begin another shutdown ahead of the one this answer begins.
   */
  public shouldFollowWithOwnShutdown(): boolean {
    const lead = this.lead;

    if (lead === null || lead.isSuperseded || this.isProcessExitCommitted) {
      return false;
    }
    if (this.proceededSimulatedExit !== null) {
      const proceededPhase = readExitPhase(this.proceededSimulatedExit);
      if (proceededPhase === 'pending' || proceededPhase === 'finishing') {
        return false;
      }
    }
    const phase = readExitPhase(lead.exit);
    if (phase !== undefined && phase !== 'pending') {
      return false;
    }

    const { state } = this.core;
    if (state.runningComponents.size > 0 || state.runningStarts.size > 0) {
      return true;
    }
    for (const componentState of state.componentStates.values()) {
      if (
        componentState === 'starting' ||
        componentState === 'stopping' ||
        componentState === 'force-stopping' ||
        componentState === 'stalled'
      ) {
        return true;
      }
    }
    return false;
  }

  /**
   * Settle a logger exit being handled once the shutdown pass it depends on releases its
   * latch: release one deferred behind a running pass, and commit the process to ending.
   *
   * Committed here, synchronously with the latch release, for an exit that started its
   * own pass as much as for a deferred one: the exit resumes only a microtask or more
   * later, and a start a `shutdown-completed` listener queues in between must already be
   * refused. Every exit still in hand at this point proceeds - its own pass is over, or
   * it was waiting for this one.
   */
  public finalizePendingLoggerExit(): void {
    const lead = this.lead;

    if (this.core.shutdownPass.isShuttingDown || lead === null) {
      return;
    }

    const result = this.proceedWithLoggerExit(lead.exit);
    const resolve = lead.resolve;

    if (resolve !== null) {
      lead.resolve = null;
      resolve(result);
    }
  }

  /**
   * Whether a logger exit keeps starts refused: one that ends the process has proceeded,
   * or a simulated one has proceeded and not yet finished closing the sinks - read from
   * that exit's own `LoggerExitState`, 'pending' until it commits, 'finishing' until its
   * cleanup settles. An exit this hook did not
   * proceed, one an application's own callback handles, is refused while the logger
   * reports it finishing (`isFinishingExit`).
   *
   * The root logger may be a caller-supplied copy without that getter, or one whose read
   * throws; either counts as no such exit in progress.
   */
  public isLoggerExitInProgress(): boolean {
    if (this.isProcessExitCommitted) {
      return true;
    }

    if (this.proceededSimulatedExit !== null) {
      const phase = readExitPhase(this.proceededSimulatedExit);

      if (phase === 'pending' || phase === 'finishing') {
        return true;
      }

      this.proceededSimulatedExit = null;
    }

    return this.readIsFinishingExit();
  }

  /**
   * Whether `exit` belongs to a later exit of the logger than the one that committed the
   * process to ending: a different `LoggerExitState`, pending, while the committed one has
   * completed - its replaced `process.exit()` returned. `phase` is the request's, as read
   * for this call.
   */
  private isAfterCommittedExit(
    exit: unknown,
    phase: LoggerExitPhase | undefined,
  ): boolean {
    return (
      exit !== this.committedExit &&
      phase === 'pending' &&
      readExitPhase(this.committedExit) === 'completed'
    );
  }

  /**
   * Whether `exit` is a later exit of the logger than the lead's: a different
   * `LoggerExitState`, pending, while the lead's own has left 'pending' - the logger
   * committed it, and starts a new exit only once that one has finished. `phase` is the
   * request's, as read for this call.
   */
  private isLaterExit(
    exit: unknown,
    phase: LoggerExitPhase | undefined,
    lead: LoggerExitLead,
  ): boolean {
    if (exit === lead.exit || phase !== 'pending') {
      return false;
    }

    const leadPhase = readExitPhase(lead.exit);
    return leadPhase === 'finishing' || leadPhase === 'completed';
  }

  /**
   * Retire a lead whose own exit the logger has committed, for a later exit to lead. A
   * deferred one is answered 'proceed', which the logger ignores for a committed exit, so
   * its callback ends rather than waiting on a pass for good.
   */
  private supersede(lead: LoggerExitLead): void {
    lead.isSuperseded = true;
    this.lead = null;
    const resolve = lead.resolve;
    lead.resolve = null;
    resolve?.({ action: 'proceed' });
  }

  /**
   * The code the logger's pending exit will commit, for the exit hook's log lines: the
   * request's `requestedCode` is only that request's, and overlapping requests
   * settle on the last non-zero one. `undefined` when no exit is pending, or when the
   * logger cannot say - a logger copy without the getter, or one that throws.
   */
  private readPendingExitCode(): number | undefined {
    try {
      const code: unknown = this.core.rootLogger.pendingExitCode;
      if (typeof code === 'number') {
        return code;
      }
      // A promise there, from an accidentally `async` getter, has its rejection observed.
      containStrayPromise(code);
      return undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * The answer for a logger exit allowed to proceed. When that exit ends the process,
   * every start from here on is refused (see `isProcessExitCommitted`). A simulated exit
   * (`callProcessExit: false`) leaves the process running, so starts are refused only
   * until its sink cleanup settles (see `isLoggerExitInProgress()`).
   *
   * @param exit The `LoggerExitState` the logger passed with the request that proceeds. One
   *             already 'completed' - an exit a forced exit committed and finished while
   *             this one waited - has nothing left to guard, and sets nothing.
   * @param phase Its phase, when the caller read it in the same synchronous step. Read
   *              here otherwise: an exit settled after a shutdown has moved on since.
   */
  private proceedWithLoggerExit(
    exit: unknown,
    phase: LoggerExitPhase | undefined = readExitPhase(exit),
  ): BeforeExitResult {
    if (phase === 'completed') {
      return { action: 'proceed' };
    }

    let doesEndProcess = false;
    let isUnreadable = false;

    try {
      // Read as the logger reads it for its own exit: only `true` ends the process, and
      // anything else - a logger copy without the getter, a promise from an
      // accidentally `async` getter (its rejection observed), a getter that throws -
      // leaves it simulated.
      // Held through the inspection of a non-`true` answer too: reading its `then`
      // runs caller code as well.
      this.isReadingExitMode = true;
      try {
        const endsProcess: unknown = this.core.rootLogger.endsProcessOnExit;
        if (endsProcess !== true) {
          containStrayPromise(endsProcess);
        }
        doesEndProcess = endsProcess === true;
      } finally {
        this.isReadingExitMode = false;
      }
    } catch {
      // Unreadable: simulated, as the logger takes it.
      isUnreadable = true;
    }

    this.proceededExits++;
    if (doesEndProcess) {
      this.isProcessExitCommitted = true;
      this.committedExit = exit;
    } else if (phase !== undefined) {
      // Followed through its own phase.
      this.proceededSimulatedExit = exit;
    }

    // Said only once the guards above are set, so a sink behind the line cannot start a
    // component under the exit. The thrown value is not read: its members are caller
    // code, and the logger reports its own getter's failure itself.
    if (isUnreadable) {
      this.core.logger.warn(
        'Could not read the logger endsProcessOnExit; treating the exit as simulated',
      );
    }

    return { action: 'proceed' };
  }

  /** A guarded read of the root logger's `isFinishingExit`; anything but `true` is false. */
  private readIsFinishingExit(): boolean {
    try {
      const value: unknown = this.core.rootLogger.isFinishingExit;
      if (value === true) {
        return true;
      }
      // A promise there, from an accidentally `async` getter, has its rejection observed.
      containStrayPromise(value);
      return false;
    } catch {
      return false;
    }
  }
}
