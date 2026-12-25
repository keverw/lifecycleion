import { readComponentSetting } from './override-result';
import { ulid } from 'ulid';
import { isNullish } from '../../internal/is-nullish';
import { isObjectLike } from '../../internal/is-object-like';
import { adoptPromise } from '../../internal/adopt-promise';
import {
  attachIntrinsicReactions,
  noop,
  observeRejection,
  queueMicrotaskSafely,
} from '../../internal/promise-reactions';
import { optionalValidatedTimerDelayMS } from '../../internal/timer-limits';
import { reportCallbackError } from '../../safe-handle-callback';
import { describeError, toError } from '../../to-error';
import type { BaseComponent } from '../base-component';
import {
  LIFECYCLE_MANAGER_MESSAGE_BULK_STARTUP_IN_PROGRESS,
  LIFECYCLE_MANAGER_MESSAGE_COMPONENT_NOT_FOUND,
  LIFECYCLE_MANAGER_MESSAGE_COMPONENT_STALLED,
  LIFECYCLE_MANAGER_MESSAGE_PROCESS_EXITING,
  LIFECYCLE_MANAGER_MESSAGE_SHUTDOWN_IN_PROGRESS,
  LIFECYCLE_MANAGER_MESSAGE_EARLIER_START_RUNNING,
  LIFECYCLE_MANAGER_MESSAGE_START_SKIPPED_PAST_DEADLINE,
  LIFECYCLE_MANAGER_MESSAGE_TIMED_OUT_STARTUP_CLEANUP,
} from '../constants';
import {
  ComponentStartObservationError,
  ComponentStartTimeoutError,
} from '../errors';
import type { StartupInterruptedByShutdownError } from '../errors';
import type {
  ComponentOperationResult,
  ComponentState,
  ComponentStatus,
  StartComponentOptions,
} from '../types';
import type { DependencyRead } from './dependency-policy';
import { abortHookSignal, createHookAbortController } from './hook-abort';
import type { ManagerCore } from './manager-core';
import type {
  LifecycleManagerState,
  ShutdownPass,
  StartSettlement,
} from './manager-state';
import {
  crashedComponentResult,
  isLinkedToAbort,
  observeFailureAfterTimeout,
  takeSettledFailureCode,
  toOperationFlag,
  toOperationTimerDelayMS,
} from './operation-policy';
import {
  DEFAULT_START_OPTIONS,
  snapshotStartOptions,
  type StartOptionsSnapshot,
} from './operation-options';
import { takeRestartStartDispatch } from './restart-dispatch';
import { readComponentStatus } from './read-status';
import { isGivenUp } from './start-settlements';
import { isFailedStop } from './stop-outcomes';
import { observeVoidHookResult } from './void-hook-result';

/** The running registration and start options approved before restart stops it. */
export interface RestartStartSnapshot {
  readonly component: BaseComponent;
  readonly generation: number | undefined;
  readonly timeoutMS: number;
  readonly ownsLateStartCleanup: boolean;
}

/**
 * A start's options: a snapshot already taken, or - for a public `startComponent()` - the
 * read that takes it, which the start makes first, under its own net.
 */
type StartOptionsInput = StartOptionsSnapshot | (() => StartOptionsSnapshot);

/** The bulk startup deadline a start in a bulk startup's loop runs under. */
interface BulkStartDeadline {
  deadline: number;
  onTimeout: () => void;
  hasExpired: () => boolean;
  // The whole bulk budget, reported for a start the deadline ended.
  budgetMS: number;
}

/** A dependency list that was read whole: every entry a name. */
type ReadDependencies = Extract<DependencyRead, { dependencies: string[] }>;

/**
 * What a start reads before any check that decides it - its options, once, and the
 * component's own code it needs: its dependency list, its non-running dependencies'
 * optionality, its timeout and its late-start cleanup flag. Made by `prepareStart()` and
 * checked again by `claimStart()`. Internal attempt-local handoff, never the caller's
 * options object.
 */
interface StartPreparation {
  readonly flags: StartOptionsSnapshot;
  readonly component: BaseComponent;
  // The bulk startup's dependency reads this start was handed, if any: an accepted start
  // records its own read there.
  readonly startupDependencyReads:
    Map<BaseComponent, DependencyRead> | undefined;
  readonly ownDependencies: ReadDependencies;
  readonly dependencyGeneration: number | undefined;
  readonly optionalDependencies: ReadonlyMap<
    string,
    { component: BaseComponent; generation: number | undefined }
  >;
  readonly componentTimeout: number;
  readonly doesOwnLateStartCleanup: boolean;
}

/** What first aborted a start attempt's signal, and with which shutdown reason. */
interface StartAbortState {
  // Its deadline, a shutdown pass's `abortPendingStarts` cue, or a `start()` promise the
  // manager could not observe. The signal aborts once; the cause decides how a failure
  // of `start()` after that is answered.
  cause: 'timeout' | 'shutdown' | 'observation-failed' | undefined;
  // The reason a shutdown's cue aborted the signal with: a failure linked to it is the
  // interruption that cue asked for, not a failed start (see `isLinkedToAbort()`).
  shutdownReason: StartupInterruptedByShutdownError | undefined;
  // Whether `start()` had already settled when that cue landed - its promise settled,
  // its reactions not yet run - so the component never saw the abort (see
  // `probeSettledBeforeCue()`). `'unknown'` when its state could not be read, and
  // `undefined` when `start()` returned nothing to read.
  settledBeforeCue: Promise<boolean | 'unknown'> | undefined;
}

/** How a start that failed before the component was running is answered. */
interface StartFailure {
  readonly err: Error;
  readonly reason: string;
  readonly code: NonNullable<ComponentOperationResult['code']>;
  readonly isStartupTimeout: boolean;
  readonly wasInterruptedByShutdown: boolean;
}

/** `StartRun.rawStart` while `start()` has not returned yet. */
const START_NOT_RETURNED: unique symbol = Symbol('start not returned');

/**
 * One start attempt, from its claim on: what it was prepared with, whether it was forced
 * over a stall, whether it attached signals and the shutdown token it began under, its
 * deadline, attempt token and settlement, and what `start()` and its race have done so
 * far. Created once the attempt holds `starting` and has announced it, and handed to
 * every step of `startComponentAttempt()`; its deadline's callback reads and updates it
 * in place, and its settlement's `interruptStart()` its `abort` record. It runs no code
 * of its own.
 */
class StartRun {
  public timeoutHandle: NodeJS.Timeout | undefined;
  public startupTimeoutError: ComponentStartTimeoutError | undefined;
  // The timeout `startupTimeoutError` reports: that of the deadline that won - this
  // attempt's timer, or the bulk budget left at the claim for a bulk deadline found
  // expired once `start()` resolved.
  public startupTimeoutMS: number | undefined;
  // Why this attempt's start signal aborted. Its own record, so the settlement's
  // `interruptStart()` - which outlives a start that never settles - holds only it.
  public readonly abort: StartAbortState = {
    cause: undefined,
    shutdownReason: undefined,
    settledBeforeCue: undefined,
  };
  // What `start()` returned, once it has: probed when a shutdown's cue lands.
  public rawStart: unknown = START_NOT_RETURNED;
  // Whether the adoption observes `rawStart` through the native `then`, so its own
  // state says when the start settles (`AdoptionCallbacks.onNativeObservation`).
  public isRawStartObservedNatively = false;
  // Whether the adoption found `rawStart` no thenable, so it settled as it returned
  // (`AdoptionCallbacks.onPlainValue`).
  public isRawStartPlainValue = false;
  // The `then` the adoption follows `rawStart` through, read once when it classified it
  // (`AdoptionCallbacks.onFollowedThen`); undefined when it read none of its own.
  public rawStartFollowedThen: { then: unknown } | undefined = undefined;
  // What the `finally` names a detach of the signals this start attached after:
  // only a failure is a failed startup. Set by the paths that end otherwise.
  public detachTrigger = 'failed component startup';
  // Whether the failure is `start()`'s own - `error` - rather than the attempt's own
  // bookkeeping crashing around it - `operation_crashed`.
  public didStartHookFail = false;
  // Set when the bulk budget was spent before `start()` was called, so it never was:
  // the timeout leaves nothing for late cleanup.
  public wasStartHookSkipped = false;
  // Set once `start()` has resolved: the component holds whatever it brought up.
  public didStartResolve = false;
  // Set, for a start that failed, when it had already settled as a shutdown's cue
  // landed: its failure, an `AbortError` included, is not one that cue caused.
  public didFailBeforeCue = false;

  constructor(
    public readonly name: string,
    public readonly claim: symbol,
    public readonly preparation: StartPreparation,
    public readonly bulkStartup: BulkStartDeadline | undefined,
    // Whether the state the claim replaced was `stalled`: its late cleanup still owes a
    // stop once the old stall's stop has finished. The state itself is the claim's
    // `previousState`.
    public readonly wasForcedFromStall: boolean,
    public readonly didAutoAttachSignals: boolean,
    public readonly shutdownTokenAtStart: string,
    // Both settled again once `start()` returns (`spendBulkDeadline()`).
    public timeoutMS: number,
    public useBulkDeadline: boolean,
    // The whole budget of the bulk startup it runs under, if any: what a bulk timeout
    // reports, however much of it was left at the claim.
    public readonly bulkBudgetMS: number | undefined,
    public readonly startAttemptToken: string,
    public readonly settlement: StartSettlement,
  ) {}
}

/**
 * The per-component start pipeline: the net under every start, the checks a start makes
 * before it may claim its component, the attempt itself - `start()` raced against its
 * deadline - and the state it leaves: the component marked running, or put back to the
 * state it had before the attempt claimed it.
 *
 * Every per-component start runs through here: `startComponent()`, a bulk startup's
 * loop, a registration's auto-start, and a restart's start. Those callers own their bulk
 * policy and pass it in; claims are taken through `core.claims`, and a start that must
 * be undone again is stopped through `core.componentStop`. A start the manager stops
 * waiting for is handed to `core.lateStartRecovery`, and a running component's
 * unexpected-stop handler comes from `core.unexpectedStops`. Signals attached ahead of
 * a start, and rolled back when that attach fails, go through `core.signals`. Each
 * attempt publishes its start settlement, and marks its raw start settled, through
 * `core.startSettlements`.
 */
export class ComponentStart {
  // The claims of attempts that have announced `component:starting`, until the start
  // net settles them: a crash the net answers for one owes `component:start-failed`.
  private readonly announcedStarts = new Set<symbol>();

  // The start attempt of each component that came up only to be stopped again, until its
  // automatic stop has answered: see `isStopDue()`.
  private readonly stopsDue = new Map<string, string>();

  constructor(private readonly core: ManagerCore) {}

  /**
   * The body of the manager's public `startComponent()`: a restart's start when `options`
   * is the object `restartComponent()` handed it (`restart-dispatch.ts`) - its options
   * snapshot and the registration it approved - otherwise a start that reads `options`
   * itself, under its own net, as the first thing it does. The lookup runs no caller code.
   */
  public startComponentOperation(
    name: string,
    options: StartComponentOptions | null | undefined,
  ): Promise<ComponentOperationResult> {
    const restart = takeRestartStartDispatch(this.core, name, options);
    return restart === undefined
      ? this.startComponentInternal(name, () => snapshotStartOptions(options))
      : this.core.restart.restartStartOperation(name, restart);
  }

  /**
   * `startComponentAttempt()` with a net under it that settles the component's state.
   *
   * The attempt validates its timeout before claiming `starting`, but later work
   * still runs component-owned handlers and not all of that sits inside the attempt's own
   * `try`. The public safety net would still answer with `operation_crashed`, but it cannot
   * see the component, which stayed `starting` for good: every later start answered
   * `component_already_starting`. A start that crashes before the component is running
   * is put back to the state it had before the attempt; one already running is stopped
   * again, since a failed start means a component that is not running.
   */
  public async startComponentInternal(
    name: string,
    options?: StartOptionsInput,
    bulkStartup?: BulkStartDeadline,
    // The bulk loop's read of the component's list, so its skip check and this start act
    // on the same one - and the component's code runs once for both.
    preReadDependencies?: DependencyRead,
    startupDependencyReads?: Map<BaseComponent, DependencyRead>,
    restartSnapshot?: RestartStartSnapshot,
    // Told when `start()` is not called at all: the bulk deadline passed, or a shutdown
    // began, before it could be.
    onSkipped?: () => void,
  ): Promise<ComponentOperationResult> {
    const claim = Symbol(name);
    const { settlement, finishSettlement } =
      this.core.startSettlements.publishStartSettlement(name, claim);

    // Released once this attempt settles, however it settled, so no claim - nor the
    // `previousState` it records - outlives the attempt that took it.
    try {
      try {
        return await this.startComponentAttempt(
          name,
          options,
          bulkStartup,
          claim,
          preReadDependencies,
          startupDependencyReads,
          restartSnapshot,
          onSkipped,
        );
      } catch (error) {
        const crashResult = this.answerStartCrash(name, claim, error);
        if (crashResult !== undefined) {
          return crashResult;
        }

        const stopOutcome = await this.stopAfterFailedStart(name);

        return crashedComponentResult(
          name,
          toError(error),
          `Start failed unexpectedly after the component was running: ${describeError(error)}; ${stopOutcome}`,
          'operation_crashed',
        );
      }
    } finally {
      this.announcedStarts.delete(claim);
      this.keepCleanupOutcome(settlement);
      try {
        this.core.claims.release(name, claim);
      } finally {
        if (settlement.recovery) {
          void settlement.recovery.then(finishSettlement, finishSettlement);
        } else {
          finishSettlement();
        }
      }
    }
  }

  /**
   * Whether `name` came up after a shutdown began, or without the signals it needs, and
   * is up only until its automatic stop: a start must not answer it as running, nor list
   * it as started, and no message, value read or health check may enter it.
   */
  public isStopDue(name: string): boolean {
    const token = this.stopsDue.get(name);
    return (
      token !== undefined &&
      token === this.core.state.componentStartAttemptTokens.get(name) &&
      this.core.state.runningComponents.has(name)
    );
  }

  /** What a start or restart of a component whose stop is due answers. */
  public stopDueRefusal(name: string): ComponentOperationResult {
    return {
      success: false,
      componentName: name,
      reason: 'Component is up only until the manager stops it again',
      code: 'component_already_stopping',
      status: this.statusOf(name),
    };
  }

  /**
   * Stop again a component whose start failed once it was running, and say how that
   * went, for the failed start's reason. Not when caller code the failure ran - a
   * `started` listener, a log sink, a host error listener for the crash report - already
   * began stopping it or took it down: that stop owns it, and stopping it again would
   * only fail as already stopping or not running. The check itself runs no caller code.
   */
  public async stopAfterFailedStart(name: string): Promise<string> {
    if (!this.core.registry.isComponentUp(name)) {
      const state = this.core.state.componentStates.get(name);

      return state === 'stopping' || state === 'force-stopping'
        ? 'another stop is already stopping it'
        : 'it was no longer running';
    }

    // A `component:started` listener may have started a dependent on it meanwhile:
    // stopping it would pull a dependency out from under that work, so it is left up,
    // as any individual stop refuses then.
    const stopResult =
      await this.core.componentStop.stopComponentAutomatically(name);
    if (stopResult.code === 'has_running_dependents') {
      return `left running: ${stopResult.reason ?? 'a component depends on it'}`;
    }

    return stopResult.success
      ? 'component stopped again'
      : `stopping it again also failed: ${stopResult.reason ?? 'unknown reason'}`;
  }

  /**
   * Mark a component running whose start may have been forced past a stall: the new run
   * supersedes the old stop, so its stall record goes, and with it that stop's token -
   * a late settlement of the old stop must not own this run's state. The retirement is
   * announced as every other way a stall ends is, so a `component:stalled` observer
   * always sees it end. For use inside a transition, which queues the notification.
   */
  public markStartRunning(
    name: string,
    isForcedStart: boolean,
    // `late-start-cleanup` when a timed-out start came up late and is about to be
    // stopped again; see `component:stalled-resolved`.
    retirementReason: 'forced-start' | 'late-start-cleanup' = 'forced-start',
  ): void {
    const retiredStall = this.core.state.stalledComponents.get(name);
    if (retirementReason !== 'late-start-cleanup') {
      this.core.state.lateStartCleanupOutcomes.delete(name);
      const token = this.core.state.componentStartAttemptTokens.get(name);
      if (token !== undefined) {
        this.core.state.startTokenThatCameUp.set(name, token);
      }
    }
    if (isForcedStart) {
      this.core.componentStop.issueStopAttemptToken(name);
    }
    this.markComponentRunning(name);
    if (retiredStall !== undefined) {
      this.core.lifecycleEvents.componentStalledResolved(
        name,
        retiredStall,
        Date.now() - retiredStall.stalledAt,
        retirementReason,
      );
    }
  }

  /**
   * `attachSignalsOnStart` for a component that came up without a start of its own
   * finishing - a late start its cleanup left up, or left stalled - by the rule a
   * finished start follows. A failed attach is logged by `autoAttachSignals()` and
   * answered with its error, which the caller hands to the bulk startup that kept the
   * component up; nothing is rolled back here.
   */
  public attachSignalsForComponentUp(name: string): Error | undefined {
    this.core.state.componentsAwaitingSignalCheck.delete(name);
    if (
      this.core.config.attachSignalsOnStart &&
      !this.core.signals.isDetachedByCaller &&
      this.core.state.processSignalManager?.getStatus().isAttached !== true &&
      (this.core.registry.isComponentUp(name) ||
        this.core.state.stalledComponents.has(name)) &&
      (this.core.signals.isAutoAttachRetryDue() ||
        !this.isAnotherComponentUp(name))
    ) {
      const signalAttach = this.core.signals.autoAttachSignalsOnStart(
        'late start left running',
      );
      if (signalAttach.outcome === 'failed') {
        return signalAttach.error;
      }
    }
    return undefined;
  }

  /**
   * A forced start that did not come up leaves the stall it was made over. When that stall
   * is a late start's cleanup, its stop still leaves the timeout and its error, so the
   * record of them moves to this attempt, whose token is the current one now.
   */
  private keepCleanupOutcome({ name, token }: StartSettlement): void {
    const { state } = this.core;
    const outcome = state.lateStartCleanupOutcomes.get(name);
    if (
      outcome !== undefined &&
      token !== undefined &&
      state.stalledComponents.has(name) &&
      state.componentStartAttemptTokens.get(name) === token
    ) {
      state.lateStartCleanupOutcomes.set(name, { ...outcome, token });
    }
  }

  /**
   * What the start net answers for an attempt that threw: `invalid_options` for an
   * option refusal met before the attempt claimed the component, and otherwise a crash,
   * the component put back to the state it had before this attempt claimed it. Answers
   * `undefined`, once it has reported the crash, for one after this attempt marked the
   * component running: the net stops that component again before it answers.
   */
  private answerStartCrash(
    name: string,
    claim: symbol,
    error: unknown,
  ): ComponentOperationResult | undefined {
    // One rule for every failure below, as `settleOperation()` applies it: our own
    // option refusal, met before this attempt claimed the component, is a refusal -
    // `invalid_options`, not reported. Anything after the claim is a crash, branded
    // or not: the attempt has already acted, so it is reported and answered
    // `operation_crashed`, never both reported and called a refusal. The brand is
    // dropped either way: a bulk startup logs the result's error and announces it
    // to listeners before it settles.
    if (
      takeSettledFailureCode(error) === 'invalid_options' &&
      !this.core.state.claimsTaken.has(claim)
    ) {
      return crashedComponentResult(
        name,
        error as Error,
        `Start refused: ${describeError(error)}`,
        'invalid_options',
      );
    }

    // Nothing below touches the component unless this attempt claimed it - and still
    // holds that claim. An attempt that crashed before claiming, while another start
    // or stop got in across an `await`, must leave that other one's work alone.
    const doesOwnComponent = this.core.claims.owns(name, claim);
    const err = toError(error);
    const reason = `Start failed unexpectedly: ${describeError(error)}`;

    // A crash after this attempt marked the component running - building its status
    // for the result, say - still fails the start, so it is stopped again: a failed
    // start means a component that is not running, which is what every caller,
    // bulk rollback included, acts on.
    if (doesOwnComponent && this.core.state.runningComponents.has(name)) {
      reportCallbackError('lifecycle-manager component start', error);

      return undefined;
    }

    // Back to the state it had before this attempt claimed it - `registered`,
    // `stopped`, `failed` - so a crashed retry does not erase that history from the
    // status APIs.
    if (
      doesOwnComponent &&
      this.core.state.componentStates.get(name) === 'starting' &&
      !this.core.state.runningComponents.has(name)
    ) {
      this.restoreStateAfterFailedStart(
        name,
        this.core.state.componentClaims.get(name)?.previousState,
      );

      // Still `starting`, so no failure this attempt recorded was announced: one it
      // announced as `component:starting` ends in `component:start-failed`, as every
      // other failed start does, not in nothing.
      if (this.announcedStarts.has(claim)) {
        this.core.lifecycleEvents.componentStartFailed(name, err, { reason });
      }

      // The attempt's own `finally` ran while it still held `starting`, so a detach
      // it would have run is still waiting.
      this.core.signals.runDeferredSignalDetach('component startup');
    }

    reportCallbackError('lifecycle-manager component start', error);

    return crashedComponentResult(name, err, reason, 'operation_crashed');
  }

  /**
   * The start refusals that depend on no option: a timed-out bulk start's cleanup, an
   * active shutdown, a logger exit. Checked before the options are read, so a start
   * refused anyway runs none of the caller's option getters, and again with the rest.
   */
  private checkUnconditionalStartRefusals(
    name: string,
  ): ComponentOperationResult | undefined {
    // A timed-out bulk start owns the component until it settles and cleanup ends.
    // Answered as the stop refuses it, and as `startAllComponents()` lists it: that
    // ownership exists to tear the late start down, so `component_already_starting`
    // told a caller to expect the component up - and the two calls disagreed over the
    // same condition.
    if (this.core.state.pendingBulkStartupCleanup.has(name)) {
      return {
        success: false,
        componentName: name,
        code: 'component_already_stopping',
        reason: LIFECYCLE_MANAGER_MESSAGE_TIMED_OUT_STARTUP_CLEANUP,
        status: this.statusOf(name),
      };
    }
    // ALWAYS reject during shutdown (never bypass this check)
    if (this.core.shutdownPass.isShuttingDown) {
      this.core.logger
        .entity(name)
        .warn('Cannot start component during shutdown', {
          params: { isShuttingDown: this.core.shutdownPass.isShuttingDown },
        });

      return {
        success: false,
        componentName: name,
        reason: LIFECYCLE_MANAGER_MESSAGE_SHUTDOWN_IN_PROGRESS,
        code: 'shutdown_in_progress',
      };
    }

    // ALWAYS reject once a logger exit has committed the process to ending, or while a
    // simulated one is still closing the sinks
    if (this.core.loggerExit.isLoggerExitInProgress()) {
      this.core.logger
        .entity(name)
        .warn('Cannot start component: process is exiting');

      return {
        success: false,
        componentName: name,
        reason: LIFECYCLE_MANAGER_MESSAGE_PROCESS_EXITING,
        code: 'shutdown_in_progress',
      };
    }

    return undefined;
  }

  /**
   * Every check a start makes before it may claim the component, none of which runs the
   * component's code. Made twice by an attempt: before it reads the component's
   * dependency list, timeout and abort handler, and again right before it claims - those
   * reads run the component's code, which can start, stop, unregister or shut down
   * re-entrantly, and a start that trusted the first answer ran `start()` twice.
   */
  private checkStartPreconditions(
    name: string,
    flags: StartOptionsSnapshot,
    // On the check before the claim: the instance the attempt read, which must still be
    // the one registered under `name` - it may have been unregistered, or replaced by
    // another, while its code ran.
    expected?: BaseComponent,
  ):
    | ComponentOperationResult
    | { component: BaseComponent; currentState: ComponentState | undefined } {
    const unconditional = this.checkUnconditionalStartRefusals(name);
    if (unconditional !== undefined) {
      return unconditional;
    }

    // Reject during bulk startup (unless allowDuringBulkStartup is enabled)
    if (!flags.allowDuringBulkStartup && this.core.state.isStarting) {
      this.core.logger
        .entity(name)
        .warn('Cannot start component during bulk startup', {
          params: { isStarting: this.core.state.isStarting },
        });

      return {
        success: false,
        componentName: name,
        reason: LIFECYCLE_MANAGER_MESSAGE_BULK_STARTUP_IN_PROGRESS,
        code: 'startup_in_progress',
      };
    }

    // The committed name index also verifies the captured registration's identity.
    const registered = this.core.registry.getComponent(name);
    const component =
      expected === undefined || registered === expected
        ? registered
        : undefined;

    if (!component) {
      return {
        success: false,
        componentName: name,
        // The instance this start read is gone, whatever now holds its name.
        reason:
          expected === undefined
            ? LIFECYCLE_MANAGER_MESSAGE_COMPONENT_NOT_FOUND
            : `Component "${name}" was unregistered or replaced while its start was being prepared`,
        code: 'component_not_found',
      };
    }

    // Check if component is stalled (unless explicitly forced)
    if (!flags.forceStalled && this.core.state.stalledComponents.has(name)) {
      return {
        success: false,
        componentName: name,
        reason: LIFECYCLE_MANAGER_MESSAGE_COMPONENT_STALLED,
        code: 'component_stalled',
        status: this.statusOf(name),
      };
    }

    // Ahead of the dependency checks: a component already running, starting or stopping
    // answers as such, whatever its dependency list says now. Checked after them, a
    // running component whose list had since broken failed instead - and a bulk startup
    // took that for a required failure and rolled back everything else.
    const currentState = this.core.state.componentStates.get(name);
    if (currentState === 'starting') {
      return {
        success: false,
        componentName: name,
        reason: 'Component already starting',
        code: 'component_already_starting',
        status: this.statusOf(name),
      };
    }

    // One `start()` at a time per instance: an earlier call still running - one the
    // manager gave up on at its deadline, or one that reported an unexpected stop from
    // inside `start()` - must settle before the component is started again. It may still
    // be bringing resources up, and a second `start()` beside it cannot know.
    if (this.core.startSettlements.isInstanceStartBlocked(component)) {
      return {
        success: false,
        componentName: name,
        reason: LIFECYCLE_MANAGER_MESSAGE_EARLIER_START_RUNNING,
        code: 'component_already_starting',
        status: this.statusOf(name),
      };
    }

    if (currentState === 'stopping' || currentState === 'force-stopping') {
      return {
        success: false,
        componentName: name,
        reason: `Component is already ${currentState}`,
        code: 'component_already_stopping',
        status: this.statusOf(name),
      };
    }

    // Up only until the manager stops it: `component_already_running` would tell the
    // caller it can be used.
    if (this.isStopDue(name)) {
      return this.stopDueRefusal(name);
    }

    // Check if already running: internal state, as the stop checks read it - the
    // overridable `isComponentRunning()` is caller code, and this runs right before
    // the claim.
    if (this.core.state.runningComponents.has(name)) {
      // Refused as there is nothing to start, but the caller wants it up.
      this.core.leftoverStops.keep(name);
      return {
        success: false,
        componentName: name,
        reason: 'Component already running',
        code: 'component_already_running',
        status: this.statusOf(name),
      };
    }

    return { component, currentState };
  }

  /**
   * The start itself, under `startComponentInternal()`'s net, for every caller of that net.
   * A bulk startup in progress refuses it unless its options allow that
   * (`allowDuringBulkStartup`, which the bulk startup's own loop passes).
   *
   * Reads what the start needs (`prepareStart()`) and claims the component
   * (`claimStart()`), then runs one `StartRun`: `start()` handed its signal
   * (`beginStart()`) and called (`invokeStartHook()`), raced against its deadline
   * (`armStartDeadline()`), then the component marked running (`completeStart()`) or the
   * failure answered (`startFailureResult()`). Every step is synchronous; the race, and
   * the stops a start that came up into a shutdown or a failed signal attach needs, are
   * awaited here, directly.
   */
  private async startComponentAttempt(
    name: string,
    options: StartOptionsInput | undefined,
    bulkStartup: BulkStartDeadline | undefined,
    claim: symbol,
    preReadDependencies: DependencyRead | undefined,
    startupDependencyReads: Map<BaseComponent, DependencyRead> | undefined,
    restartSnapshot: RestartStartSnapshot | undefined,
    onSkipped: (() => void) | undefined,
  ): Promise<ComponentOperationResult> {
    const preparation = this.prepareStart(
      name,
      claim,
      options,
      preReadDependencies,
      startupDependencyReads,
      restartSnapshot,
    );
    if ('success' in preparation) {
      // A start refused because its own reads began a shutdown never called `start()`.
      if (preparation.code === 'shutdown_in_progress') {
        onSkipped?.();
      }
      return preparation;
    }
    // Its reads ran caller code, which can spend what was left of a bulk startup's
    // budget: then `start()` is not called at all, and the startup ends as a timeout
    // that never reached this component, reported skipped as after the claim.
    if (bulkStartup !== undefined && Date.now() >= bulkStartup.deadline) {
      bulkStartup.onTimeout();
      onSkipped?.();
      this.reportStartSkipped(name);
      return {
        success: false,
        componentName: name,
        code: 'component_startup_timeout',
        reason: LIFECYCLE_MANAGER_MESSAGE_START_SKIPPED_PAST_DEADLINE,
      };
    }

    const run = this.claimStart(
      name,
      claim,
      preparation,
      bulkStartup,
      restartSnapshot,
    );
    if ('success' in run) {
      // Refused at the claim because a shutdown began meanwhile: never attempted.
      if (run.code === 'shutdown_in_progress') {
        onSkipped?.();
      }
      return run;
    }

    try {
      // The starting log and event ran caller code too, which can spend what was left
      // of a bulk startup's budget: then `start()` is not called, and the attempt ends
      // as the bulk timeout.
      if (
        bulkStartup !== undefined &&
        (bulkStartup.hasExpired() || Date.now() >= bulkStartup.deadline)
      ) {
        bulkStartup.onTimeout();
        onSkipped?.();
        run.wasStartHookSkipped = true;
        throw this.recordStartupTimeout(run, bulkStartup.budgetMS);
      }
      // The same caller code can begin a shutdown - a `component:starting` listener
      // that calls `stopAllComponents()`, say. Then `start()` is not called either,
      // rather than bringing the component up only for that shutdown to stop it, and
      // the attempt is answered as a start refused during shutdown. Not for a shutdown
      // the component itself requested through its `lifecycle` handle: the pass counts
      // the start as its requester and leaves it to run, as for one `start()` requests.
      // Read from the running pass, so a handle request the latch refused does not count.
      const activePass = this.core.state.activeShutdownPass;
      if (
        activePass !== null &&
        !activePass.requestingComponents.has(run.preparation.component)
      ) {
        if (this.isStartSuperseded(run)) {
          return this.supersededFailureResult(
            run,
            new Error(LIFECYCLE_MANAGER_MESSAGE_SHUTDOWN_IN_PROGRESS),
          );
        }
        run.wasStartHookSkipped = true;
        onSkipped?.();
        return this.recordSkippedStart(run, {
          code: 'shutdown_in_progress',
          reason: LIFECYCLE_MANAGER_MESSAGE_SHUTDOWN_IN_PROGRESS,
        });
      }
      const startAbort = this.beginStart(run);
      const startPromise = this.invokeStartHook(run, startAbort);
      this.spendBulkDeadline(run);

      const delayMS = optionalValidatedTimerDelayMS(run.timeoutMS);
      if (delayMS !== undefined) {
        const timeoutPromise = this.armStartDeadline(
          run,
          startPromise,
          startAbort,
          delayMS,
        );

        try {
          await Promise.race([startPromise, timeoutPromise]);
        } catch (error) {
          // Before the timer fires its error is `undefined`, which a start() may
          // reject with too.
          run.didStartHookFail =
            run.startupTimeoutError === undefined ||
            error !== run.startupTimeoutError;
          throw error;
        }
      } else {
        try {
          await startPromise;
        } catch (error) {
          run.didStartHookFail = true;
          throw error;
        }
      }
      // A shutdown's cue aborted the signal of a start that came up anyway, and the
      // component owns its late-start cleanup: it undoes that start itself, so this is
      // answered as a start that gave up on the cue, never marked running and stopped.
      // Not when `start()` had already settled as the cue landed: the component never
      // saw it, and the start is stopped under the shutdown as any other is. Nor when
      // the component reported an unexpected stop from inside `start()`: that is
      // answered as for any other start.
      const { shutdownReason } = run.abort;
      if (
        run.abort.cause === 'shutdown' &&
        shutdownReason !== undefined &&
        run.preparation.doesOwnLateStartCleanup &&
        !isTakenAsSettledBeforeCue(await run.abort.settledBeforeCue) &&
        !this.hasStoppedUnexpectedlyDuringStart(run.name)
      ) {
        run.didStartHookFail = true;
        throw shutdownReason;
      }
      run.didStartResolve = true;

      // The startup deadline no longer applies once start() has settled.
      clearTimeout(run.timeoutHandle);

      const endedDuringStart = this.answerStartEndedDuringHook(run);
      if (endedDuringStart !== undefined) {
        return endedDuringStart;
      }

      // If shutdown began while start() was in flight, treat the component as
      // running long enough to send it through the normal stop pipeline.
      if (
        this.core.shutdownPass.isShuttingDown ||
        run.shutdownTokenAtStart !== this.core.state.shutdownToken
      ) {
        this.stopsDue.set(name, run.startAttemptToken);
        try {
          const shutdownPass = this.markStartedUnderShutdown(run);
          return await this.stopStartedUnderShutdown(run, shutdownPass);
        } finally {
          this.core.state.componentsAwaitingSignalCheck.delete(name);
          // Left up now, if it still is: for its active dependents, say.
          this.clearStopDue(run);
        }
      }

      // The outer deadline can win before the inner timer fires. A successful
      // start after that snapshot must follow late cleanup, not become running.
      if (
        bulkStartup &&
        (bulkStartup.hasExpired() || Date.now() >= bulkStartup.deadline)
      ) {
        bulkStartup.onTimeout();
        // `start()` settling lifted the instance's block before this saw the deadline:
        // taken back, so nothing starts it again before late cleanup has run.
        this.core.startSettlements.holdInstanceBlock(run.settlement);
        this.monitorLateStart(run, startPromise);
        // The bulk budget, not the component's own timeout, which `start()` beat.
        throw this.recordStartupTimeout(run, run.bulkBudgetMS ?? run.timeoutMS);
      }

      const signalAttachFailure = this.completeStart(run);
      if (signalAttachFailure !== undefined) {
        try {
          return await this.core.signals.rollBackStartForSignalAttach(
            name,
            signalAttachFailure.attachError,
          );
        } finally {
          this.clearStopDue(run);
        }
      }

      const startedResult: ComponentOperationResult = {
        success: true,
        componentName: name,
        status: this.statusOf(name),
      };
      run.detachTrigger = 'completed component startup';
      return startedResult;
    } catch (error) {
      if (run.abort.cause === 'shutdown') {
        run.didFailBeforeCue = (await run.abort.settledBeforeCue) === true;
      }
      return this.startFailureResult(run, error);
    } finally {
      // Ensure we always clean up the timeout handle, even if component.start()
      // rejects (non-timeout failure). Otherwise the deadline can abort the signal of a
      // start that already settled, and the timer handle leaks.
      if (run.timeoutHandle) {
        clearTimeout(run.timeoutHandle);
      }

      if (run.didAutoAttachSignals) {
        this.core.signals.detachSignalsIfIdle(run.detachTrigger);
      } else {
        this.core.signals.runDeferredSignalDetach('component startup');
      }
    }
  }

  /**
   * What a start reads before any check that decides it: its options, each once, then -
   * past the preconditions and a restart's staleness check - the component's own code it
   * needs. A refusal, or the preparation `claimStart()` checks again.
   */
  private prepareStart(
    name: string,
    claim: symbol,
    options: StartOptionsInput | undefined,
    preReadDependencies: DependencyRead | undefined,
    startupDependencyReads: Map<BaseComponent, DependencyRead> | undefined,
    restartSnapshot: RestartStartSnapshot | undefined,
  ): ComponentOperationResult | StartPreparation {
    // Each option read once, before anything else: the checks below run twice, and a
    // caller's getter that answered differently the second time - `forceStalled` true
    // for the stalled check, false where a forced start retires the stalled run's late
    // stop - split the start. A public start's read is deferred to here, so a getter
    // that throws fails under this start's net, as every other early failure does.
    //
    // The refusals that need no option come first, so a start refused anyway reads
    // none: those that depend on no option at all, and, outside a bulk startup (whose
    // refusal depends on `allowDuringBulkStartup`), a public start of a missing component.
    const unconditional = this.checkUnconditionalStartRefusals(name);
    if (unconditional !== undefined) {
      return unconditional;
    }
    if (
      typeof options === 'function' &&
      !this.core.state.isStarting &&
      !this.core.registry.getComponent(name)
    ) {
      return {
        success: false,
        componentName: name,
        reason: LIFECYCLE_MANAGER_MESSAGE_COMPONENT_NOT_FOUND,
        code: 'component_not_found',
      };
    }
    const flags =
      typeof options === 'function'
        ? options()
        : (options ?? DEFAULT_START_OPTIONS);
    // Before the state checks: an option getter that replaced the registration would
    // otherwise have them judge the replacement, and answer with its state.
    const withdrawnByOptions = this.refuseWithdrawnStart(name, claim);
    if (withdrawnByOptions !== undefined) {
      return withdrawnByOptions;
    }

    // A refusal is a result; anything else is the component, clear to proceed.
    const preconditions = this.checkStartPreconditions(
      name,
      flags,
      restartSnapshot?.component,
    );

    if ('success' in preconditions) {
      return preconditions;
    }

    const { component } = preconditions;
    const staleBeforeReads = this.core.restart.refuseStaleRestartSnapshot(
      name,
      restartSnapshot,
    );
    if (staleBeforeReads !== undefined) {
      return staleBeforeReads;
    }
    // Again before any of the component's own code is read: the state checks read the
    // logger's `isFinishingExit`, which can have replaced the registration too, and
    // reading the replacement's settings would answer for it instead.
    const withdrawnBeforeReads = this.refuseWithdrawnStart(name, claim);
    if (withdrawnBeforeReads !== undefined) {
      return withdrawnBeforeReads;
    }

    // Everything of the component's own code this start needs is read first - its
    // dependency list, its non-running dependencies' `isOptional()`, its timeout and
    // abort handler - and every check that decides the start runs after, synchronously,
    // right before the claim. Any of those reads can start, stop, unregister or shut
    // down re-entrantly; a start that checked before them found its component
    // `starting` under a re-entrant start of its own and ran `start()` a second time,
    // and one that approved a dependency before them started on it after it stopped.

    // Its own list read strictly: a broken one fails this start as `missing_dependency`,
    // naming the component, rather than being read as fewer dependencies than it
    // declares. Reported once per registration, as other reads of it are.
    const dependencyGeneration =
      preReadDependencies !== undefined && startupDependencyReads !== undefined
        ? this.core.registryReads.readGeneration(
            startupDependencyReads,
            component,
          )
        : this.core.registryReads.currentGeneration(component);
    const ownDependencies =
      preReadDependencies ??
      this.core.componentMetadata.readDependenciesReported(component, 'start');

    if (
      !('dependencies' in ownDependencies) ||
      ownDependencies.invalidEntry !== undefined
    ) {
      const err = toError(
        'dependencies' in ownDependencies
          ? ownDependencies.invalidEntry
          : ownDependencies.error,
      );

      return {
        success: false,
        componentName: name,
        reason: `Could not read the dependencies declared by "${name}": ${describeError(err)}`,
        code: 'missing_dependency',
        error: err,
        status: this.statusOf(name),
      };
    }

    // Read only where it decides something: a dependency that is not up, and only
    // without the override, which ignores the answer. One that stops after this read
    // has no answer, and `approveDependencies()` holds it to required - the
    // conservative reading. Kept by registration: the same instance can be unregistered
    // and registered again while its optionality is read, so instance identity alone
    // does not keep the answer current.
    const optionalDependencies = new Map<
      string,
      { component: BaseComponent; generation: number | undefined }
    >();

    if (!flags.allowNonRunningDependencies) {
      for (const dependencyName of ownDependencies.dependencies) {
        const dependency = this.core.registry.getComponent(dependencyName);

        if (dependency !== undefined && !this.isDependencyUp(dependencyName)) {
          const generation =
            this.core.registryReads.currentGeneration(dependency);
          if (this.core.componentMetadata.isComponentOptional(dependency)) {
            optionalDependencies.set(dependencyName, {
              component: dependency,
              generation,
            });
          }
        }
      }
    }

    // Read before the component is claimed: it is the component's own property, and a
    // getter that threw between the claim and `startComponentAttempt()`'s `try` skipped
    // that `try`'s cleanup, leaving auto-attached signals attached behind a
    // `component:starting` with no terminal event.
    const componentTimeout =
      restartSnapshot?.timeoutMS ??
      toOperationTimerDelayMS(
        component.startupTimeoutMS,
        `${name}.startupTimeoutMS`,
      );
    // Read here for the same reason, and because the timer callback that uses it runs
    // outside every guard: a getter that threw there was an uncaught exception - fatal
    // to a Node process - and skipped the late-completion monitor as well. Validated
    // like the timeout: anything but a boolean is refused (`invalid_options`).
    const doesOwnLateStartCleanup =
      restartSnapshot?.ownsLateStartCleanup ??
      toOperationFlag(
        component.ownsLateStartCleanup,
        `${name}.ownsLateStartCleanup`,
      );

    return {
      flags,
      component,
      startupDependencyReads,
      ownDependencies,
      dependencyGeneration,
      optionalDependencies,
      componentTimeout,
      doesOwnLateStartCleanup,
    };
  }

  /**
   * A refusal when the start this call published has been withdrawn: it goes with the
   * registration it was made for, so caller code that unregistered the component - and
   * perhaps registered another under its name - while the start was prepared ends it.
   */
  private refuseWithdrawnStart(
    name: string,
    claim: symbol,
  ): ComponentOperationResult | undefined {
    if (this.core.state.startSettlements.has(claim)) {
      return undefined;
    }
    return {
      success: false,
      componentName: name,
      reason: `Component "${name}" was unregistered or replaced while its start was being prepared`,
      code: 'component_not_found',
    };
  }

  /**
   * The checks that decide a start, made again now that its reads are done, and its
   * claim: a refusal, or the `StartRun` once this attempt holds the component as
   * `starting`, has attached signals ahead of it where configured, has announced it,
   * and has issued its attempt token and deadline.
   */
  private claimStart(
    name: string,
    claim: symbol,
    preparation: StartPreparation,
    bulkStartup: BulkStartDeadline | undefined,
    restartSnapshot: RestartStartSnapshot | undefined,
  ): ComponentOperationResult | StartRun {
    const { flags, component, dependencyGeneration, componentTimeout } =
      preparation;

    // From here to the claim, nothing runs the component's code - logging included,
    // since the logger is the caller's too: the warnings wait until the claim is made.
    const recheck = this.checkStartPreconditions(name, flags, component);

    if ('success' in recheck) {
      return recheck;
    }
    const staleBeforeClaim = this.core.restart.refuseStaleRestartSnapshot(
      name,
      restartSnapshot,
    );
    if (staleBeforeClaim !== undefined) {
      return staleBeforeClaim;
    }
    // The same instance may have been unregistered and registered again by one of the
    // component-owned reads in `prepareStart()`. Its old dependency list and optionality
    // answers no longer describe the registration this start would claim.
    if (
      this.core.registryReads.currentGeneration(component) !==
      dependencyGeneration
    ) {
      return {
        success: false,
        componentName: name,
        reason: `Component "${name}" was re-registered while its start was being prepared`,
        code: 'component_not_found',
      };
    }

    const skippedDependencyWarnings = this.approveDependencies(
      name,
      preparation,
    );
    if ('success' in skippedDependencyWarnings) {
      return skippedDependencyWarnings;
    }

    // The component is claimed as `starting` before the attach, not after it: attaching
    // emits `lifecycle-manager:signals-attached` synchronously, and a listener that
    // starts or stops this component from there must find it already starting rather
    // than slip in between. The state it had is put back if the attach fails, which is
    // all a refusal has to release. Tracked so failure cleanup only detaches what this
    // start attempt attached.
    const stateBeforeStart = recheck.currentState;

    // Checked again after the component's own reads, which can replace the registration
    // too and which the rechecks above accept as the component. Nothing runs between here
    // and the claim, and once claimed `starting` the component cannot be unregistered.
    const withdrawnBeforeClaim = this.refuseWithdrawnStart(name, claim);
    if (withdrawnBeforeClaim !== undefined) {
      return withdrawnBeforeClaim;
    }

    this.core.claims.take(name, 'starting', claim);
    // The previous run's handler is still keyed to its token, which this attempt only
    // replaces after the logs and listeners below run caller code. A reporter kept from
    // that run and called there would otherwise end this start as its unexpected stop.
    this.core.unexpectedStops.clearUnexpectedStopHandler(component, 'start');

    for (const warning of skippedDependencyWarnings) {
      this.core.logger.entity(name).warn(warning);
    }

    const shutdownTokenBeforeAttach = this.core.state.shutdownToken;
    const componentSignalAttach = this.core.config.attachSignalsBeforeStartup
      ? this.core.signals.autoAttachSignals('component startup')
      : null;

    if (componentSignalAttach?.outcome === 'failed') {
      this.restoreStateBeforeClaim(name, stateBeforeStart);

      return {
        success: false,
        componentName: name,
        reason: `Could not attach process signals: ${describeError(componentSignalAttach.error)}`,
        code: 'signal_attach_failed',
        error: componentSignalAttach.error,
      };
    }

    const didAutoAttachSignalsForComponentStartup =
      componentSignalAttach?.outcome === 'attached';

    // A `signals-attached` listener that started a shutdown: refused as any start that
    // arrives during a shutdown is, rather than adopting that pass's token as this
    // start's baseline and starting the component underneath it.
    if (
      this.core.shutdownPass.isShuttingDown ||
      this.core.state.shutdownToken !== shutdownTokenBeforeAttach
    ) {
      this.restoreStateBeforeClaim(name, stateBeforeStart);

      if (didAutoAttachSignalsForComponentStartup) {
        this.core.signals.detachSignalsIfIdle('refused component startup');
      }

      return {
        success: false,
        componentName: name,
        reason: LIFECYCLE_MANAGER_MESSAGE_SHUTDOWN_IN_PROGRESS,
        code: 'shutdown_in_progress',
      };
    }

    // A throw from here on is the start net's to answer: it puts the claimed state back
    // and runs any detach deferred meanwhile. The detach this attach calls for is one -
    // deferred behind the claim - so the handlers it attached do not outlive the attempt.
    try {
      // The unexpected-stop record from the previous run is cleared once the attach checks
      // are past: that flag describes a stop that already happened, and a start that
      // reads it later would take an old failure for a new one.
      this.core.state.componentUnexpectedStopHadError.delete(name);
      const shutdownTokenAtStart = shutdownTokenBeforeAttach;
      this.core.logger.entity(name).info('Starting component');

      // Taken before the starting log and event, not after: a listener there that calls
      // `stopAllComponents()` starts a pass this start must notice, so the component is
      // sent through the stop pipeline once `start()` settles rather than coming up after
      // the shutdown.
      this.core.lifecycleEvents.componentStarting(name);
      this.announcedStarts.add(claim);

      const remainingBudget =
        bulkStartup === undefined
          ? undefined
          : Math.max(1, bulkStartup.deadline - Date.now());
      const useBulkDeadline =
        remainingBudget !== undefined &&
        (componentTimeout === 0 || remainingBudget <= componentTimeout);
      const timeoutMS = useBulkDeadline ? remainingBudget : componentTimeout;
      const startAttemptToken = ulid();
      this.core.state.componentStartAttemptTokens.set(name, startAttemptToken);
      const settlement = this.core.startSettlements.recordStartAttempt(
        name,
        claim,
        component,
        startAttemptToken,
      );
      // Published by `startComponentInternal()` before this attempt began, and withdrawn
      // only once it settles or by a removal of its registration - which the rechecks
      // above refused, and which refuses a component claimed `starting`, with nothing
      // awaited since the claim. A gap here is a broken invariant, not a state to run on.
      if (settlement === undefined) {
        throw new Error(
          `Start settlement for "${name}" was withdrawn before its attempt was recorded`,
        );
      }

      return new StartRun(
        name,
        claim,
        preparation,
        bulkStartup,
        stateBeforeStart === 'stalled',
        didAutoAttachSignalsForComponentStartup,
        shutdownTokenAtStart,
        timeoutMS,
        useBulkDeadline,
        bulkStartup?.budgetMS,
        startAttemptToken,
        settlement,
      );
    } catch (error) {
      if (didAutoAttachSignalsForComponentStartup) {
        // Reported on its own: the crash being rethrown is what the start answers.
        try {
          this.core.signals.detachSignalsIfIdle('crashed component startup');
        } catch (detachError) {
          reportCallbackError(
            'lifecycle-manager crashed start signal detach',
            detachError,
          );
        }
      }
      throw error;
    }
  }

  /**
   * Each of the start's dependencies, checked against what `prepareStart()` read of it: a
   * refusal for one missing, or not up and neither overridden nor optional by a read of
   * its current registration; otherwise the warnings for the ones it starts without.
   */
  private approveDependencies(
    name: string,
    preparation: StartPreparation,
  ): ComponentOperationResult | string[] {
    const { flags, ownDependencies, optionalDependencies } = preparation;
    const skippedDependencyWarnings: string[] = [];

    for (const dependencyName of ownDependencies.dependencies) {
      const dependency = this.core.registry.getComponent(dependencyName);

      if (dependency === undefined) {
        return {
          success: false,
          componentName: name,
          reason: `Missing dependency "${dependencyName}"`,
          code: 'missing_dependency',
          status: this.statusOf(name),
        };
      }

      if (this.isDependencyUp(dependencyName)) {
        continue;
      }

      if (flags.allowNonRunningDependencies) {
        // Explicit override - allow skipping both optional and required dependencies
        skippedDependencyWarnings.push(
          `Starting with non-running dependency "${dependencyName}" (allowNonRunningDependencies=true)`,
        );
        continue;
      }

      const optionalDependency = optionalDependencies.get(dependencyName);
      if (
        optionalDependency?.component === dependency &&
        optionalDependency.generation ===
          this.core.registryReads.currentGeneration(dependency)
      ) {
        // Optional dependencies never block startup
        skippedDependencyWarnings.push(
          `Starting with non-running optional dependency "${dependencyName}"`,
        );
        continue;
      }

      return {
        success: false,
        componentName: name,
        reason: `Dependency "${dependencyName}" is not running`,
        code: 'dependency_not_running',
        status: this.statusOf(name),
      };
    }

    return skippedDependencyWarnings;
  }

  /** Release a claim refused at the signal attach: the state it had goes back. */
  private restoreStateBeforeClaim(
    name: string,
    stateBeforeStart: ComponentState | undefined,
  ): void {
    this.restoreComponentState(name, stateBeforeStart);
    // The claim held `starting`, so a detach requested by caller code that ran under
    // it - the warnings, the attach's own log and listeners, removing the last running
    // or stalled component - waited on this attempt, as the crash path's does.
    this.core.signals.runDeferredSignalDetach('component startup');
  }

  /**
   * The run's start, up to the hook: its unexpected-stop handler installed, its read
   * recorded for the bulk startup it belongs to, and the abort controller whose signal
   * `start()` is handed, which the settlement's `interruptStart()` aborts as a
   * shutdown's cue.
   */
  private beginStart(run: StartRun): AbortController {
    const { name, preparation, settlement, abort } = run;
    const { component, startupDependencyReads } = preparation;

    // Called inside `startComponentAttempt()`'s `try`, so a failure here is a failed
    // start like any other - reported with `component:start-failed`, and its
    // auto-attached signals detached.
    observeVoidHookResult(
      component._setUnexpectedStopHandler(
        this.core.unexpectedStops.createUnexpectedStopHandler(
          name,
          run.startAttemptToken,
        ),
      ),
      `lifecycle-manager start ${name} _setUnexpectedStopHandler`,
    );

    // All refusal points and the overridable handler setup are past. Only now
    // record this accepted start, with its registration generation; failed attach
    // or shutdown checks must not change the pass's dependency facts.
    if (
      startupDependencyReads ===
        this.core.state.activeBulkStartup?.dependencyReads &&
      startupDependencyReads !== undefined
    ) {
      this.core.registryReads.recordRead(
        startupDependencyReads,
        component,
        preparation.ownDependencies,
        preparation.dependencyGeneration,
      );
    }
    // One controller per attempt, its signal handed to `start()`. Aborted only while
    // this attempt's `start()` is still pending: by the timer `armStartDeadline()` arms,
    // by a `start()` whose promise could not be observed (`recoverStartObservation()`),
    // or as a shutdown's cue (`interruptStart()` below) - never because `start()`
    // settled, either way. Guarded
    // before `start()` sees it, so a listener the component adds cannot throw out of
    // that abort.
    const startAbort = createHookAbortController(name, 'start');
    settlement.startAbort = abort;
    settlement.interruptStart = (reason): boolean => {
      if (
        abort.cause !== undefined ||
        (!settlement.rawStartPending &&
          !this.core.state.runningStarts.has(settlement))
      ) {
        return false;
      }
      // Probed before the abort: an abort listener that settles `start()` is a start
      // that saw the cue.
      abort.settledBeforeCue = probeSettledBeforeCue(run);
      abort.cause = 'shutdown';
      abort.shutdownReason = reason;
      // A `start()` that returned something other than a thenable - a primitive, or an
      // object the adoption found no thenable - finished as it returned: its signal is
      // not aborted after the fact, where a listener it left would run cleanup beside
      // the stop that follows. It is answered as settled before the cue all the same,
      // but reported as not aborted, so nothing logs an abort.
      if (
        run.rawStart !== START_NOT_RETURNED &&
        (!isObjectLike(run.rawStart) || run.isRawStartPlainValue)
      ) {
        return false;
      }
      abortHookSignal(startAbort, reason, name, 'start');
      return true;
    };

    return startAbort;
  }

  /**
   * Call `start()` with the run's signal and adopt what it returns, its raw start marked
   * settled once that settles. A start whose promise cannot be observed is handed to
   * late-start recovery (`recoverStartObservation()`) and fails. Then the cue of a
   * shutdown pass this start missed is queued for it (`queueMissedShutdownCue()`).
   */
  private invokeStartHook(
    run: StartRun,
    startAbort: AbortController,
  ): Promise<unknown> {
    const { claim, settlement } = run;
    const { component } = run.preparation;

    // Adopted, not raced as it is: a native promise carrying its own no-op `then`
    // never settled the race, and its rejection went unhandled. See `adoptPromise()`.
    let startPromise: Promise<unknown>;
    // Read before `start()` runs: a shutdown it requests itself is left to it (see
    // `interruptPendingStarts()`), so only a pass already running by then counts in
    // `queueMissedShutdownCue()`.
    const startAbortRequest = this.core.state.pendingStartAbortRequest;
    const shutdownTokenBeforeStartHook = this.core.state.shutdownToken;
    this.core.state.invokingStarts.add(settlement);
    // A `start` getter that throws has not run `start()`: it is a crash of this
    // attempt (`operation_crashed`, reported), not a failed hook (`error`).
    let didReadStartHook = false;
    let didRawStartObservationFail = false;
    try {
      settlement.rawStartPending = true;
      this.core.startSettlements.addRunningStart(settlement);
      const startHook: unknown = readComponentSetting(
        Reflect.get(component, 'start'),
      );
      didReadStartHook = true;
      const rawStart = Reflect.apply(
        startHook as (signal: AbortSignal) => void | Promise<void>,
        component,
        [startAbort.signal],
      );
      run.rawStart = rawStart;
      let adoptionFailure: { error: unknown } | undefined;
      // Marked settled by the reaction that settles the adopted promise, before
      // `startComponentAttempt()`'s race or any late-cleanup observer hears of it.
      startPromise = adoptPromise(rawStart, {
        onObservationFailure: (error) => {
          adoptionFailure = { error };
        },
        onNativeObservation: (): void => {
          run.isRawStartObservedNatively = true;
        },
        onPlainValue: (): void => {
          run.isRawStartPlainValue = true;
        },
        onFollowedThen: (then): void => {
          run.rawStartFollowedThen = { then };
        },
        onSettled: (didFulfill): void =>
          this.core.startSettlements.markRawStartSettled(
            settlement,
            claim,
            didFulfill,
          ),
      });
      if (adoptionFailure) {
        observeRejection(startPromise, noop);
        didRawStartObservationFail = true;
        this.recoverStartObservation(
          run,
          settlement,
          startAbort,
          rawStart,
          adoptionFailure.error,
        );
        throw adoptionFailure.error;
      }
      // Later setup can fail before it installs the deadline wait.
      observeRejection(startPromise, noop);
    } catch (error) {
      if (!didRawStartObservationFail) {
        settlement.settleRawStart(false);
      }
      run.didStartHookFail = didReadStartHook;
      throw error;
    } finally {
      this.core.state.invokingStarts.delete(settlement);
    }

    this.queueMissedShutdownCue(
      run,
      startAbortRequest,
      shutdownTokenBeforeStartHook,
    );

    return startPromise;
  }

  /**
   * A `start()` whose promise could not be observed: handed to late-start recovery through
   * a manager-owned promise - unless the component owns its late-start cleanup - the wait
   * on it abandoned and its signal aborted. The caller then fails the start with the
   * observation failure.
   */
  private recoverStartObservation(
    run: StartRun,
    settlement: StartSettlement,
    startAbort: AbortController,
    rawStart: unknown,
    observationError: unknown,
  ): void {
    const { name, claim } = run;

    // Failing to observe start() does not mean it settled. Keep ownership of
    // its resources and dependencies, and retry attachment once through a
    // manager-owned promise. A permanently broken constructor/species may
    // refuse this too; then ownership must remain pending rather than falsely
    // announcing that the still-running hook finished.
    settlement.didFailRawStartObservation = true;
    const recoveryStart = new Promise<void>((resolve, reject) => {
      try {
        attachIntrinsicReactions(
          rawStart as object,
          () => {
            this.core.startSettlements.markRawStartSettled(
              settlement,
              claim,
              true,
            );
            resolve();
          },
          (reason) => {
            this.core.startSettlements.markRawStartSettled(
              settlement,
              claim,
              false,
            );
            // Preserve the raw hook's arbitrary rejection value.
            // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
            reject(reason);
          },
        );
      } catch {
        // The public result carries the original observation failure.
      }
    });
    // A component that owns its late-start cleanup undoes a late success itself, as for
    // every other start whose signal the manager aborts.
    if (!run.preparation.doesOwnLateStartCleanup) {
      this.core.lateStartRecovery.monitorLateStartupCompletion(
        name,
        recoveryStart,
        run.startAttemptToken,
        claim,
        run.wasForcedFromStall,
        this.supersededCheck(run),
        this.sameRegistrationCheck(run),
        'observation-failed',
      );
    }
    settlement.abandon();
    // The manager has stopped waiting, just as on timeout. Notify the hook
    // even when a broken constructor prevented arming the startup race. Its cause
    // is recorded first, so a shutdown pass cannot take this abort for its own cue.
    run.abort.cause ??= 'observation-failed';
    abortHookSignal(
      startAbort,
      new ComponentStartObservationError(
        { componentName: name },
        observationError,
      ),
      name,
      'start',
    );
    observeFailureAfterTimeout(
      this.core.logger,
      recoveryStart,
      name,
      'start() failed after its observation failed',
    );
  }

  /**
   * Deliver the cue of a shutdown pass that began while this start ran caller code before
   * its hook, and so could not interrupt it then.
   */
  private queueMissedShutdownCue(
    run: StartRun,
    startAbortRequest: LifecycleManagerState['pendingStartAbortRequest'],
    shutdownTokenBeforeStartHook: string,
  ): void {
    const { settlement } = run;

    // A pass with `abortPendingStarts` that began after the claim - from caller code
    // this attempt ran since: the warnings, the starting log or event, the
    // unexpected-stop handler - found no `interruptStart()` here yet and skipped this
    // start, then waited on it. Its cue is delivered now that `start()` has the signal,
    // unless its own lifecycle handle requested the pass. A starting listener can
    // use that handle before the hook runs; it still counts as a requesting start.
    //
    // A microtask later, queued after the `markRawStartSettled` reaction
    // `invokeStartHook()` attached: a `start()` that settled synchronously has cleared
    // `rawStartPending` by then, and a settled start is not aborted.
    if (
      startAbortRequest !== undefined &&
      startAbortRequest.shutdownToken === shutdownTokenBeforeStartHook &&
      run.shutdownTokenAtStart !== shutdownTokenBeforeStartHook &&
      !startAbortRequest.requestingStarts.has(settlement)
    ) {
      const deliverShutdownCue = (): void => {
        try {
          this.core.startSettlements.deliverShutdownCue(
            settlement,
            startAbortRequest.method,
          );
        } catch (error) {
          // Nothing above this microtask would catch it.
          reportCallbackError('lifecycle-manager start shutdown cue', error);
        }
      };
      queueMicrotaskSafely(deliverShutdownCue);
    }
  }

  /**
   * A bulk startup's deadline is a point in time, so `start()`'s synchronous part spends
   * it: once that returns, the run's deadline is what the bulk budget has left, when that
   * is now the nearer of the two. A component's own `startupTimeoutMS` counts from here.
   */
  private spendBulkDeadline(run: StartRun): void {
    const { bulkStartup } = run;
    if (bulkStartup === undefined) {
      return;
    }
    const remainingMS = Math.max(1, bulkStartup.deadline - Date.now());
    if (run.useBulkDeadline || remainingMS <= run.timeoutMS) {
      run.timeoutMS = remainingMS;
      run.useBulkDeadline = true;
    }
  }

  /**
   * The run's deadline, as a promise that only rejects: its timer records the timeout,
   * hands a start nothing else will own to late cleanup, and aborts `start()`'s signal.
   */
  private armStartDeadline(
    run: StartRun,
    startPromise: Promise<unknown>,
    startAbort: AbortController,
    delayMS: number,
  ): Promise<never> {
    const { name, bulkStartup, settlement } = run;

    return new Promise<never>((_, reject) => {
      run.timeoutHandle = setTimeout(() => {
        // Settle before notifications: user callbacks cannot swallow the deadline.
        const timeoutError = this.recordStartupTimeout(
          run,
          run.useBulkDeadline
            ? (run.bulkBudgetMS ?? run.timeoutMS)
            : run.timeoutMS,
        );
        reject(timeoutError);
        // Recorded before any caller code below runs: a shutdown a sink starts
        // with `abortPendingStarts` must find this start already timed out, not
        // abort it as interrupted. A shutdown that aborted it first keeps its cause.
        run.abort.cause ??= 'timeout';
        // This attempt must settle, but its old deadline must not abort or
        // announce a timeout for a newer run of the same component. Its own
        // signal is still aborted: that is this attempt's alone, and nothing
        // waits on this `start()` any more.
        if (this.isStartSuperseded(run)) {
          observeFailureAfterTimeout(
            this.core.logger,
            startPromise,
            name,
            'Superseded start() failed after its deadline',
          );
          // Its `start()` may still come up after the newer attempt failed, leaving
          // what it brought up owned by nothing. Recovery decides then: it stops the
          // component under that attempt's token, waits for one still in flight, or
          // leaves it to one that came up or to a replacement.
          if (!run.preparation.doesOwnLateStartCleanup) {
            this.monitorLateStart(run, startPromise);
          }
          // Abandoned all the same: a shutdown pass joining this superseded start
          // (`abortPendingStarts`) stops waiting on it, as on any abandoned start.
          settlement.abandon();
          abortHookSignal(startAbort, timeoutError, name, 'start');
          return;
        }
        if (run.useBulkDeadline) {
          bulkStartup?.onTimeout();
        }
        // A component that owns its late-start cleanup undoes a late success of a
        // start whose signal aborted itself - its own deadline or a bulk one.
        if (!run.preparation.doesOwnLateStartCleanup) {
          this.monitorLateStart(run, startPromise);
        }
        // Given up on either way. Only this timer path abandons an unresolved start:
        // the other monitor call handles an already fulfilled start and must join
        // cleanup.
        settlement.abandon();
        // After the bookkeeping above, so abort listeners (the component's code)
        // find the abandonment and any late cleanup already arranged. Aborted
        // even when those sinks superseded the attempt: the signal is only this
        // attempt's. A shutdown that already aborted it keeps its reason;
        // aborting again does nothing.
        abortHookSignal(startAbort, timeoutError, name, 'start');

        observeFailureAfterTimeout(
          this.core.logger,
          startPromise,
          name,
          'start() failed after it had already timed out',
        );
      }, delayMS);
    });
  }

  /**
   * Both ways a deadline can win - this attempt's timer, and a bulk deadline found
   * expired once `start()` resolved - answer with the same timeout error, carrying the
   * winning deadline's `timeoutMS`, and hand the still-unowned start to the same late
   * cleanup.
   */
  private recordStartupTimeout(
    run: StartRun,
    timeoutMS: number,
  ): ComponentStartTimeoutError {
    run.startupTimeoutMS = timeoutMS;
    run.startupTimeoutError = new ComponentStartTimeoutError({
      componentName: run.name,
      timeoutMS,
    });
    return run.startupTimeoutError;
  }

  /**
   * Hand the run's start to late cleanup, for a deadline that won (see
   * `recordStartupTimeout()`).
   */
  private monitorLateStart(
    run: StartRun,
    startPromise: Promise<unknown>,
  ): void {
    this.core.lateStartRecovery.monitorLateStartupCompletion(
      run.name,
      startPromise,
      run.startAttemptToken,
      run.claim,
      run.wasForcedFromStall,
      this.supersededCheck(run),
      this.sameRegistrationCheck(run),
      'timeout',
      run.settlement,
    );
  }

  /**
   * Another attempt or registration owns the name now: the component reported an
   * unexpected stop and a listener started it again, or it was replaced or
   * unregistered after stopping. Asked at each boundary caller code may have crossed.
   */
  private isStartSuperseded(run: StartRun): boolean {
    return this.isAttemptSuperseded(
      run.name,
      run.preparation.component,
      run.startAttemptToken,
    );
  }

  /**
   * `isStartSuperseded()` for late-start recovery, which can stay pending for as long as
   * `start()` does: it holds the name, component and token, not the whole run.
   */
  private supersededCheck(run: StartRun): () => boolean {
    const { name, startAttemptToken } = run;
    const { component } = run.preparation;
    return () => this.isAttemptSuperseded(name, component, startAttemptToken);
  }

  /** The predicate both of the above share. */
  private isAttemptSuperseded(
    name: string,
    component: BaseComponent,
    startAttemptToken: string,
  ): boolean {
    return !this.core.startSettlements.isCurrentStartAttempt(
      name,
      component,
      startAttemptToken,
    );
  }

  /**
   * The component's status for a result or an event, through the overridable
   * `getComponentStatus()`, guarded (`readComponentStatus()`).
   */
  private statusOf(name: string): ComponentStatus | undefined {
    return readComponentStatus(
      this.core,
      name,
      'lifecycle-manager component start',
    );
  }

  /**
   * Whether the registration the run started is still the one under its name: the same
   * instance, not unregistered and registered again since. For late-start recovery,
   * which may clean up under a newer attempt of that registration.
   */
  private sameRegistrationCheck(run: StartRun): () => boolean {
    const { name } = run;
    const { component, dependencyGeneration } = run.preparation;
    return () =>
      this.core.registry.getComponent(name) === component &&
      this.core.registryReads.currentGeneration(component) ===
        dependencyGeneration;
  }

  /**
   * Names what superseded the attempt rather than always claiming a restart: a
   * replacement or an unregistration is not one.
   */
  private supersededReason(run: StartRun): string {
    const current = this.core.registry.getComponent(run.name);
    return current === undefined
      ? 'Component stopped unexpectedly during startup and was unregistered'
      : current !== run.preparation.component
        ? 'Component stopped unexpectedly during startup and was replaced'
        : 'Component stopped unexpectedly during startup and was started again';
  }

  /**
   * A start that resolved but ended while `start()` ran: superseded, or stopped
   * unexpectedly from inside it. `undefined` when it is still this attempt's to finish.
   */
  private answerStartEndedDuringHook(
    run: StartRun,
  ): ComponentOperationResult | undefined {
    const { name } = run;

    // Superseded while `start()` ran: the component reported an unexpected stop from
    // inside it, and a `component:unexpected-stop` listener started it again. That
    // newer attempt owns the state now, whether it worked or not, so this one must not
    // mark the component running over it - nor clear the unexpected-stop handler it
    // installed.
    if (this.isStartSuperseded(run)) {
      // What this start brought up is owned by the newer attempt only if that attempt
      // came up. Recovery decides, as for a replaced start that came up after its
      // deadline: it stops the component under a newer attempt that ended with it
      // down, and leaves one that came up, or a replacement, alone.
      if (!run.preparation.doesOwnLateStartCleanup) {
        this.core.lateStartRecovery.monitorLateStartupCompletion(
          name,
          Promise.resolve(undefined),
          run.startAttemptToken,
          run.claim,
          run.wasForcedFromStall,
          this.supersededCheck(run),
          this.sameRegistrationCheck(run),
          'superseded',
          run.settlement,
        );
      }
      return {
        success: false,
        componentName: name,
        reason: this.supersededReason(run),
        code: 'component_unexpected_stop',
        status: this.statusOf(name),
      };
    }

    // A component can self-report an unexpected stop from inside start()
    // before the manager has promoted it to running. If that happened, do
    // not fall through into the normal success path and resurrect it. Still this
    // attempt's: the check above returned otherwise, and no caller code ran since.
    if (this.hasStoppedUnexpectedlyDuringStart(name)) {
      this.core.unexpectedStops.clearUnexpectedStopHandler(
        run.preparation.component,
        'start',
      );
      const error =
        this.core.state.componentErrors.get(name) ??
        new Error(`Component "${name}" stopped unexpectedly during startup`);

      return {
        success: false,
        componentName: name,
        // Guarded: `error` came from the component's own `reportUnexpectedStop`, and
        // `toError` returns an `Error` unchanged, so `message` is whatever accessor the
        // component put there. An unguarded read threw out of the `try` of
        // `startComponentAttempt()` and then again out of its `catch`, so
        // `startComponent` rejected instead of returning this
        // `component_unexpected_stop` result.
        reason: describeError(error),
        code: 'component_unexpected_stop',
        error,
        status: this.statusOf(name),
      };
    }

    return undefined;
  }

  /**
   * The automatic stop of a start that finished after shutdown began, once
   * `markStartedUnderShutdown()` marked it running: not beside another `start()` call of
   * this instance still running, which leaves it up for the pass. A stop that fails
   * leaves it up or stalled, and its signal check runs then.
   */
  private async stopStartedUnderShutdown(
    run: StartRun,
    shutdownPass: ShutdownPass | null,
  ): Promise<ComponentOperationResult> {
    const { name } = run;
    // Not stopped beside another `start()` call of this instance still running:
    // left up for the pass, which reports it, when one still is.
    if (await this.awaitOtherRunningStarts(run, shutdownPass)) {
      return this.shutdownDuringStartResult(run, shutdownPass, undefined);
    }

    // A stop that fails here - an invalid shutdown timeout, say - leaves the
    // component up with no start owning it, so the result says so rather than
    // answer only that shutdown began. Not when the `started` listeners or the log
    // in `markStartedUnderShutdown()` already took it down - an unexpected stop it
    // reported there - or began stopping it: there is nothing left to stop, or that
    // stop owns it, and stopping it again only failed as not running or already
    // stopping.
    const stopResult = this.core.registry.isComponentUp(name)
      ? await this.core.componentStop.stopComponentAutomatically(name)
      : undefined;
    // A stop that failed leaves it up or stalled, still the manager's to stop: it
    // attaches signals by the rule a finished start follows, so a shutdown signal
    // can retry it, as a late start's cleanup does.
    // Or no stop at all because a `started` listener already left it stalled.
    if (
      stopResult?.success !== true &&
      this.core.registry.getComponent(name) === run.preparation.component &&
      (this.core.registry.isComponentUp(name) ||
        this.core.state.stalledComponents.has(name))
    ) {
      const attachError = this.attachSignalsForComponentUp(name);
      if (attachError !== undefined) {
        reportCallbackError(
          'lifecycle-manager signal attach for a start interrupted by shutdown',
          attachError,
        );
      }
    }

    return this.shutdownDuringStartResult(run, shutdownPass, stopResult);
  }

  private clearStopDue(run: StartRun): void {
    if (this.stopsDue.get(run.name) === run.startAttemptToken) {
      this.stopsDue.delete(run.name);
    }
  }

  /**
   * A start that resolved after a shutdown began, marked running and announced as
   * started so the attempt can send it through the stop pipeline. Answers the shutdown
   * pass the stop is for.
   */
  private markStartedUnderShutdown(run: StartRun): ShutdownPass | null {
    const { name } = run;

    this.core.dispatcher.withTransition(() => {
      this.core.state.componentErrors.set(name, null);
      // A new run, as on the success path (`completeStart()`): a forced start retires
      // the old stall and its stop token before this stop takes the component over.
      this.markStartRunning(name, run.preparation.flags.forceStalled);
      // Its signal check runs once its automatic stop has answered: another start
      // interrupted alongside it must not take it for a component already up, which
      // has attached signals, and skip its own check (see `isAnotherComponentUp()`).
      this.core.state.componentsAwaitingSignalCheck.add(name);
      // Announced as started, as `completeStart()` announces a component before a
      // failed signal attach rolls it back: observers see an ordinary start followed by
      // a stop. Without it, `component:stopping` / `component:stopped` arrived for
      // a component whose `component:starting` never ended in `started`.
      this.core.lifecycleEvents.componentStarted(name, this.statusOf(name));
    });
    run.detachTrigger = 'interrupted component startup';
    // The pass this stop is for, read before the log below runs caller code.
    const shutdownPass = this.core.state.activeShutdownPass;
    this.core.logger
      .entity(name)
      .warn(
        'Component finished starting after shutdown began, stopping immediately',
      );

    return shutdownPass;
  }

  /**
   * The rule every shutdown keeps, for a start that came up under one: its component is
   * not stopped while another `start()` call of the same instance is still running - one
   * a newer attempt replaced, or one the manager gave up on. Each is waited for within
   * the pass's deadline, except one the manager gave up on, unless the pass waits for
   * abandoned starts; with `allowStopWithPendingStarts`, none is, as the pass waits for
   * none, and a start that requested the pass through its own handle is not either.
   * Whether one is still running, so the component is left up for the pass to report.
   */
  private async awaitOtherRunningStarts(
    run: StartRun,
    pass: ShutdownPass | null,
  ): Promise<boolean> {
    if (pass === null) {
      // The pass has already answered - its deadline passed, say - so nobody waits on
      // this start. Not stopped beside an older `start()` still running: left up, and
      // stopped once those have settled, unless something else owns it by then.
      return this.deferStopUntilOtherStartsSettle(run);
    }
    if (pass.options.allowStopWithPendingStarts) {
      return false;
    }
    // Read from the name's index: the one-start guard keeps an instance under one name.
    const otherRunningStarts = (): StartSettlement[] =>
      [...(this.core.state.runningStartsByName.get(run.name) ?? [])].filter(
        (settlement) =>
          settlement !== run.settlement &&
          settlement.component === run.preparation.component &&
          !pass.requestingStarts.has(settlement),
      );
    const shouldWaitForAbandonedStarts = pass.options.waitForAbandonedStarts;
    for (const settlement of otherRunningStarts()) {
      if (!shouldWaitForAbandonedStarts && isGivenUp(settlement)) {
        continue;
      }
      await Promise.race([
        settlement.rawStartSettled,
        ...(shouldWaitForAbandonedStarts ? [] : [settlement.abandoned]),
        ...(pass.deadline === undefined ? [] : [pass.deadline]),
      ]);
    }
    return otherRunningStarts().length > 0;
  }

  /**
   * For a start that came up under a shutdown that has already answered: when another
   * `start()` of the same instance is still running, the stop runs once every such call
   * has settled, if the component is still up under this attempt's token. Whether one
   * was still running, so the caller leaves the component up for now.
   */
  private deferStopUntilOtherStartsSettle(run: StartRun): boolean {
    const { name } = run;
    const { component } = run.preparation;
    if (
      this.core.startSettlements.runningStartCallOf(name, component) ===
      undefined
    ) {
      return false;
    }
    const token = run.startAttemptToken;
    const deferredStop = (async (): Promise<void> => {
      let earlier = this.core.startSettlements.runningStartCallOf(
        name,
        component,
      );
      while (earlier !== undefined) {
        await earlier.rawStartSettled;
        earlier = this.core.startSettlements.runningStartCallOf(
          name,
          component,
        );
      }
      if (
        this.core.state.componentStartAttemptTokens.get(name) === token &&
        this.core.registry.getComponent(name) === component &&
        this.core.registry.isComponentUp(name)
      ) {
        this.stopsDue.set(name, token);
        try {
          await this.core.componentStop.stopComponentAutomatically(name);
        } finally {
          this.clearStopDue(run);
        }
      }
    })();
    observeRejection(deferredStop, (error: unknown) => {
      reportCallbackError(
        'lifecycle-manager deferred stop after shutdown',
        error,
      );
    });
    return true;
  }

  /** Answer a start that came up after a shutdown began, once it was stopped again. */
  private shutdownDuringStartResult(
    run: StartRun,
    shutdownPass: ShutdownPass | null,
    stopResult: ComponentOperationResult | undefined,
  ): ComponentOperationResult {
    const { name } = run;

    // A refusal is the pass's to report, as one its own stop met would be: the
    // component is left up either way, whichever path reached its stop first. It is
    // recorded on the pass that cued the stop and on the one active as it settles, if
    // another has begun since, as that one may be waiting on other work.
    const passes = new Set<ShutdownPass>();
    for (const pass of [shutdownPass, this.core.state.activeShutdownPass]) {
      if (pass !== null) {
        passes.add(pass);
      }
    }
    for (const pass of passes) {
      if (
        stopResult?.code === 'invalid_options' &&
        !pass.invalidOptionsRefusals.has(name)
      ) {
        pass.invalidOptionsRefusals.set(name, stopResult.error);
      }
      // Left up for its active dependents is no failed stop: the pass stops it itself
      // once they are done.
      if (stopResult?.code === 'has_running_dependents') {
        pass.keptForDependents.add(name);
      } else if (isFailedStop(stopResult)) {
        pass.failedStops.add(name);
      }
    }
    const shutdownReason = 'Shutdown triggered during component startup';

    return {
      success: false,
      componentName: name,
      reason:
        stopResult === undefined || stopResult.success
          ? shutdownReason
          : stopResult.code === 'has_running_dependents'
            ? `${shutdownReason}; left running until its active dependents are stopped`
            : `${shutdownReason}; stopping it again failed: ${stopResult.reason ?? 'unknown reason'}`,
      code: 'shutdown_in_progress',
      error: stopResult?.error,
      status: this.statusOf(name),
    };
  }

  /**
   * Mark a resolved start running, attach signals for the first component up where
   * configured, and announce it. Answers `{ attachError }` when that attach failed,
   * which the attempt rolls back, and `undefined` when the start is complete.
   */
  private completeStart(run: StartRun): { attachError: Error } | undefined {
    const { name } = run;
    let attachError: Error | undefined;

    this.core.dispatcher.withTransition(() => {
      // Update state. The previous run's error goes with it: `lastError` on a component
      // that is running again described a run that is over, and a reader taking it for
      // the current one - a health dashboard, a restart policy - was told the restart
      // had not worked. A clean late stop already clears it for the same reason.
      this.core.state.componentErrors.set(name, null);
      // A successful forceStalled start creates a new run. Any late stop
      // promise from the previous stalled run must no longer own state.
      this.markStartRunning(name, run.preparation.flags.forceStalled);

      this.core.logger.entity(name).success('Component started');
      const status = this.statusOf(name);
      this.core.lifecycleEvents.componentStarted(name, status);

      // Before the queued `started` event reaches its listeners, so none is told that a
      // component about to be stopped again can be used. The event still goes out:
      // observers see an ordinary start followed by a stop. `signals-attached` is a
      // control event, delivered at once, so its listeners run ahead of `started`'s.
      attachError = this.attachSignalsForFirstComponent(name, () => {
        this.stopsDue.set(name, run.startAttemptToken);
      });
    });

    return attachError === undefined ? undefined : { attachError };
  }

  /**
   * `attachSignalsOnStart`: attaches once a component is actually up, not before. A
   * process configured to handle signals must not stay up without them, so a failed
   * attach, whose error this answers, takes the component back down and fails its start.
   */
  private attachSignalsForFirstComponent(
    name: string,
    onFailure: () => void,
  ): Error | undefined {
    // For the first component up, not the first counted as running: a start rolled
    // back for a failed attach is still counted as running while it is stopped again,
    // and a start finishing in that window came up without handlers. Another component
    // already up means handlers were attached, or deliberately detached since, unless
    // the last attach failed: then this start tries again.
    // `autoAttachSignals()` is a no-op when they are already attached.
    //
    // Only if it is still up: the log above runs caller code, which may have had it
    // report an unexpected stop or begin stopping it.
    //
    // Handlers already attached are checked first, and the scan stops at the first other
    // component up: a bulk startup runs this for every component it starts.
    if (
      !this.core.config.attachSignalsOnStart ||
      this.core.state.processSignalManager?.getStatus().isAttached === true ||
      !(
        this.core.registry.isComponentUp(name) ||
        this.core.state.stalledComponents.has(name)
      ) ||
      (!this.core.signals.isAutoAttachRetryDue() &&
        this.isAnotherComponentUp(name))
    ) {
      return undefined;
    }
    const signalAttach = this.core.signals.autoAttachSignalsOnStart(
      'first component start',
      onFailure,
    );

    return signalAttach.outcome === 'failed' ? signalAttach.error : undefined;
  }

  /**
   * Whether a dependency can be started on: up, and not only until the manager stops it
   * again - a timed-out start's late cleanup, or a stop due - as nothing reaches it then.
   */
  private isDependencyUp(name: string): boolean {
    return (
      this.core.registry.isComponentUp(name) &&
      !this.core.state.pendingBulkStartupCleanup.has(name) &&
      !this.isStopDue(name)
    );
  }

  /** Whether any component other than `name` is up, stopping at the first found. */
  private isAnotherComponentUp(name: string): boolean {
    for (const other of this.core.state.runningComponents) {
      if (
        other !== name &&
        !this.core.state.componentsAwaitingSignalCheck.has(other) &&
        this.core.registry.isComponentUp(other)
      ) {
        return true;
      }
    }
    return false;
  }

  /**
   * Answer a start that threw, from the attempt's `catch`: superseded, left to the start
   * net once the component is up, or a start that never got as far as running - its
   * unexpected stop, or the failure recorded (`recordStartFailure()`).
   */
  private startFailureResult(
    run: StartRun,
    error: unknown,
  ): ComponentOperationResult {
    const { name } = run;

    // Superseded, as the `try` path checks after `start()` settles: the component
    // reported an unexpected stop and a listener started it again, or it is no longer
    // the registered instance. That newer attempt or replacement owns the state, its
    // unexpected-stop handler, and any `running` mark - so nothing below may touch
    // them, and a failure here is not `startComponentInternal()`'s to stop again.
    if (this.isStartSuperseded(run)) {
      return this.supersededFailureResult(run, error);
    }

    // Everything below describes a start that never got as far as running. A throw
    // after the component was marked running - building its status for the result,
    // say - is not that: it is left to `startComponentInternal()`, which stops the
    // component again so the failed start it reports is true.
    if (this.core.state.runningComponents.has(name)) {
      throw error;
    }

    // `start()` resolved and the bookkeeping after it threw before marking it running.
    // Answered as `registered`, what it brought up would be owned by nothing. Mark it
    // running so `startComponentInternal()` stops it again, as it does above. A
    // deadline that already won hands a fulfilled start to late cleanup instead.
    // A forced start retires the old stall's stop token, as the success path does, so a
    // late stop from that stall cannot settle this run before the net stops it.
    const isStartupTimeout =
      run.startupTimeoutError !== undefined &&
      error === run.startupTimeoutError;
    if (run.didStartResolve && !isStartupTimeout) {
      if (this.core.state.componentStates.get(name) === 'starting') {
        try {
          this.core.dispatcher.withTransition(() => {
            this.markStartRunning(name, run.preparation.flags.forceStalled);
            // Announced as started, as `markStartedUnderShutdown()` does, so the stop
            // the start net runs follows a `started` rather than a bare `starting`.
            this.core.lifecycleEvents.componentStarted(
              name,
              this.statusOf(name),
            );
          });
        } catch {
          // The start net contains the bookkeeping failure as well.
        }
      }
      // Cleanup may already have stopped this resolved start. The start net keeps
      // that state; the failed-hook path below would restore the pre-start state.
      throw error;
    }

    // Contained, as unregister contains it: an override that throws here escaped to the
    // start net, which restored the state from before the start - `registered`, not
    // `starting-timed-out` - lost the timeout result and its event, and left a late
    // `start()` that nothing would stop.
    // Not for a start handed to late cleanup - a timeout or an observation failure:
    // the handler refuses reports while the component is not running, and a late start
    // its cleanup leaves running for an active dependent reports through it again - a
    // reporter `start()` captured too.
    if (!isStartupTimeout && run.abort.cause !== 'observation-failed') {
      this.core.unexpectedStops.clearUnexpectedStopHandler(
        run.preparation.component,
        'start',
      );
    }

    const err = toError(error);
    // Guarded for the same reason as the `component_unexpected_stop` branch below:
    // `toError` returns a brand-claiming value unchanged, so `.message` can be an
    // accessor that throws, and here that throw has nothing left above it to catch.
    // Read before the writes below, with the hook above, so all of the caller code this
    // failure path runs ahead of them is behind the supersession check that follows.
    const reason = describeError(err);
    // A shutdown pass asked this start to give up (`abortPendingStarts`) and it did:
    // answered as a start a shutdown interrupted, as one that resolved anyway is. Only
    // a failure linked to that abort - its reason, an `AbortError`, or an error carrying
    // either on `cause` - counts, and only when `start()` had not already settled as the
    // cue landed: any other failure is answered as it would be without the option. Its members are the caller's, so this is read here, with `reason`,
    // ahead of the supersession check below.
    const wasInterruptedByShutdown =
      !isStartupTimeout &&
      run.didStartHookFail &&
      run.abort.cause === 'shutdown' &&
      !run.didFailBeforeCue &&
      isLinkedToAbort(error, run.abort.shutdownReason);

    // Asked again, not only at the top of the `catch`: the hook above is overridable,
    // and the error's own `message` is the caller's. Either can have the component
    // report an unexpected stop on this attempt's handler and a listener start it
    // again. That newer attempt owns `starting` now; writing this failure's
    // `registered` over it let a third start run `start()` alongside the second.
    if (this.isStartSuperseded(run)) {
      return this.supersededFailureResult(run, error);
    }

    // Decision rule for overlapping startup failures:
    // - If the component explicitly self-reported an unexpected stop *with
    //   its own error*, keep that more specific lifecycle outcome instead of
    //   overwriting it with a later throw from the same start() promise.
    // - If the competing failure is the manager's startup timeout, or a failure
    //   linked to the shutdown cue's abort, also keep the unexpected-stop result, even
    //   when reportUnexpectedStop() did not provide an error, because the timeout or
    //   the abort is only an observation made after the component already told us it
    //   had stopped.
    // - Otherwise, let the later thrown startup error win. This preserves
    //   useful diagnostic detail for cases where reportUnexpectedStop() was
    //   only used as a state signal and did not explain why startup failed.
    const unexpectedStopError = this.core.state.componentErrors.get(name);
    if (
      this.hasStoppedUnexpectedlyDuringStart(name) &&
      (isStartupTimeout ||
        wasInterruptedByShutdown ||
        this.core.state.componentUnexpectedStopHadError.get(name) === true)
    ) {
      return {
        success: false,
        componentName: name,
        // Guarded for the same reason as in `answerStartEndedDuringHook()`, and it
        // matters more here: this runs inside the attempt's `catch`, so a `message` that
        // throws has nothing left above it to catch and escapes as a rejection.
        //
        // Both empty cases, not just `undefined`: `componentErrors` holds
        // `Error | null`, and `null` is how `reportUnexpectedStop()` records a stop
        // reported without a reason. Handing that `null` to `describeError` gets an
        // honest answer - `Non-error value thrown: null` - but a non-empty one, which
        // satisfies the `||` and hands the caller coercion text in place of the
        // sentence that says what actually happened. `== null` would say this in one
        // comparison; `eqeqeq` does not allow it. The `error` field below already
        // treats `null` as absent, so this only makes the two agree.
        reason:
          (isNullish(unexpectedStopError)
            ? undefined
            : describeError(unexpectedStopError)) ||
          `Component "${name}" stopped unexpectedly during startup`,
        code: 'component_unexpected_stop',
        error:
          unexpectedStopError ||
          new Error(`Component "${name}" stopped unexpectedly during startup`),
        status: this.statusOf(name),
      };
    }

    const code = isStartupTimeout
      ? 'component_startup_timeout'
      : wasInterruptedByShutdown
        ? 'shutdown_in_progress'
        : run.didStartHookFail
          ? 'error'
          : 'operation_crashed';
    const result = this.recordStartFailure(run, {
      err,
      reason,
      code,
      isStartupTimeout,
      wasInterruptedByShutdown,
    });

    // Reported once the result is built: a throw building it reaches the start net,
    // which reports it there instead.
    if (code === 'operation_crashed') {
      reportCallbackError('lifecycle-manager component start', error);
    }

    return result;
  }

  /** The failure answer of an attempt something else superseded. */
  private supersededFailureResult(
    run: StartRun,
    error: unknown,
  ): ComponentOperationResult {
    return {
      success: false,
      componentName: run.name,
      reason: this.supersededReason(run),
      code: 'component_unexpected_stop',
      error: toError(error),
    };
  }

  /**
   * Record a start that failed before the component was running - its timeout, or a
   * failure that puts back the state it had - and answer it.
   */
  private recordStartFailure(
    run: StartRun,
    failure: StartFailure,
  ): ComponentOperationResult {
    const { name } = run;
    const { err, reason, code, isStartupTimeout, wasInterruptedByShutdown } =
      failure;

    if (isStartupTimeout && run.wasStartHookSkipped) {
      return this.recordSkippedStart(run, {
        code: 'component_startup_timeout',
        reason: LIFECYCLE_MANAGER_MESSAGE_START_SKIPPED_PAST_DEADLINE,
        error: err,
      });
    }

    return this.core.dispatcher.withTransition<ComponentOperationResult>(() => {
      // Store error
      this.core.state.componentErrors.set(name, err);

      // Check if it was a timeout
      if (isStartupTimeout) {
        this.core.state.componentStates.set(
          name,
          this.core.state.stalledComponents.has(name)
            ? 'stalled'
            : 'starting-timed-out',
        );

        this.core.logger
          .entity(name)
          .error('Component startup timed out: {{error.message}}', {
            params: { error: err },
          });

        this.core.lifecycleEvents.componentStartTimeout(name, err, {
          timeoutMS: run.startupTimeoutMS ?? run.timeoutMS,
          reason,
        });
      } else {
        // Back to the state the component had before this attempt claimed it, as the
        // start net restores it: a failed restart of a stopped component was answered
        // `registered` - never started - beside the `startedAt` / `stoppedAt` of the
        // run it had. That state is read from this attempt's claim, which it holds unless
        // something released it; `registered` then, with nothing recorded to restore.
        // A timeout is not kept over this failure: `starting-timed-out` describes the
        // attempt this one retried, so it goes back to `stopped` for a component that
        // has stopped before, and to `registered` for one that never has.
        this.restoreStateAfterFailedStart(
          name,
          this.stateBeforeFailedStart(run),
        );

        if (wasInterruptedByShutdown) {
          this.core.logger
            .entity(name)
            .warn(
              'Component startup interrupted by shutdown: {{error.message}}',
              { params: { error: err } },
            );
        } else {
          this.core.logger
            .entity(name)
            .error('Component failed to start: {{error.message}}', {
              params: { error: err },
            });
        }

        this.core.lifecycleEvents.componentStartFailed(name, err, {
          reason,
        });
      }

      return {
        success: false,
        componentName: name,
        reason: wasInterruptedByShutdown
          ? `Shutdown interrupted component startup: ${reason}`
          : reason,
        code,
        error: err,
        status: this.statusOf(name),
      };
    });
  }

  /** The log and `component:start-skipped` of a start skipped before `start()` was called. */
  private reportStartSkipped(
    name: string,
    reason: string = LIFECYCLE_MANAGER_MESSAGE_START_SKIPPED_PAST_DEADLINE,
  ): void {
    this.core.logger
      .entity(name)
      .warn(
        reason === LIFECYCLE_MANAGER_MESSAGE_START_SKIPPED_PAST_DEADLINE
          ? 'Component start skipped: the startup deadline passed before start() was called'
          : 'Component start skipped: a shutdown began before start() was called',
      );
    this.core.lifecycleEvents.componentStartSkipped(name, reason);
  }

  /**
   * A start skipped once it was claimed - its bulk deadline passed, or a shutdown began -
   * before `start()` was called: no late start is left for cleanup, and nothing about
   * the component changed. It goes back to exactly the state it had, a timed-out start's
   * included, keeps its last error, and gets no `component:start-timeout`: answered as
   * the skip before the claim is. Its `component:starting` is closed by a
   * `component:start-skipped`.
   */
  private recordSkippedStart(
    run: StartRun,
    outcome: {
      code: 'component_startup_timeout' | 'shutdown_in_progress';
      reason: string;
      error?: Error;
    },
  ): ComponentOperationResult {
    const { name } = run;
    return this.core.dispatcher.withTransition<ComponentOperationResult>(() => {
      this.restoreStateAfterFailedStart(
        name,
        this.core.claims.owns(name, run.claim)
          ? this.core.state.componentClaims.get(name)?.previousState
          : 'registered',
      );
      this.reportStartSkipped(name, outcome.reason);
      return {
        success: false,
        componentName: name,
        reason: outcome.reason,
        code: outcome.code,
        ...(outcome.error === undefined ? {} : { error: outcome.error }),
        status: this.statusOf(name),
      };
    });
  }

  /**
   * Whether the start attempt that owns `name` ended in an unexpected stop reported
   * while `start()` was still in flight: `stopped`, or `stalled` for a forced start whose
   * old stop is still unfinished (see `UnexpectedStops.handleComponentUnexpectedStop()`).
   * Asked only by an attempt that has already checked it is not superseded, so the state
   * is its own.
   */
  private hasStoppedUnexpectedlyDuringStart(name: string): boolean {
    if (this.core.state.runningComponents.has(name)) {
      return false;
    }
    const state = this.core.state.componentStates.get(name);
    return (
      state === 'stopped' ||
      (state === 'stalled' && this.core.state.stalledComponents.has(name))
    );
  }

  /**
   * Put a component's state back to what it was before an attempt claimed it - removing
   * the entry when there was none - so every refusal and crash path restores it the same
   * way.
   */
  private restoreComponentState(
    name: string,
    state: ComponentState | undefined,
  ): void {
    if (state === undefined) {
      this.core.state.componentStates.delete(name);
    } else {
      this.core.state.componentStates.set(name, state);
    }
  }

  /**
   * The state a start that failed before running goes back to: the one its claim
   * recorded, `registered` when something released the claim, and for a retry of a
   * timed-out start, `stopped` or `registered` by whether the component has stopped
   * before (see `recordStartFailure()`). A start the bulk deadline skipped keeps the
   * state its claim recorded instead.
   */
  private stateBeforeFailedStart(run: StartRun): ComponentState | undefined {
    const { name, claim } = run;
    const previousState = this.core.claims.owns(name, claim)
      ? this.core.state.componentClaims.get(name)?.previousState
      : 'registered';
    if (previousState !== 'starting-timed-out') {
      return previousState;
    }
    return isNullish(this.core.state.componentTimestamps.get(name)?.stoppedAt)
      ? 'registered'
      : 'stopped';
  }

  /**
   * Where a start that failed before the component was running leaves its state: the
   * one it replaced (`registered`, `stopped`, `failed`, ...), so the failure does not
   * erase that history from the status APIs. Except that the stall a forced start was
   * made over is read live, not from that state: a failed forced start does not retire
   * the old stop's stall, and one whose old stop settled while it ran has nothing left
   * to restore `stalled` for - that stop did finish, so the component is `stopped`.
   */
  private restoreStateAfterFailedStart(
    name: string,
    previousState: ComponentState | undefined,
  ): void {
    if (this.core.state.stalledComponents.has(name)) {
      this.core.state.componentStates.set(name, 'stalled');
    } else if (previousState === 'stalled') {
      this.core.state.componentStates.set(name, 'stopped');
    } else {
      this.restoreComponentState(name, previousState);
    }
  }

  /**
   * The bookkeeping of a component coming up: running, its stall record gone, `startedAt`
   * stamped, and recorded as come up under a shutdown pass running now.
   */
  private markComponentRunning(name: string): void {
    this.core.state.componentStates.set(name, 'running');
    this.core.state.runningComponents.add(name);
    this.core.state.runningComponentsMarked++;
    this.core.state.stalledComponents.delete(name);
    this.core.registry.updateStartedFlag();
    this.core.registry.stampTimestamp(name, 'startedAt');
    this.core.state.activeShutdownPass?.cameUp.add(name);
  }
}

/**
 * How a start that came up anyway reads the probe: a state it could not read is taken
 * as settled, so the manager stops what that start brought up.
 */
function isTakenAsSettledBeforeCue(
  answer: boolean | 'unknown' | undefined,
): boolean {
  return answer === true || answer === 'unknown';
}

/** How many prototypes {@link lookUpDataProperty} walks before giving up. */
const MAX_PROTOTYPE_DEPTH = 1000;

/**
 * The value of `key` on `value` or the nearest prototype that has it, when that is a
 * data property: found by descriptor, so no getter runs. Undefined for an accessor, a
 * property nowhere on the chain, or a chain deeper than any real one (a proxy can
 * answer one without end). A proxy's traps that throw throw here.
 */
function lookUpDataProperty(value: object, key: string): unknown {
  let current: object | null = value;
  for (
    let depth = 0;
    current !== null && depth < MAX_PROTOTYPE_DEPTH;
    depth++
  ) {
    const descriptor = Reflect.getOwnPropertyDescriptor(current, key);
    if (descriptor !== undefined) {
      return 'value' in descriptor ? descriptor.value : undefined;
    }
    current = Reflect.getPrototypeOf(current);
  }
  return undefined;
}

/**
 * Whether what `start()` returned had already settled when a shutdown's cue landed, read
 * before that cue aborts the signal. A reaction attached to a promise that has settled is
 * queued at once, ahead of the microtask queued after it; one that has not runs only once
 * it settles, after that microtask. A value that is not an object, or one the adoption
 * found no thenable, settled as `start()` returned it. `'unknown'` when its state cannot be read as the manager follows it, and
 * `undefined` while `start()` has not returned.
 */
function probeSettledBeforeCue(
  run: StartRun,
): Promise<boolean | 'unknown'> | undefined {
  const { rawStart } = run;
  if (rawStart === START_NOT_RETURNED) {
    return undefined;
  }
  if (!isObjectLike(rawStart) || run.isRawStartPlainValue) {
    return Promise.resolve(true);
  }
  // Read as `adoptPromise()` follows it, from what the adoption recorded rather than a
  // second classification: a value it observes through the built-in `then` settles with
  // its own state. Any other value is followed through its `then`, and its own state
  // says so only when that `then` is the built-in one - a subclass that inherits it, say.
  // Any other `then`, or one that throws when read, may settle apart from that state:
  // `'unknown'`. So is a value the built-in `then` refuses below - a proxy, say. Nothing
  // here resolves `rawStart` into a promise of its own, which would start a second
  // assimilation of it.
  if (!run.isRawStartObservedNatively) {
    let isReadable: boolean;
    try {
      // The `then` the adoption read, when it read one. Otherwise looked up without
      // running a getter, which would run caller code a second time: one there is
      // `'unknown'`.
      isReadable =
        (run.rawStartFollowedThen !== undefined
          ? run.rawStartFollowedThen.then
          : lookUpDataProperty(rawStart, 'then')) === Promise.prototype.then;
    } catch {
      return Promise.resolve('unknown');
    }
    if (!isReadable) {
      return Promise.resolve('unknown');
    }
  }
  let hasSettled = false;
  const markSettled = (): void => {
    hasSettled = true;
  };
  try {
    attachIntrinsicReactions(rawStart, markSettled, markSettled);
  } catch {
    // Not a promise this can read. A start that came up takes this as settled, so the
    // manager stops what it brought up: an unknown answer must not leave a start that
    // never saw the cue to a cleanup nobody runs.
    return Promise.resolve('unknown');
  }
  return new Promise<boolean | 'unknown'>((resolve) => {
    queueMicrotaskSafely(() => resolve(hasSettled));
  });
}
