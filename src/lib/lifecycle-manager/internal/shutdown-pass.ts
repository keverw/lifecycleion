import { isHookEntryBlocked } from './component-dispatch';
import { containStrayPromise } from './override-result';
import { ulid } from 'ulid';
import { observeRejection } from '../../internal/promise-reactions';
import { reportCallbackError } from '../../safe-handle-callback';
import { sleep } from '../../sleep';
import { describeError, toError } from '../../to-error';
import type { BaseComponent } from '../base-component';
import {
  DEFAULT_SHUTDOWN_TIMEOUT_MS,
  LIFECYCLE_MANAGER_MESSAGE_UNKNOWN_ERROR,
} from '../constants';
import type {
  ComponentOperationResult,
  ComponentStallInfo,
  ShutdownMethod,
  ShutdownResult,
  StopAllOptions,
} from '../types';
import type { StopPassDeadline } from './component-stop';
import type { ShutdownPassOptions } from './manager-config';
import type { ManagerCore } from './manager-core';
import {
  isStartUnfinished,
  type ShutdownPass,
  type StartSettlement,
} from './manager-state';
import {
  snapshotStopAllOptions,
  type StopAllOptionsSnapshot,
} from './operation-options';
import {
  refusedShutdownResult,
  resolveOperationTimeoutMS,
} from './operation-policy';
import { runShutdownWarningPhase } from './shutdown-warning';
import { isGivenUp, isHungStart } from './start-settlements';

/** A shutdown request refused because a pass is already running. */
export interface ShutdownPassRefusal {
  readonly accepted: false;
  readonly result: ShutdownResult;
}

/**
 * What `acceptShutdownPass()` answers: either the refusal the caller reports as its own
 * `ShutdownResult`, or the pass it started.
 *
 * Discriminated rather than inferred from whether a callback fired, so a caller can tell
 * the two apart without depending on which statements in between can throw.
 */
export type ShutdownPassAcceptance =
  | ShutdownPassRefusal
  | {
      readonly accepted: true;
      readonly pass: ShutdownPass;
      readonly promise: Promise<ShutdownResult>;
    };

/** What a follow-up shutdown runs under, and what it checks before it runs. */
interface PendingFollowUp {
  // The arming pass's method: the follow-up finishes that shutdown, and says so.
  readonly method: ShutdownMethod;
  readonly options: ShutdownPassOptions;
  readonly stayDownRequests: number;
  readonly startAttempts: number;
  readonly proceededExits: number;
  // The components whose work or stall it waits on, as the pass ended: only their
  // settling wakes it, not work an operator begins later on another component.
  readonly waitingOn: ReadonlySet<string>;
}

/**
 * The shutdown pass: the latch (`isShuttingDown`), deciding whether a pass may start,
 * and the pass itself - the warning phase, the stop loop in reverse dependency order,
 * joining the starts in flight as it began, and the result it reports.
 *
 * Every pass starts through `acceptShutdownPass()`: `stopAllComponents()`, a signal
 * through `core.shutdownEscalation`, the logger exit hook through the public method,
 * and a restart's stop phase. A request that finds a pass already running is refused,
 * and - when it asks to stay down - noted on that pass. How the pass's outcome settles
 * repeated-request escalation is `core.shutdownEscalation`'s.
 */
export class ShutdownPassRunner {
  // The follow-up shutdown the last pass armed, if any (`armFollowUpShutdown()`).
  private pendingFollowUp: PendingFollowUp | null = null;
  private followUpCheckQueuedFor: PendingFollowUp | null = null;
  // The record a bulk startup put off, run as it ends only if it is still the pending
  // one: a newer record has not been woken, and waits for its own work.
  private followUpPutOff: PendingFollowUp | null = null;
  // Bound once, so the startup's waiter set holds it once however often it is added.
  private readonly runPutOffFollowUp: () => void;

  constructor(private readonly core: ManagerCore) {
    this.runPutOffFollowUp = (): void => {
      const followUp = this.followUpPutOff;
      this.followUpPutOff = null;
      if (followUp !== null && this.pendingFollowUp === followUp) {
        this.tryFollowUp();
      }
    };
  }

  /** The shutdown latch: set exactly while a shutdown pass is running. */
  public get isShuttingDown(): boolean {
    return this.core.state.activeShutdownPass !== null;
  }

  /**
   * Whether a stuck component keeps what it depends on up: the running pass's
   * `haltOnStall`, or the manager's own with none running.
   */
  public get isHaltOnStallInEffect(): boolean {
    return (
      this.core.state.activeShutdownPass?.options ??
      this.core.config.shutdownOptions
    ).haltOnStall;
  }

  /**
   * Every component with startup or stop work still running - a shutdown pass's own
   * stops included - or a stall: what a follow-up shutdown waits on.
   */
  public namesWithWorkOrStall(): Set<string> {
    const { state } = this.core;
    const names = new Set<string>(state.stalledComponents.keys());
    for (const start of state.runningStarts) {
      names.add(start.name);
    }
    for (const name of this.core.lateStartRecovery.activeCleanups.keys()) {
      names.add(name);
    }
    for (const name of this.core.componentStop.namesWithStopsInFlight()) {
      names.add(name);
    }
    for (const settlement of this.core.startSettlements
      .currentStartSettlements()
      .values()) {
      if (!settlement.didSettle) {
        names.add(settlement.name);
      }
    }
    return names;
  }

  /** Drops the pending follow-up shutdown, if any: what it would stop is wanted. */
  public cancelFollowUp(): void {
    this.pendingFollowUp = null;
    this.followUpPutOff = null;
    this.core.state.startupEndWaiters.delete(this.runPutOffFollowUp);
  }

  /**
   * Called as any start attempt that began or late-start cleanup settles, as the manager
   * gives up on a start, as a stop is
   * recorded, as a component that was not stalled stalls, and as a stall ends: counted
   * for the pass's last look, and the armed follow-up shutdown - when it waits on `name`
   * - is checked once per timer turn, as are the components left up to stop.
   */
  public noteWorkSettled(name: string): void {
    this.core.state.settledWorkCount++;
    this.queueFollowUpCheck(name);
    this.core.leftoverStops.recheck();
  }

  public async stopAllComponentsOperation(
    options?: StopAllOptions | null,
  ): Promise<ShutdownResult> {
    // Taken by this call alone, before any caller code runs: a shutdown that code begins
    // from inside it - an escalation callback's, say - is not the logger's.
    const isLoggerExitRequest = this.core.state.isLoggerExitShutdownCall;
    this.core.state.isLoggerExitShutdownCall = false;
    // Always the manual method for the public API, as it is not from a signal. A direct
    // stop call made while a shutdown is running expresses the same intent a signal
    // does, so a refusal is recorded on the running pass - before reading `options`:
    // they are the caller's, and a getter that threw there skipped this refusal, so a
    // request to stay down was never recorded and a restart started everything again.
    const refusal = this.core.dispatcher.withTransition(() =>
      this.refuseShutdownPassWhileActive('manual', true),
    );
    if (refusal !== undefined) {
      return refusal.result;
    }

    // Read once, outside the acceptance's transition. Its getters are caller code, and
    // can begin a shutdown: the acceptance checks the latch again first.
    const acceptance = this.acceptShutdownPass(
      'manual',
      snapshotStopAllOptions(options),
      true,
      undefined,
      isLoggerExitRequest,
    );

    return acceptance.accepted ? await acceptance.promise : acceptance.result;
  }

  /**
   * Decide whether a shutdown pass may start, and start it when it may.
   *
   * Synchronous, and split from the pass itself, because every caller has to know which
   * of the two happened before it does anything else: the `ShutdownResult` a refused
   * `stopAllComponents()` reports, whether a signal needs to note a running pass, and
   * whether a `restartAllComponents()` owns a pass a request could cancel
   * all fall out of this one answer rather than being inferred afterwards.
   *
   * Everything that can throw is on this side of the latch, so a throw is a synchronous
   * throw to the caller with no pass started and nothing to release - which the public
   * callers' {@link settleOperation} net turns into a result: `invalid_options` for a rejected
   * timeout, `operation_crashed` for any other throw. The pass takes the
   * latch itself, as the first statement inside its `try`.
   *
   * `isRequestToStayDown` says whether a refusal should be recorded on the running pass
   * (see {@link noteShutdownRequestDuringActivePass}), so that a restart owning that pass
   * skips its startup phase. True for every shutdown request - a signal, a direct
   * `stopAllComponents()` - and false only for a restart's own stop phase: a restart
   * refused by somebody else's pass is not asking anything to stay down. Recorded here,
   * on both refusals, rather than by each caller afterwards, because the pass that
   * refuses a request need not exist on entry: the escalation bookkeeping below can start
   * one from inside `onForceShutdown`, and that is precisely the pass the request has to
   * reach.
   */
  public acceptShutdownPass(
    method: ShutdownMethod,
    options: StopAllOptionsSnapshot | undefined,
    isRequestToStayDown: boolean,
    pendingRestartAutoStarts?: Set<string>,
    isLoggerExitRequest = false,
  ): ShutdownPassAcceptance {
    return this.core.dispatcher.withTransition(() => {
      // Reject if already shutting down - including one begun by the getters of the
      // options snapshot this call was handed.
      const refusal = this.refuseShutdownPassWhileActive(
        method,
        isRequestToStayDown,
      );
      if (refusal !== undefined) {
        return refusal;
      }

      const passOptions = this.resolvePassOptions(options);

      // A restart's stop phase expired a lapsed window itself, before its preflight
      // checks (see `restartAllComponentsOperation()`): the expiry logs through the
      // caller's sinks, which must not run between those checks and this pass.
      if (isRequestToStayDown) {
        this.core.shutdownEscalation.normalizeRepeatedShutdownRequestStateArmedStatus();
      }

      const repeatedShutdownPolicy =
        this.core.config.repeatedShutdownRequestPolicy;
      const isManualRetryWhileArmed =
        repeatedShutdownPolicy !== undefined &&
        method === 'manual' &&
        this.core.state.repeatedShutdownRequestState.firstRequestAt !== null &&
        this.core.state.repeatedShutdownRequestState.remainsArmedUntil !== null;

      // Taken before the bookkeeping below, not after it, and unconditionally: this request
      // is the one about to start a pass, so the window is spent on it either way. Doing it
      // first is what makes the spending atomic - the counting a line down can reach
      // `onForceShutdown`, and a shutdown request made from inside that callback must find
      // no armed window to count itself against. It is a continuation of this request, not a
      // second operator press.
      const consumedArmedUntil =
        this.core.shutdownEscalation.consumeRepeatedShutdownArmedWindow();

      // A manual request that did not come through an armed window, and is not being made
      // from inside escalation handling, starts a cycle of its own. Any state still left
      // from an earlier one is finished: a failed pass whose arming was disabled
      // (`armedAfterFailureMS` <= 0), or one whose force had already fired, keeps its
      // state with nothing to expire it. Inherited, a restart's or a manual stop's pass
      // counted presses against that old cycle - and with `hasTriggeredForceShutdown` still
      // set, force could never fire for it. Signals need no such step: they reseed when
      // not armed before they get here.
      //
      // A restart's stop phase finishes the cycle even when it took a live armed window:
      // it is not a retry of that shutdown, and opens no cycle of its own, so the first
      // signal during it is the operator's initial request rather than a press counted
      // against the failed shutdown's cycle.
      //
      // Not while a shutdown is running: expiring a lapsed window logs through the
      // caller's sinks, and a sink may start a shutdown and seed its live cycle. This
      // request must not wipe it and is refused below. The expiry event itself is a
      // queued notification, so its listeners cannot interrupt this acceptance.
      if (
        method === 'manual' &&
        (consumedArmedUntil === null || !isRequestToStayDown) &&
        this.core.state.escalationHandlingDepth === 0 &&
        !this.isShuttingDown &&
        this.core.state.repeatedShutdownRequestState.firstRequestAt !== null
      ) {
        this.core.shutdownEscalation.resetRepeatedShutdownRequestState();
      }

      // Only a request to stay down is an operator's retry. A restart's stop phase does not
      // advance the escalation count - it would force-kill a process it was asked to
      // restart. It is still a shutdown pass, so its outcome settles whatever cycle it
      // runs under (one a signal during it seeds, or one it was started inside the
      // handling of): a clean stop resets it, a failed one re-arms it with the count
      // carried over.
      if (isManualRetryWhileArmed && isRequestToStayDown) {
        if (repeatedShutdownPolicy.countManualRetriesTowardEscalation) {
          this.core.shutdownEscalation.handleRepeatedShutdownRequest(
            method,
            consumedArmedUntil,
          );
        } else {
          this.core.shutdownEscalation.resetRepeatedShutdownRequestState();
        }
      }

      // The bookkeeping above runs user code before the latch is taken: an expiring
      // armed window logs through caller sinks, and a counted manual retry can reach
      // `onForceShutdown` and the synchronous `shutdown-escalation-forced` checkpoint.
      // A sink, control listener, or callback that
      // starts its own shutdown from there - `stopAllComponents()` inside
      // `onForceShutdown` is the realistic case - gets a pass that finds no latch, announces itself and
      // starts stopping, and control then returns here. Refuse rather than run a second
      // pass concurrently with it: the nested pass is the shutdown this call asked for,
      // which is exactly what `already_in_progress` says. That nested acceptance counts
      // nothing, because the armed window was consumed above before any of this ran. The
      // latch is deliberately not taken earlier instead - `handleRepeatedShutdownRequest()`
      // reads `isShuttingDown` for its log line and for `ForceShutdownContext.isShuttingDown`,
      // and both would then describe a pass that has not started.
      if (this.isShuttingDown) {
        // Not for a restart's stop phase, as above.
        if (isRequestToStayDown) {
          this.core.logger.warn(
            'Cannot stop all components: a shutdown started while this request was being processed',
            {
              params: { method },
            },
          );
        }

        return this.refuseShutdownPass(isRequestToStayDown);
      }

      const pass = this.createPass(passOptions, isRequestToStayDown);

      if (isRequestToStayDown) {
        this.core.state.stayDownRequestCount++;
      }

      if (pendingRestartAutoStarts !== undefined) {
        this.core.state.pendingRestartAutoStarts.add(pendingRestartAutoStarts);
      }

      // An async method, but it runs synchronously up to its first `await`, which is well
      // past the latch: the caller this returns to already sees a shutdown in progress.
      return {
        accepted: true,
        pass,
        promise: this.runShutdownPass(
          method,
          passOptions,
          pass,
          isLoggerExitRequest,
        ),
      };
    });
  }

  /**
   * Records a shutdown request that landed while a shutdown pass was already running.
   *
   * Such a request is still refused as "already in progress" - the running pass is the
   * shutdown the requester gets, and starting a second pass on top of it would be wrong.
   * What must not happen is a `restartAllComponents()` whose stop phase that pass is
   * starting everything back up afterwards, so the request is recorded on the pass and
   * phase 2 is skipped instead. It is also counted in `stayDownRequestCount`, so an
   * individual `restartComponent()` stopping a component meanwhile skips its start too.
   *
   * Reached from `acceptShutdownPass()`'s refusals for every request that asks to stay
   * down (its `isRequestToStayDown`), and directly from the two places that see a running
   * pass without going through it: `handleShutdownRequest()`'s own latch check for a
   * signal, and the `enableLoggerExitHook()` callback, where `logger.exit()` says the
   * process is going down.
   */
  public noteShutdownRequestDuringActivePass(): void {
    if (this.core.state.activeShutdownPass !== null) {
      this.core.state.activeShutdownPass.shutdownRequested = true;
      this.core.state.stayDownRequestCount++;
    }
  }

  /**
   * A start that already timed out - abandoned to late cleanup, given up on with the
   * component owning its cleanup, or settled by its abort hook - while its raw `start()`
   * is still unresolved. A shutdown pass does not spend
   * its budget waiting for one, and reports it as `cleanup_incomplete`.
   */
  public isUnresolvedTimedOutStart(
    settlement: StartSettlement | undefined,
  ): boolean {
    return (
      settlement !== undefined &&
      settlement.rawStartPending &&
      (settlement.isAwaitingLateStart === true ||
        settlement.didSettle ||
        isGivenUp(settlement))
    );
  }

  /**
   * Names whose current start is {@link isUnresolvedTimedOutStart}, or with another
   * `start()` call still running that the manager gave up on - one a retry replaced - in
   * registry order: what a pass would not wait for, and report as unfinished.
   */
  public unresolvedTimedOutStartNames(): string[] {
    const currentStarts = this.core.startSettlements.currentStartSettlements();
    // Collected once, not scanned per component: a registry with many starts in flight
    // would otherwise be walked once for every registration.
    const givenUpInstances = new Set<BaseComponent>();
    for (const settlement of this.core.state.runningStarts) {
      if (settlement.component !== undefined && isGivenUp(settlement)) {
        givenUpInstances.add(settlement.component);
      }
    }
    return this.core.state.components
      .filter((component) => {
        const name = this.core.registry.nameOf(component);
        return (
          this.isUnresolvedTimedOutStart(currentStarts.get(name)) ||
          givenUpInstances.has(component)
        );
      })
      .map((component) => this.core.registry.nameOf(component));
  }

  /**
   * A pass's options: the caller's overrides over the manager's `shutdownOptions`, the
   * one place the two meet. Throws for an invalid timeout.
   */
  private resolvePassOptions(
    options: StopAllOptionsSnapshot | undefined,
  ): ShutdownPassOptions {
    return {
      timeoutMS: resolveOperationTimeoutMS(
        options?.timeoutMS,
        this.core.config.shutdownOptions.timeoutMS,
        'stopAllComponents timeoutMS',
      ),
      retryStalled:
        (options?.retryStalled ??
          this.core.config.shutdownOptions.retryStalled) !== false,
      haltOnStall:
        (options?.haltOnStall ??
          this.core.config.shutdownOptions.haltOnStall) !== false,
      allowStopWithPendingStarts:
        (options?.allowStopWithPendingStarts ??
          this.core.config.shutdownOptions.allowStopWithPendingStarts) === true,
      waitForAbandonedStarts:
        (options?.waitForAbandonedStarts ??
          this.core.config.shutdownOptions.waitForAbandonedStarts) === true,
      abortPendingStarts:
        (options?.abortPendingStarts ??
          this.core.config.shutdownOptions.abortPendingStarts) === true,
    };
  }

  /**
   * The logger exit's own pass, begun by a pass a component requested as it ends; see
   * `shouldFollowWithOwnShutdown()`. Under the manager's `shutdownOptions`, with no
   * requester, as the pass the exit hook begins, but with only what is left of their
   * `timeoutMS` since the exit was requested. Returns whether it began one: none once
   * that is spent. It skips the acceptance's escalation
   * counting: it continues the exit's request rather than repeating it. It still spends
   * a post-failure window the ending pass armed, as every pass start does, so that
   * window's expiry cannot end the cycle while this pass runs and drop a press counted
   * against it. Called inside the ending pass's latch release, so it takes the latch
   * before anything else runs.
   */
  private beginLoggerExitFollowUpPass(): boolean {
    const resolvedOptions = this.resolvePassOptions(undefined);
    // This pass gets what is left of the manager's budget since the exit was requested,
    // and none is begun once that is spent: the exit proceeds. Without a budget, no
    // limit. The requested pass before it ran under its own options.
    const requestedAt = this.core.loggerExit.leadRequestedAt;
    let passOptions = resolvedOptions;
    if (resolvedOptions.timeoutMS > 0 && requestedAt !== undefined) {
      const remainingMS =
        resolvedOptions.timeoutMS - (Date.now() - requestedAt);
      if (remainingMS <= 0) {
        return false;
      }
      passOptions = { ...resolvedOptions, timeoutMS: remainingMS };
    }
    this.core.shutdownEscalation.consumeRepeatedShutdownArmedWindow();
    const pass = this.createPass(passOptions, true);
    this.core.state.stayDownRequestCount++;
    observeRejection(
      this.runShutdownPass('manual', passOptions, pass, true),
      (error: unknown) => {
        this.core.logger.warn(
          'Logger exit shutdown failed: {{error.message}}',
          { params: { error: toError(error) } },
        );
      },
    );
    return true;
  }

  /**
   * A shutdown can end with components still up for work it could not wait for: a
   * component that requested it from its own `start()` or `stop()` (it may be awaiting
   * the pass), a `start()` still pending as the budget ran out, a late start's cleanup, a stop still running, this pass's own included, or a
   * stall, whose stop may yet finish. That work would leave them running for good once
   * it settles. A pass's own stop sets a follow-up off once it is recorded as stopped,
   * or as it stalls a component that was not stalled, not as a stall retry fails again:
   * a stall retry that outlasts each pass would otherwise follow itself for good. So the
   * pass arms one follow-up - when such work is still in flight as it ends, or some
   * settled after its last look - and each time work of a component it waited on
   * settles after that, the manager runs one follow-up shutdown under the same options
   * but `waitForAbandonedStarts`, with a fresh budget and no requester. It keeps up what
   * work still in flight uses, and arms the next follow-up as it ends. A
   * bulk startup running then - a rollback that handed its teardown to the pass, a
   * restart's startup phase - puts it off until that startup ends, when the checks are
   * made again. Not when another shutdown is running then, which arms its own, nor once
   * a later request to stay down has come, nor once any start has begun since the pass
   * ended, finished or still pending: that is a startup the caller wants, not leftovers
   * of this pass. Nor once a logger exit has proceeded since the pass began: the process
   * is ending, and the exit decides what runs before it. Not after a restart's stop
   * phase, which starts everything back up itself, unless a request to stay down
   * reached it and cancels that startup.
   */
  private armFollowUpShutdown(
    method: ShutdownMethod,
    pass: ShutdownPass,
    settledWorkAtLastLook: number,
    proceededExitsAtPassStart: number,
    didTimeOut: boolean,
  ): void {
    const { state } = this.core;
    // A pass can run out of budget beside a start the manager gave up on, which may never
    // settle to wake a follow-up, with components it never reached still up. One runs at
    // once then, with enough budget to reach them. A follow-up that had that much already
    // is itself followed so only if it stopped something: a pass that gets nowhere is not
    // repeated for good.
    const { timeoutMS } = pass.options;
    const shouldFollowAtOnce =
      didTimeOut &&
      (!pass.isFollowUp ||
        timeoutMS < DEFAULT_SHUTDOWN_TIMEOUT_MS ||
        pass.stopOrder.length > 0) &&
      [...state.runningStarts].some((start) => isHungStart(start));
    const hasSettledSinceLastLook =
      state.settledWorkCount !== settledWorkAtLastLook;
    // Any stop still running counts here, this pass's own included: one that completes
    // late is recorded, and that wakes the follow-up, as does a first stall. A stall
    // retry failing again wakes nothing. A stall counts too: its stop may finish late.
    const waitingOn = this.namesWithWorkOrStall();
    if (
      (pass.isRestartStopPhase && !pass.shutdownRequested) ||
      (!hasSettledSinceLastLook && waitingOn.size === 0)
    ) {
      this.pendingFollowUp = null;
      return;
    }
    this.pendingFollowUp = {
      method,
      options: {
        ...pass.options,
        // The caller's wait is over: nobody waits on a follow-up.
        waitForAbandonedStarts: false,
        timeoutMS: shouldFollowAtOnce
          ? Math.max(timeoutMS, DEFAULT_SHUTDOWN_TIMEOUT_MS)
          : timeoutMS,
      },
      stayDownRequests: state.stayDownRequestCount,
      startAttempts: state.startAttemptsBegun,
      proceededExits: proceededExitsAtPassStart,
      waitingOn,
    };
    if (hasSettledSinceLastLook || shouldFollowAtOnce) {
      this.queueFollowUpCheck();
    }
  }

  // One timer turn after the work settled, so the caller awaiting it sees its answer
  // first: a start or shutdown it begins then is the caller's, and the checks decline.
  // Bound to the record it was queued for: a newer pass's record queues its own.
  private queueFollowUpCheck(name?: string): void {
    const followUp = this.pendingFollowUp;
    if (
      followUp === null ||
      this.followUpCheckQueuedFor === followUp ||
      (name !== undefined && !followUp.waitingOn.has(name))
    ) {
      return;
    }
    this.followUpCheckQueuedFor = followUp;
    setTimeout(() => {
      if (this.followUpCheckQueuedFor === followUp) {
        this.followUpCheckQueuedFor = null;
      }
      if (this.pendingFollowUp === followUp) {
        this.tryFollowUp();
      }
    }, 0);
  }

  private followUpBlock(
    followUp: PendingFollowUp,
  ): 'none' | 'startup' | 'idle' | 'declined' {
    const { state } = this.core;
    if (
      this.isShuttingDown ||
      state.stayDownRequestCount !== followUp.stayDownRequests ||
      state.startAttemptsBegun !== followUp.startAttempts ||
      this.core.loggerExit.proceededExitCount !== followUp.proceededExits
    ) {
      return 'declined';
    }
    // Nothing up to stop now: kept while work it waits on still runs, which may bring
    // some up.
    if (
      state.runningComponents.size === 0 &&
      state.stalledComponents.size === 0
    ) {
      const current = this.namesWithWorkOrStall();
      for (const name of followUp.waitingOn) {
        if (current.has(name)) {
          return 'idle';
        }
      }
      return 'declined';
    }
    return state.isStarting ? 'startup' : 'none';
  }

  private tryFollowUp(): void {
    const followUp = this.pendingFollowUp;
    if (followUp === null) {
      return;
    }
    const block = this.followUpBlock(followUp);
    if (block === 'startup') {
      this.followUpPutOff = followUp;
      this.core.state.startupEndWaiters.add(this.runPutOffFollowUp);
    }
    if (block !== 'none') {
      if (block === 'declined') {
        this.cancelFollowUp();
      }
      return;
    }
    // A post-failure escalation window that has lapsed with its expiry timer not yet run
    // is expired first, so the follow-up does not take its count. Expiring it logs
    // through caller sinks, so the checks are made again inside the transition.
    this.core.shutdownEscalation.normalizeRepeatedShutdownRequestStateArmedStatus();
    this.core.dispatcher.withTransition(() => {
      if (
        this.pendingFollowUp !== followUp ||
        this.followUpBlock(followUp) !== 'none'
      ) {
        return;
      }
      this.pendingFollowUp = null;
      // A live window is taken, its cycle carried on. With none - arming disabled, or
      // force already fired - what is left of the earlier cycle is finished, as a manual
      // stop does, so the follow-up's pass opens a fresh one.
      if (
        this.core.shutdownEscalation.consumeRepeatedShutdownArmedWindow() ===
        null
      ) {
        this.core.shutdownEscalation.resetRepeatedShutdownRequestState();
      }
      const passOptions = followUp.options;
      const pass = this.createPass(passOptions, true, true);
      this.core.state.stayDownRequestCount++;
      // No requester: the flag the logger exit's own pass uses for that. It takes the
      // latch before its first await, so the line below - caller code, through the
      // logger's sinks - cannot begin a shutdown ahead of it.
      const running = this.runShutdownPass(
        followUp.method,
        passOptions,
        pass,
        true,
      );
      this.core.logger.info(
        'Stopping what a shutdown kept up for work still running as it ended',
      );
      observeRejection(running, (error: unknown) => {
        this.core.logger.warn('Follow-up shutdown failed: {{error.message}}', {
          params: { error: toError(error) },
        });
      });
    });
  }

  /** A new pass record, before it takes the latch. */
  private createPass(
    passOptions: ShutdownPassOptions,
    isRequestToStayDown: boolean,
    isFollowUp = false,
  ): ShutdownPass {
    return {
      shutdownRequested: false,
      isRestartStopPhase: !isRequestToStayDown,
      isFollowUp,
      cameUp: new Set(),
      lateCleanupStops: new Set(),
      stopOrder: [],
      invalidOptionsRefusals: new Map(),
      failedStops: new Set(),
      unsettledFailedStops: new Set(),
      keptForDependents: new Set(),
      newStalls: new Set(),
      notifyFailure: () => {},
      notifyChange: () => {},
      options: passOptions,
      requestingStarts: new Set(),
      requestingComponents: new Set(),
      deadline: undefined,
    };
  }

  /**
   * The refusal of a shutdown request that finds a pass already running, or `undefined`
   * when none is. Made by `stopAllComponents()` before it reads its options, and by
   * `acceptShutdownPass()` on entry.
   */
  private refuseShutdownPassWhileActive(
    method: ShutdownMethod,
    isRequestToStayDown: boolean,
  ): ShutdownPassRefusal | undefined {
    if (!this.isShuttingDown) {
      return undefined;
    }

    // A restart's stop phase is refused as the restart, which logs that one warning:
    // both lines read as two refusals for the one request.
    if (isRequestToStayDown) {
      this.core.logger.warn(
        'Cannot stop all components: shutdown already in progress',
        {
          params: { method },
        },
      );
    }

    return this.refuseShutdownPass(isRequestToStayDown);
  }

  /**
   * Both of `acceptShutdownPass()`'s refusals, so they cannot drift apart on whether the
   * refusal is recorded against the running pass.
   */
  private refuseShutdownPass(
    isRequestToStayDown: boolean,
  ): ShutdownPassRefusal {
    if (isRequestToStayDown) {
      this.noteShutdownRequestDuringActivePass();
    }

    return { accepted: false, result: refusedShutdownResult() };
  }

  /**
   * The shutdown pass `acceptShutdownPass()` accepted, and its only caller.
   *
   * A started pass always reports a `lifecycle-manager:shutdown-completed`, however it
   * ends, and always releases the latch.
   */
  private async runShutdownPass(
    method: ShutdownMethod,
    options: ShutdownPassOptions,
    pass: ShutdownPass,
    isLoggerExitRequest: boolean,
  ): Promise<ShutdownResult> {
    // Capture the synchronous caller before warning hooks or any await. A start
    // requesting shutdown may await this pass, so the pass must not join it.
    // A pass the logger exit hook begins has no requester: the component whose log line
    // triggered the exit cannot await it.
    const requestingStarts = new Set(
      isLoggerExitRequest ? [] : this.core.state.invokingStarts,
    );
    pass.requestingStarts = requestingStarts;
    // Likewise a component that requested it through its own `lifecycle` handle: a stop
    // of it in flight elsewhere may be awaiting this pass, so the pass does not wait for
    // that stop.
    const requestingComponents = new Set(
      isLoggerExitRequest ? [] : this.core.state.requestingComponents.keys(),
    );
    pass.requestingComponents = requestingComponents;
    const startTime = Date.now();
    const {
      timeoutMS: effectiveTimeout,
      retryStalled: shouldRetryStalled,
      haltOnStall: shouldHaltOnStall,
      allowStopWithPendingStarts,
      waitForAbandonedStarts: isWaitForAbandonedStartsSet,
      abortPendingStarts: shouldAbortPendingStarts,
    } = options;
    // `allowStopWithPendingStarts` takes precedence: with it, no start is waited for -
    // not even an abandoned one whose stall keeps its dependencies up.
    const shouldWaitForAbandonedStarts =
      isWaitForAbandonedStartsSet && !allowStopWithPendingStarts;

    let hasTimedOut = false;
    // Whether the deadline has passed, firing it if so. Set once the deadline is armed.
    let isPastDeadline = (): boolean => hasTimedOut;
    let timeoutHandle: NodeJS.Timeout | undefined;
    let pendingShutdownOperation: Promise<void> | null = null;
    // How much startup and stop work had settled when the pass last looked for work: as
    // it decided it was done, or as its deadline fired or a saved check error ended it.
    // Work that settled after that may have left what the pass kept up for it, for the
    // follow-up shutdown.
    // A pass that halts looks for the last time as it decides to: what settles after
    // that - a stall that clears during the result handoff, say - it never acts on.
    let settledWorkAtLastLook = this.core.state.settledWorkCount;
    let hasHalted = false;
    const noteLastLook = (): void => {
      if (!hasHalted) {
        settledWorkAtLastLook = this.core.state.settledWorkCount;
      }
    };
    const noteHalt = (): void => {
      noteLastLook();
      hasHalted = true;
    };
    // A logger exit that proceeds while the pass runs, or once it ends, stops what is
    // left itself: no follow-up shutdown comes after it.
    const proceededExitsAtPassStart = this.core.loggerExit.proceededExitCount;
    // Set once the operation below has decided it is done: whether work that arrived
    // since sends it back to its final rounds, and if so, those rounds.
    let resumeFinalRounds: () => Promise<void> | undefined = () => undefined;
    // An error a failure check caught from caller code outside the pass's own error
    // handling. Saving it ends the pass at once, as its deadline would
    // (`failedCheck`), and the operation throws it too at its next check.
    let failureCheckError: { error: unknown } | null = null;
    let rejectFailedCheck: (error: unknown) => void = () => {};
    const failedCheck = new Promise<never>((_, reject) => {
      rejectFailedCheck = reject;
    });
    observeRejection(failedCheck, () => {});
    // The pass's warning phase, once begun. A pass that times out during it still
    // waits for its outcomes, which its own timer bounds by the same deadline, so its
    // events come before `shutdown-completed`.
    let warningPhase: Promise<void> | undefined;
    let isDuringStartup = false;
    // Set just before the `shutdown-initiated` emit, so a pass that dies earlier can
    // still announce itself before its `shutdown-completed`, and one whose emit threw
    // does not announce twice.
    let didAnnounceShutdown = false;
    // Set once the normal path has emitted its completed event. Nothing after that point
    // is expected to throw - emits go through the transition dispatcher, which contains
    // listener failures - but if something ever did, the `catch` answers with this rather
    // than emitting a second, contradictory result.
    let completedResult: ShutdownResult | null = null;
    // Declared out here so a pass that dies mid-flight can still report what it stopped.
    const stoppedComponents = new Set<string>();
    // Every component this pass could end up reporting as stalled, filled in once the
    // stop list is known. Out here so the `catch` reports the same scope the normal path
    // does rather than every stall the manager happens to be holding; `null` until then,
    // because a pass that died earlier than that had nothing in view.
    let stallCandidateNames: Set<string> | null = null;
    // This pass's stop list, out here for the same reason: the `catch` reconciles over
    // it exactly as the normal path does. `null` until the list is known.
    let stopCandidateNames: readonly string[] | null = null;
    // Stalls recorded as the pass began. One whose stall has since cleared with its
    // component settled down - a carried-over force retry, or its original stop
    // completing late - was stopped while the pass ran, even if not by the pass.
    let stallsAtPassStartNames: ReadonlySet<string> = new Set();
    // Components still starting when the pass began; see where it is filled in.
    let startingAtPassStart: readonly string[] = [];
    // For each of those not also running as the pass began: its stop attempt at that
    // moment. A start that fails on its own puts back the state it replaced - `stopped`,
    // for a component started again after a stop - and that is not a stop by this pass.
    // The pass counts it as stopped only if it came up during the pass (`pass.cameUp`)
    // or a stop issued it a new stop attempt.
    const startOnlyBaselines = new Map<string, string | undefined>();
    // Components a concurrent stop still owns, or whose dependencies must stay up. Out
    // here only so the sweep below can settle them from either path; the `catch` never
    // reads it.
    const stoppingComponents = new Set<string>();
    // Shared by both paths so they cannot drift: a candidate that is no longer stalled
    // has no stall info and drops out.
    // Copies, named by their registry key: the manager's own records stay out of the
    // caller's reach.
    const collectStalledComponents = (
      candidates: Set<string> | null,
    ): ComponentStallInfo[] =>
      Array.from(candidates ?? []).flatMap((name) => {
        const stallInfo = this.core.state.stalledComponents.get(name);
        return stallInfo ? [{ ...stallInfo, name }] : [];
      });
    // Also shared by both paths: the stop loop only records what it stopped itself, so
    // a candidate the manager already has as `stopped` - one that stopped itself through
    // `reportUnexpectedStop()` during the warning phase, say - is reconciled in here.
    // Without this the `catch` would under-report a pass that threw before reaching such
    // a component. A start that failed on its own back to `stopped` is not one of them
    // (see `startOnlyBaselines`).
    const collectStoppedComponents = (
      excludedNames?: Set<string>,
    ): string[] => {
      for (const name of stopCandidateNames ?? []) {
        if (
          excludedNames?.has(name) ||
          this.core.state.componentStates.get(name) !== 'stopped' ||
          (startOnlyBaselines.has(name) &&
            !pass.cameUp.has(name) &&
            startOnlyBaselines.get(name) ===
              this.core.state.componentStopAttemptTokens.get(name))
        ) {
          continue;
        }

        stoppedComponents.add(name);
        stoppingComponents.delete(name);
      }
      // A late-start cleanup's stop leaves the failed start's state, not `stopped`: one
      // that ran under this pass and left the component down counts as stopped.
      for (const name of [
        ...stallsAtPassStartNames,
        ...pass.lateCleanupStops,
      ]) {
        const state = this.core.state.componentStates.get(name);
        if (
          excludedNames?.has(name) ||
          state === undefined ||
          this.core.state.stalledComponents.has(name) ||
          this.core.state.runningComponents.has(name) ||
          this.core.claims.isInFlight(name) ||
          this.core.state.runningStartsByName.has(name)
        ) {
          continue;
        }

        stoppedComponents.add(name);
        stoppingComponents.delete(name);
      }

      // Anything recorded stopped while the pass was active and still stopped - one a
      // `shutdown-initiated` listener's unexpected-stop report took down before the stop
      // list was known, say - was stopped while it ran too.
      const stopPositions = new Map<string, number>();
      for (const [position, name] of pass.stopOrder.entries()) {
        stopPositions.set(name, position);
      }
      for (const name of stopPositions.keys()) {
        if (
          !excludedNames?.has(name) &&
          this.core.state.componentStates.get(name) === 'stopped'
        ) {
          stoppedComponents.add(name);
          stoppingComponents.delete(name);
        }
      }

      // In the order they stopped, each at its last stop: one a pass waited for while it
      // stopped another is reached by the loop after it. A name with no stop recorded
      // keeps its place after the rest (a stable sort).
      const stopIndex = (name: string): number =>
        stopPositions.get(name) ?? Number.POSITIVE_INFINITY;
      return Array.from(stoppedComponents).sort(
        (left, right) => stopIndex(left) - stopIndex(right),
      );
    };

    // Nothing above this point can throw - literal initializers and closures - and
    // everything from the latch on runs inside the `try`/`finally` that releases it, so
    // nothing in the setup below - component getters included - can wedge the manager in
    // `shutting-down`.
    try {
      // Taken as the pass's first act, so the `catch` below owes a `shutdown-completed`
      // however the pass dies from here on - including on the emit a few lines down,
      // which would leave that pairing without its `shutdown-initiated` half. The pass
      // goes up with the latch: a request refused by it is recorded on it, and both are
      // dropped together in the `finally`.
      this.core.state.activeShutdownPass = pass;
      this.core.state.shutdownToken = ulid();
      this.core.state.shutdownMethod = method;
      this.core.state.pendingStartAbortRequest = shouldAbortPendingStarts
        ? {
            shutdownToken: this.core.state.shutdownToken,
            method,
            requestingStarts,
          }
        : undefined;
      isDuringStartup = this.core.state.isStarting;
      if (
        this.core.config.repeatedShutdownRequestPolicy &&
        !pass.isRestartStopPhase &&
        this.core.state.repeatedShutdownRequestState.firstRequestAt === null
      ) {
        this.core.shutdownEscalation.seedRepeatedShutdownRequestState(method);
      }

      this.core.logger.info('Stopping all components', {
        params: { method, allowStopWithPendingStarts },
      });
      didAnnounceShutdown = true;
      this.core.lifecycleEvents.lifecycleManagerShutdownInitiated(
        method,
        isDuringStartup,
        pass.isFollowUp,
      );

      // Get shutdown order (reverse topological order)
      let shutdownOrder: string[];

      try {
        // No list is read once the budget is spent: the pass stops nothing after its
        // deadline, so the order of what is left no longer matters.
        const startupOrder = this.core.startupOrdering.getStartupOrderInternal(
          undefined,
          undefined,
          undefined,
          () =>
            effectiveTimeout <= 0 || Date.now() - startTime < effectiveTimeout,
        );
        shutdownOrder = [...startupOrder].reverse();
      } catch (error) {
        // If we can't resolve order due to cycle, fall back to reverse registration order
        const err = toError(error);

        this.core.logger.warn(
          'Could not resolve shutdown order, using registration order: {{error.message}}',
          { params: { error: err, method } },
        );

        shutdownOrder = this.core.state.components
          .map((c) => this.core.registry.nameOf(c))
          .reverse();
      }

      const stalledComponentNames = new Set(
        this.core.state.stalledComponents.keys(),
      );
      stallsAtPassStartNames = stalledComponentNames;

      // Filter to running components, plus stalled ones if retrying. The override is
      // still asked, but the manager's own record decides: an override that hides a
      // running component cannot keep it from being stopped.
      const runningComponentsToStop = shutdownOrder.filter(
        (name) =>
          isRunningByRecord(this.core, name) ||
          (shouldRetryStalled && stalledComponentNames.has(name)),
      );
      // The same names as a set, for membership checks that would otherwise scan the
      // list once per component.
      const plannedStopNames = new Set(runningComponentsToStop);

      // The pass's stop list, plus the stalls it is leaving alone: with `retryStalled`
      // off those are not this pass's to clear, but they are still part of the state it
      // reports. With it on they are already in the stop list.
      // Starts in flight as the pass begins are not stopped by it - the start path sends
      // each through the stop pipeline once `start()` settles - but they are part of what
      // it reports: one that came up during the pass and is still stopping, or stalled
      // stopping, when the pass ends leaves the pass short of its goal, not successful.
      const currentStarts =
        this.core.startSettlements.currentStartSettlements();
      startingAtPassStart = shutdownOrder.filter(
        (name) =>
          this.core.state.componentStates.get(name) === 'starting' ||
          currentStarts.has(name),
      );
      const startsToJoin = startingAtPassStart.map((name) =>
        currentStarts.get(name),
      );
      // Every other `start()` call still running on a registered instance - one a newer
      // attempt replaced, or one the manager gave up on before a retry - beside the
      // current starts the join handles, and apart from one that requested this pass.
      // Read fresh at each use: each leaves once its call settles. The pass does not
      // stop its component, or anything that component depends on, while it runs.
      // No start begins once the pass has, so the candidates are taken once here and
      // each check only revalidates them: a stop boundary does not walk every start.
      const otherStartCandidates = [...this.core.state.runningStarts].filter(
        (settlement) => settlement !== currentStarts.get(settlement.name),
      );
      const otherRunningStarts = (): StartSettlement[] =>
        otherStartCandidates.filter(
          (settlement) =>
            this.core.state.runningStarts.has(settlement) &&
            settlement.component !== undefined &&
            this.core.registry.getComponent(settlement.name) ===
              settlement.component &&
            !requestingStarts.has(settlement),
        );
      // Optional bulk-start failures are labeled failed, not starting-timed-out.
      // The settlement records whether late startup is still pending in either case.
      // A start the manager gave up on holds nothing up without `haltOnStall`, unless the
      // pass waits for it.
      const isReleased = (settlement: StartSettlement | undefined): boolean =>
        !shouldHaltOnStall &&
        !shouldWaitForAbandonedStarts &&
        settlement !== undefined &&
        isHungStart(settlement);
      const timedOutStarts = new Set(
        startsToJoin.filter((settlement) =>
          this.isUnresolvedTimedOutStart(settlement),
        ),
      );
      // Already abandoned as the pass began and still unresolved: not waited for, unless
      // the caller opted into waiting for abandoned starts.
      const isSkippedTimedOutStart = (settlement: StartSettlement): boolean =>
        !shouldWaitForAbandonedStarts &&
        timedOutStarts.has(settlement) &&
        settlement.rawStartPending;

      stallCandidateNames = new Set([
        ...runningComponentsToStop,
        ...startingAtPassStart,
      ]);
      stopCandidateNames = [...runningComponentsToStop, ...startingAtPassStart];
      for (const name of startingAtPassStart) {
        if (!plannedStopNames.has(name)) {
          startOnlyBaselines.set(
            name,
            this.core.state.componentStopAttemptTokens.get(name),
          );
        }
      }

      if (!shouldRetryStalled) {
        for (const name of stalledComponentNames) {
          stallCandidateNames.add(name);
        }
      }

      const protectedDependencies = new Set<string>();
      // Starts the join left unfinished, whose dependencies it keeps up: see
      // `refreshProtectedDependencies()`.
      const joinProtectedStarts = new Set<string>();
      // Contained for the reason the warning phase contains its reads: a
      // `getDependencies()` that throws must not end the pass. Its dependencies are then
      // unknown and go unprotected - the same as a component that declares none.
      // Nothing is read once the budget is spent: the pass stops nothing after its
      // deadline, so what a component depends on no longer decides anything.
      // Whether the budget is spent, read before the deadline is armed as well.
      const isBudgetSpent = (): boolean =>
        hasTimedOut ||
        (effectiveTimeout > 0 && Date.now() - startTime >= effectiveTimeout);
      const readDependencies = (name: string): string[] => {
        const component = this.core.registry.getComponent(name);

        return component === undefined || isBudgetSpent()
          ? []
          : this.core.componentMetadata.readDependencies(component, 'shutdown');
      };
      // The one walk of `root`'s dependencies, depth-first in getter order without
      // consuming the call stack for each link. `visit` answers for each dependency
      // reached: `enter` reads and walks its own, `skip` passes it by, and `found` ends
      // the walk, which then answers true. `read` reads a component's dependencies.
      const walkDependencies = (
        root: string,
        visit: (dependency: string) => 'enter' | 'skip' | 'found',
        read: (name: string) => string[] = readDependencies,
      ): boolean => {
        const frames = [{ dependencies: read(root), index: 0 }];
        while (frames.length > 0) {
          const frame = frames[frames.length - 1];
          if (frame.index === frame.dependencies.length) {
            frames.pop();
            continue;
          }
          const dependency = frame.dependencies[frame.index++];
          const step = visit(dependency);
          if (step === 'found') {
            return true;
          }
          if (step === 'enter') {
            frames.push({
              dependencies: read(dependency),
              index: 0,
            });
          }
        }
        return false;
      };
      const protectDependencies = (name: string, target: Set<string>): void => {
        walkDependencies(name, (dependency) => {
          if (target.has(dependency)) {
            return 'skip';
          }
          target.add(dependency);
          return 'enter';
        });
      };
      // Whether `owner` depends on `name`, down its chain, read fresh.
      const dependsOn = (owner: string, name: string): boolean => {
        const walked = new Set<string>();
        return walkDependencies(owner, (dependency) => {
          if (dependency === name) {
            return 'found';
          }
          if (walked.has(dependency)) {
            return 'skip';
          }
          walked.add(dependency);
          return 'enter';
        });
      };
      // Components a concurrent stop or start owned when the loop reached them, or whose
      // own stop this pass failed and left running. Their dependencies stay protected
      // only while that owner is still running, in flight, or has a start still unfinished:
      // one whose stop has since stalled releases them when haltOnStall is false;
      // otherwise that settled failure halts the remaining stops. A dependency skipped
      // on their account holds its own dependencies the
      // same way: the loop comes back to it only once that owner has settled, so until
      // then it may still be running on them.
      const concurrentOwners = new Set<string>();
      // The stalls recorded as the pass begins: a concurrent owner still stalled under
      // the same record - one with a forced start in flight, say, that then failed - has
      // not failed anew.
      const stallsAtPassStart = new Map(this.core.state.stalledComponents);
      const concurrentlyProtectedSkips = new Set<string>();
      // Dependencies the loop skipped to keep them up for startup work. Once that work
      // has settled - into a stall, say, with nothing left in progress - they were never
      // tried, not still stopping.
      const startProtectedSkips = new Set<string>();
      // Stalls recorded before the pass began that it leaves as they are: not retried (`retryStalled: false`), or retried with nothing
      // to run. No new failure, so they do not halt it; under `haltOnStall` their
      // dependencies stay up while they remain stalled, since the stop that stalled may
      // still be using them.
      // A force handler is caller code, its getter included: none is read once the
      // budget is spent, and a stall whose handler was not read is left as it is, since
      // this pass will retry nothing after its deadline. Not warned either way, as the
      // pass has no stop to run on it; held only under `haltOnStall`. Read only when
      // the warning phase or `haltOnStall` needs the answer: the retry reads it again.
      const stallsLeftAsFound = new Set<string>();
      if (shouldHaltOnStall || this.core.config.shutdownWarningTimeoutMS >= 0) {
        for (const name of stalledComponentNames) {
          if (
            !shouldRetryStalled ||
            isBudgetSpent() ||
            !this.core.componentStop.hasStalledRetryHandler(name)
          ) {
            stallsLeftAsFound.add(name);
          }
        }
      }
      const heldStalls = new Set<string>(
        shouldHaltOnStall ? stallsLeftAsFound : [],
      );
      // A stall whose force stop is still running - a retry that outlived an earlier
      // pass's deadline - is a stop in flight, not one this pass may start again: with
      // `retryStalled` off it is left alone, but its dependencies stay up until that
      // stop settles, as for any concurrent owner.
      for (const name of stalledComponentNames) {
        if (
          !shouldRetryStalled &&
          (this.core.state.componentStates.get(name) === 'force-stopping' ||
            this.core.claims.isInFlight(name))
        ) {
          concurrentOwners.add(name);
        }
      }
      const isHeldStallReleased = (owner: string): boolean =>
        !this.core.state.stalledComponents.has(owner);
      const isStartStillInProgress = (name: string): boolean =>
        isStartUnfinished(currentStarts.get(name)) ||
        this.core.claims.isInFlight(name);
      // Whether that work holds what `name` depends on up. A start the manager gave up on
      // is still in progress, and reported so, whether it holds anything or not.
      const isWorkHolding = (name: string): boolean =>
        this.core.claims.isInFlight(name) ||
        (isStartUnfinished(currentStarts.get(name)) &&
          !isReleased(currentStarts.get(name)));
      // An owner holds its dependencies until it settles: not running, and neither its
      // stop nor its start still in progress.
      const hasSettled = (owner: string): boolean =>
        !this.core.state.runningComponents.has(owner) && !isWorkHolding(owner);
      // Each registered instance's dependencies, read once for this pass's concurrent-owner
      // checks. The owners and their settling are judged fresh on every check, but what a
      // component depends on is not re-read: a `getDependencies()` that answers
      // differently on a later read is outside the library's guarantees (see
      // docs/design-scope.md), and re-reading every link on every check made a long protected
      // chain cost a read per link per candidate. Keyed by instance, looked up by name at
      // each read, so a component a stop or a sink replaced under the same name is read
      // as the new instance.
      const protectionDependencyReads = new Map<BaseComponent, string[]>();
      const readProtectionDependencies = (name: string): string[] => {
        const component = this.core.registry.getComponent(name);
        if (component === undefined) {
          return [];
        }
        let dependencies = protectionDependencyReads.get(component);
        if (dependencies === undefined) {
          // Through the pass's own reader, which reads nothing once the budget is spent.
          dependencies = readDependencies(name);
          protectionDependencyReads.set(component, dependencies);
        }
        return dependencies;
      };
      // One walk is shared by every owner within a check, and it ends as soon as it
      // reaches `name`.
      const isProtectedByConcurrentOwner = (name: string): boolean => {
        const walked = new Set<string>();
        const reaches = (from: string): boolean => {
          if (walked.has(from)) {
            return false;
          }
          walked.add(from);
          return walkDependencies(
            from,
            (dependency) => {
              if (dependency === name) {
                return 'found';
              }
              if (walked.has(dependency)) {
                return 'skip';
              }
              walked.add(dependency);
              return 'enter';
            },
            readProtectionDependencies,
          );
        };
        for (const owner of concurrentOwners) {
          if (!hasSettled(owner) && reaches(owner)) {
            return true;
          }
        }
        // A component this pass skipped - for a concurrent stop or for startup work -
        // still uses its own dependencies until this pass has stopped it. One that
        // stalled meanwhile holds them until this pass has retried it, when it retries
        // stalls, or, under `haltOnStall` without retries, for as long as it stays
        // stalled, as a stall found when the pass began does.
        for (const owners of [
          concurrentlyProtectedSkips,
          startProtectedSkips,
        ]) {
          for (const owner of owners) {
            if (
              (!hasSettled(owner) ||
                ((shouldHaltOnStall ||
                  (shouldRetryStalled &&
                    !isReleased(currentStarts.get(owner)))) &&
                  this.core.state.stalledComponents.has(owner) &&
                  !attemptedStopNames.has(owner))) &&
              reaches(owner)
            ) {
              return true;
            }
          }
        }
        for (const owner of heldStalls) {
          if (!isHeldStallReleased(owner) && reaches(owner)) {
            return true;
          }
        }
        return false;
      };
      // The global deadline, counted from when the pass was accepted, so the work
      // before this point - `shutdown-initiated` listeners, ordering, target selection -
      // is spent from it. It fires from its timer, or from `isPastDeadline()` at a stop
      // boundary when synchronous caller code has used the budget before the timer ran.
      let resolveTimeout: ((value: 'timeout') => void) | undefined;
      const fireTimeout = (): void => {
        // A pass a saved check error already ended has answered: its deadline no
        // longer fires.
        if (
          hasTimedOut ||
          resolveTimeout === undefined ||
          failureCheckError !== null
        ) {
          return;
        }
        hasTimedOut = true;
        noteLastLook();
        resolveTimeout('timeout');
        pass.notifyFailure();
        this.core.logger.warn(
          'Shutdown timeout exceeded, halting further stop attempts',
          { params: { timeoutMS: effectiveTimeout } },
        );
      };
      isPastDeadline = (): boolean => {
        // Ended by a saved check error, the pass is over as if past its deadline.
        if (failureCheckError !== null) {
          return true;
        }
        if (
          !hasTimedOut &&
          effectiveTimeout > 0 &&
          Date.now() - startTime >= effectiveTimeout
        ) {
          fireTimeout();
        }
        return hasTimedOut;
      };
      const timeoutPromise =
        effectiveTimeout > 0
          ? new Promise<'timeout'>((resolve) => {
              resolveTimeout = resolve;
              timeoutHandle = setTimeout(
                fireTimeout,
                Math.max(0, effectiveTimeout - (Date.now() - startTime)),
              );
            })
          : null;
      pass.deadline = timeoutPromise ?? undefined;

      // Preserve a configuration refusal on the aggregate result as well as the log.
      // It leaves the component running; it is not a fabricated stall or a crash.
      // On the pass, so a joined start's own stop records its refusal there too.
      const { invalidOptionsRefusals } = pass;
      // Components a `haltOnStall` break left behind without trying to stop them. Still
      // running at the end, they are reported apart from the stops that actually failed:
      // naming them under "Failed to stop" said their `stop()` had run and failed.
      const haltSkippedNames = new Set<string>();
      // Components whose stop this pass actually ran. A dependency skipped to keep it
      // available for a component still up after a failed stop never is: still running
      // at the end, it is reported under "Not attempted" too, not as a failed stop.
      const attemptedStopNames = new Set<string>();

      const canReleaseStartupDependencies = (name: string): boolean => {
        const state = this.core.state.componentStates.get(name);
        return (
          ((allowStopWithPendingStarts &&
            currentStarts.get(name)?.rawStartPending === true) ||
            isReleased(currentStarts.get(name))) &&
          state !== 'stopping' &&
          state !== 'force-stopping' &&
          !this.core.state.stalledComponents.has(name)
        );
      };

      // Re-read at each stop boundary, including after logging: a stable startup state
      // does not imply stable dependencies. Only the concurrent-owner check keeps one read
      // for the pass (`readProtectionDependencies()`), since it runs for every candidate.
      // Recomputed from the current state rather than accumulated: a start whose
      // cleanup or stall has since settled no longer holds its dependencies, and the
      // loop goes on to stop them. Before the join only the override protects them -
      // without it the loop joins the starts first - and after it, the starts the join
      // left unfinished do too.
      // A start's stall holds its dependencies under `haltOnStall`, and otherwise only
      // until the pass has retried it - not at all without `retryStalled`. Once the
      // retry has failed too, they are released as a concurrent stop's are: the pass
      // goes on to stop them. Nor does one hold them that the pass cannot retry, as a
      // forced start of it the manager gave up on is still running.
      const isStallHoldingDependencies = (name: string): boolean =>
        this.core.state.stalledComponents.has(name) &&
        (shouldHaltOnStall ||
          (shouldRetryStalled &&
            !attemptedStopNames.has(name) &&
            !isReleased(currentStarts.get(name))));
      const refreshProtectedDependencies = (): void => {
        const currentProtection = new Set<string>();
        // Without the override, only the starts the join left unfinished: before the
        // join there are none, and a stop boundary walks nothing.
        const protectingStarts = allowStopWithPendingStarts
          ? startingAtPassStart
          : joinProtectedStarts;
        for (const name of protectingStarts) {
          if (
            !canReleaseStartupDependencies(name) &&
            (isWorkHolding(name) || isStallHoldingDependencies(name))
          ) {
            protectDependencies(name, currentProtection);
          }
        }
        // Another `start()` call still running keeps its own component up too. Not with
        // the override, which releases what pending starts depend on.
        if (!allowStopWithPendingStarts) {
          for (const settlement of otherRunningStarts()) {
            if (!isReleased(settlement)) {
              currentProtection.add(settlement.name);
              protectDependencies(settlement.name, currentProtection);
            }
          }
        }
        protectedDependencies.clear();
        for (const name of currentProtection) {
          protectedDependencies.add(name);
        }
      };

      // Create shutdown operation
      const shutdownOperation = async () => {
        // First, before the warning phase and any wait: the sooner a start learns of the
        // shutdown, the sooner it can settle and release what the pass is holding up.
        if (shouldAbortPendingStarts) {
          this.interruptPendingStarts(
            startingAtPassStart,
            currentStarts,
            requestingStarts,
            method,
            otherRunningStarts(),
          );
        }
        // A synchronous requester may reject at once after asking. Let that settle before
        // deciding whom to warn, as the join below does before deciding whom to wait for:
        // a start that has settled holds nothing up, so its dependencies are warned and
        // stopped like any other.
        if ([...requestingStarts].some((start) => !start.didSettle)) {
          await sleep(0);
        }
        const startupDependencies = new Set<string>();
        // The components other running `start()` calls are of, and what they depend on:
        // ordered after unrelated work, as the starts the pass joins are. Only the order:
        // what each waits for and protects is read fresh where the loop reaches it.
        const runningStartComponents = new Set<string>();
        const warningExcluded = new Set<string>();
        const lateWarnings = new Set<string>();
        for (const settlement of otherRunningStarts()) {
          runningStartComponents.add(settlement.name);
          protectDependencies(settlement.name, runningStartComponents);
          // One the manager gave up on is not waited for, so what it holds up is known
          // now to stay up: not asked to drain, as for a current one below.
          if (
            shouldHaltOnStall &&
            !allowStopWithPendingStarts &&
            !shouldWaitForAbandonedStarts &&
            isGivenUp(settlement)
          ) {
            warningExcluded.add(settlement.name);
            protectDependencies(settlement.name, warningExcluded);
          }
        }
        for (const name of startingAtPassStart) {
          // Retain the join boundary even for released starts: warning callbacks
          // can let startup finish and begin cleanup before we reach its dependencies.
          protectDependencies(name, startupDependencies);
          const settlement = currentStarts.get(name);
          if (
            shouldHaltOnStall &&
            settlement !== undefined &&
            isSkippedTimedOutStart(settlement) &&
            !canReleaseStartupDependencies(name)
          ) {
            protectDependencies(name, warningExcluded);
          }
          // A start that requested this shutdown, synchronously or through its own
          // `lifecycle` handle, is not waited for and may still use its dependencies,
          // so they stay up: not asked to drain, as for a held stall below. Only while
          // the pass really keeps them: not once that start has settled, nor with
          // `allowStopWithPendingStarts`, which stops them all the same.
          const requester = this.core.registry.getComponent(name);
          if (
            ((settlement !== undefined && requestingStarts.has(settlement)) ||
              (requester !== undefined &&
                requestingComponents.has(requester))) &&
            isWorkHolding(name) &&
            !canReleaseStartupDependencies(name)
          ) {
            protectDependencies(name, warningExcluded);
          }
        }
        // Likewise a component whose own `stop()` requested this shutdown through its
        // handle: the pass does not wait for that stop, and keeps what it depends on up
        // until it settles.
        for (const name of shutdownOrder) {
          const requester = this.core.registry.getComponent(name);
          const state = this.core.state.componentStates.get(name);
          if (
            requester !== undefined &&
            requestingComponents.has(requester) &&
            (state === 'stopping' || state === 'force-stopping')
          ) {
            protectDependencies(name, warningExcluded);
          }
        }
        // A stall the pass leaves as it found it is not warned: nothing this pass runs
        // will stop it. It holds its dependencies for as long as it stays stalled, so
        // they are expected to stay up too. One that clears before the loop ends
        // releases them to be stopped, each warned just before its stop.
        for (const name of heldStalls) {
          warningExcluded.add(name);
          protectDependencies(name, warningExcluded);
        }
        // Up only until its automatic stop: warned just before this pass stops it, if
        // that stop is refused for a dependent.
        for (const name of runningComponentsToStop) {
          if (this.core.componentAccess.isLateStartCleanupPending(name)) {
            warningExcluded.add(name);
          }
        }
        // These dependencies are already known to remain available this pass.
        // Do not ask them to drain before deciding to preserve them.
        // Skipped when setup has already spent the budget.
        if (!isPastDeadline()) {
          // Bounded by the pass's deadline, too, read from the clock as the phase
          // arms its own: the phase announces its outcomes by then, however long the
          // hook reads and listeners before its timer took.
          // Stalls are warned only when the pass will retry them: recorded as it began,
          // with a force handler to run. One that arose since - during the yield above,
          // say - is retried without a warning, as any stall that arises during the pass.
          warningPhase = this.runShutdownWarningPhase(
            runningComponentsToStop.filter(
              (name) =>
                !warningExcluded.has(name) &&
                !stallsLeftAsFound.has(name) &&
                (!this.core.state.stalledComponents.has(name) ||
                  this.core.state.stalledComponents.get(name) ===
                    stallsAtPassStart.get(name)),
            ),
            this.core.config.shutdownWarningTimeoutMS,
            effectiveTimeout > 0 ? startTime + effectiveTimeout : undefined,
          );
          // Left off the list because the pass meant to keep them up. One released
          // since - its requesting start or stop settled during the phase, or its
          // stall cleared - and still running is warned just before the loop stops it.
          for (const name of runningComponentsToStop) {
            if (warningExcluded.has(name)) {
              lateWarnings.add(name);
            }
          }
          await warningPhase;
        }
        // Which starts in flight as the pass began use each component - itself, or down
        // its dependencies - read once, after the warning phase and its callbacks, with
        // each component's dependencies read once: the stop loop joins only the starts
        // that use the component it is about to stop. `pendingStartUses` counts those
        // whose join is not over yet, so readiness is a lookup.
        const startsUsing = new Map<string, string[]>();
        const usesOfStart = new Map<string, string[]>();
        const pendingStartUses = new Map<string, number>();
        const startDependencyReads = new Map<string, string[]>();
        const readDependenciesOnce = (name: string): string[] => {
          let dependencies = startDependencyReads.get(name);
          if (dependencies === undefined) {
            dependencies = readDependencies(name);
            startDependencyReads.set(name, dependencies);
          }
          return dependencies;
        };
        for (const startName of startingAtPassStart) {
          const used = [startName];
          const seen = new Set<string>(used);
          walkDependencies(
            startName,
            (dependency) => {
              if (seen.has(dependency)) {
                return 'skip';
              }
              seen.add(dependency);
              used.push(dependency);
              startupDependencies.add(dependency);
              return 'enter';
            },
            readDependenciesOnce,
          );
          usesOfStart.set(startName, used);
          for (const component of used) {
            const starts = startsUsing.get(component);
            if (starts === undefined) {
              startsUsing.set(component, [startName]);
            } else {
              starts.push(startName);
            }
            pendingStartUses.set(
              component,
              (pendingStartUses.get(component) ?? 0) + 1,
            );
          }
        }
        // How many times the joins below have waited on startup work: the final joins
        // go back to skipped dependencies only after one of them has.
        let joinedStartWork = 0;
        // Each start in flight as the pass began is joined on its own, all of them begun
        // together at the first join; `finishedStartJoins` holds those whose join is over.
        const startJoins = new Map<string, Promise<void>>();
        const finishedStartJoins = new Set<string>();
        // The yield for a synchronous requester's settlement, taken once, before the
        // first join begins.
        let requesterYield: Promise<void> | null = null;
        let didBeginStartJoins = false;
        // The one notice every wait of the scheduler subscribes to: renewed after each
        // change that can release work - a start join ending, or a change the manager's
        // state reports (`notifyChange()`): a stop or a start settling, a stall recorded
        // or cleared, a late start's cleanup beginning or ending. Woken once per batch of
        // changes, a turn after the first.
        let wakeOnChange = (): void => {};
        let nextChange = new Promise<void>((resolve) => {
          wakeOnChange = resolve;
        });
        let isChangeNoticeQueued = false;
        // How many changes have been noted: readiness can differ after each.
        let changeCount = 0;
        const noteChange = (): void => {
          changeCount++;
          if (isChangeNoticeQueued) {
            return;
          }
          isChangeNoticeQueued = true;
          queueMicrotask(() => {
            isChangeNoticeQueued = false;
            const wake = wakeOnChange;
            nextChange = new Promise<void>((resolve) => {
              wakeOnChange = resolve;
            });
            wake();
          });
        };
        // What to look at again for a skip or a stall to retry: the components a change
        // named, and what each depends on, which its change can release - down the chain
        // through any link already down, which reports no change of its own; and those a
        // start join that ended used. Everything, the first time.
        const changedNames = new Set<string>();
        const dirtyRetries = new Set<string>();
        let isEveryRetryDirty = true;
        pass.notifyChange = (name: string): void => {
          changedNames.add(name);
          noteChange();
        };
        const noteStartJoinFinished = (startName: string): void => {
          finishedStartJoins.add(startName);
          for (const component of usesOfStart.get(startName) ?? []) {
            pendingStartUses.set(
              component,
              (pendingStartUses.get(component) ?? 1) - 1,
            );
            dirtyRetries.add(component);
          }
          noteChange();
        };
        // The component whose failure halts the pass under `haltOnStall`: a concurrent
        // owner stalled anew, or a stop under this pass that the pass's own loop did not
        // run - a start's own stop once it came up under the pass, or a late start's
        // cleanup - that failed and left its component running or stalled. Not one whose
        // start is still in progress: that is still startup work, not a stop that failed.
        // Each check reads only the stalls recorded and the failed stops met during the
        // pass, and drops those since resolved: a clean pass does no work here per
        // component.
        // The saved check error (`failureCheckError`), thrown inside the pass by
        // `throwSavedCheckError()`: first thing in every wait and every halting check,
        // and once more as the operation ends.
        const throwSavedCheckError = (): void => {
          if (failureCheckError !== null) {
            throw failureCheckError.error;
          }
        };
        const scanForHaltingFailure = (): string | undefined => {
          // A pass past its deadline is over: it halts for nothing more. The clock is
          // read too, as continuations can run past the deadline before its timer does.
          if (!shouldHaltOnStall || isPastDeadline()) {
            return undefined;
          }
          // Any stall recorded since the pass began is a new failure, whoever's stop
          // it was: the pass's own, a concurrent owner's - including one the loop has
          // not reached yet - or a start's own stop begun under an earlier pass.
          for (const name of pass.newStalls) {
            const stall = this.core.state.stalledComponents.get(name);
            // One that has recovered since is no new failure, and is not checked again.
            if (stall === undefined) {
              pass.newStalls.delete(name);
              continue;
            }
            if (
              stall !== stallsAtPassStart.get(name) &&
              !isStartStillInProgress(name)
            ) {
              return name;
            }
          }
          for (const name of pass.unsettledFailedStops) {
            if (isStartStillInProgress(name)) {
              continue;
            }
            if (
              this.core.state.stalledComponents.has(name) ||
              isRunningByRecord(this.core, name)
            ) {
              return name;
            }
            // Stopped since, by a later stop: no failure left to halt for.
            pass.unsettledFailedStops.delete(name);
          }
          return undefined;
        };
        // The scan reads live state through caller code (`isComponentRunning()`), which
        // can run past the deadline: a failure found then is not the pass's to halt for.
        const findHaltingFailure = (): string | undefined => {
          throwSavedCheckError();
          const failure = scanForHaltingFailure();
          return failure !== undefined && isPastDeadline()
            ? undefined
            : failure;
        };
        // Waits of the pass on work it does not own - a start, a cleanup, a concurrent
        // stop - end early under `haltOnStall` once a failure would halt it: a start
        // with no deadline, say, must not hold the pass after a stop under it failed.
        let failureWaiters: (() => void)[] = [];
        // Woken only once there is a reason to end their waits - a failure that halts
        // the pass, or its deadline - checked once per batch of notices, so a settling
        // start does not wake every wait to subscribe again. The check reads caller code
        // (`isComponentRunning()`) outside the pass's own error handling: an error it
        // throws is kept, and every wait is woken, so the pass's next check throws it
        // inside the pass, which answers it as any other.
        let isFailureCheckQueued = false;
        pass.notifyFailure = (): void => {
          if (isFailureCheckQueued || failureWaiters.length === 0) {
            return;
          }
          isFailureCheckQueued = true;
          queueMicrotask(() => {
            isFailureCheckQueued = false;
            let shouldWake: boolean;
            try {
              shouldWake =
                isPastDeadline() || findHaltingFailure() !== undefined;
            } catch (error) {
              if (failureCheckError === null) {
                failureCheckError = { error };
                // Ends the pass as its deadline does: its last look is now.
                noteLastLook();
                rejectFailedCheck(error);
              }
              shouldWake = true;
            }
            if (!shouldWake) {
              return;
            }
            const waiters = failureWaiters;
            failureWaiters = [];
            for (const wake of waiters) {
              wake();
            }
          });
        };
        // Resolves once `work` settles, or, under `haltOnStall`, once a halting failure
        // is found. Returns whether it ended for that failure.
        const waitUnlessHalted = async (
          work: Promise<unknown>,
        ): Promise<boolean> => {
          let isDone = false;
          const done = work.then(
            () => {
              isDone = true;
            },
            () => {
              isDone = true;
            },
          );
          while (!isDone) {
            throwSavedCheckError();
            // Past its deadline the pass waits on nothing more either.
            if (isPastDeadline() || findHaltingFailure() !== undefined) {
              return true;
            }
            await Promise.race([
              done,
              new Promise<void>((resolve) => {
                failureWaiters.push(resolve);
              }),
            ]);
          }
          return false;
        };
        // Joins the start in flight as the pass began at `index` in `startingAtPassStart`.
        // A failure that would halt the pass ends its wait early, as it ends every wait.
        const joinStart = async (index: number): Promise<void> => {
          // A startup timeout can abandon an unresolved start while this join waits on
          // it - with or without a shutdown deadline. One abandoned mid-join is then
          // treated as one already abandoned when the pass began: the pass stops
          // waiting rather than spend the rest of its budget on a raw `start()` that
          // may never settle. `waitForAbandonedStarts` opts back into waiting for
          // both, within the budget.
          const settlement = startsToJoin[index];
          // Do not spend another shutdown budget on an already abandoned
          // start. Recovery already underway at this join is still awaited.
          if (
            settlement &&
            // The explicit override spends the budget on stops, not waiting for
            // unresolved starts. Cleanup already underway at this join is awaited;
            // cleanup beginning after it is protected until a later shutdown pass.
            !canReleaseStartupDependencies(settlement.name) &&
            // A stall's forced start keeps its dependencies protected, but with the
            // override its raw `start()` is not waited for either.
            !(allowStopWithPendingStarts && settlement.rawStartPending) &&
            !requestingStarts.has(settlement) &&
            !isSkippedTimedOutStart(settlement)
          ) {
            if (shouldWaitForAbandonedStarts) {
              // Settled with `start()` still running: a component that owns its
              // late-start cleanup leaves the manager nothing to own once it times
              // out. The option waits for `start()` itself all the same. A late
              // success hands the component to recovery, whose stop of it must end
              // before its dependencies are stopped.
              if (
                !(await waitUnlessHalted(settlement.promise)) &&
                !(
                  settlement.rawStartPending &&
                  (await waitUnlessHalted(settlement.rawStartDone))
                ) &&
                settlement.recovery
              ) {
                await waitUnlessHalted(settlement.recovery);
              }
            } else if (!settlement.recovery || settlement.isAwaitingLateStart) {
              // Abandonment does not release cleanup already underway. The raw
              // start may have settled while the timeout notification was delivered.
              if (
                !(await waitUnlessHalted(
                  Promise.race([settlement.promise, settlement.abandoned]),
                )) &&
                settlement.recovery &&
                !settlement.isAwaitingLateStart
              ) {
                await waitUnlessHalted(settlement.promise);
              }
            } else {
              await waitUnlessHalted(settlement.promise);
            }
          }
          if (isPastDeadline()) {
            return;
          }
          const startName = startingAtPassStart[index];
          // A stall this pass retries once its forced start has settled is the stop
          // loop's to stop, not unfinished startup: protecting its dependencies here
          // would leave them running after that retry stopped it.
          if (
            shouldRetryStalled &&
            stalledComponentNames.has(startName) &&
            !isStartStillInProgress(startName)
          ) {
            return;
          }
          if (
            isStartStillInProgress(startName) ||
            this.core.state.stalledComponents.has(startName)
          ) {
            // One that releases its dependencies now can still come up before they are
            // stopped, and its cleanup then holds them: `refreshProtectedDependencies()`
            // judges each again at every stop.
            joinProtectedStarts.add(startName);
            // The override releases dependencies, not ownership or accounting of
            // unfinished startup. Existing late-completion handling remains responsible.
            stoppingComponents.add(startName);
          }
        };
        // Begins every start join at once, after a synchronous requester's settlement
        // drains: one may reject immediately after asking to exit, and must not be
        // joined while its hook awaits this pass.
        const beginStartJoins = async (): Promise<void> => {
          // A pass past its deadline has answered: it begins no wait that would hold
          // it on a start that may never settle.
          if (isPastDeadline()) {
            return;
          }
          requesterYield ??= [...requestingStarts].some(
            (start) => !start.didSettle,
          )
            ? sleep(0)
            : Promise.resolve();
          await requesterYield;
          if (
            isPastDeadline() ||
            startJoins.size === startingAtPassStart.length
          ) {
            return;
          }
          if (!didBeginStartJoins) {
            didBeginStartJoins = true;
            joinedStartWork++;
          }
          for (const [index, startName] of startingAtPassStart.entries()) {
            if (startJoins.has(startName)) {
              continue;
            }
            // Nor once the pass is over partway - its deadline passed, or a failure
            // halted it: the starts not joined yet are not subscribed to. A failure that
            // clears again lets the pass go on, and the next call joins them: a start
            // with no join is never counted as joined.
            if (isPastDeadline() || findHaltingFailure() !== undefined) {
              break;
            }
            const join = joinStart(index).finally(() => {
              noteStartJoinFinished(startName);
            });
            // Awaited by whichever join needs it, which reports its failure.
            void join.catch(() => {});
            startJoins.set(startName, join);
          }
        };
        // Whether every start that uses `name` has been joined, so the loop can stop it
        // now: none of them uses it, or each join is over. A lookup of the uses recorded
        // after the warning phase, so it walks no dependencies.
        const areStartJoinsDone = (name: string): boolean =>
          (pendingStartUses.get(name) ?? 0) === 0;
        // Joins the starts in flight as the pass began that use `name`, itself or down
        // their dependencies - every one when no name is given - before `name` is
        // stopped. Each start is joined on its own, so an unrelated start, however slow,
        // does not hold up a dependency it does not use. With
        // `allowStopWithPendingStarts` the joins wait for no pending start, only for a
        // cleanup already under way as they began, all at the first join.
        const joinStarts = async (name?: string): Promise<void> => {
          await beginStartJoins();
          const starts =
            name === undefined
              ? startingAtPassStart
              : (startsUsing.get(name) ?? []);
          for (const startName of starts) {
            await startJoins.get(startName);
          }
          refreshProtectedDependencies();
        };
        // The next candidate for the stop loop when none on its list has its start joins
        // all over yet. Looked for again once the joins have begun and after each change,
        // until one is ready; when none is, what else is eligible is added to the list
        // (`addEligible`) before the loop waits. -1 when the pass is over - past its
        // deadline or halted - or when nothing is left to wait for: no join, and no
        // startup work holding a candidate (`isAnyHeld`).
        const waitForReadyCandidate = async (
          findReady: () => number,
          addEligible: () => boolean,
          isAnyHeld: () => boolean,
        ): Promise<number> => {
          for (;;) {
            if (isPastDeadline()) {
              return -1;
            }
            await beginStartJoins();
            // Read with no wait between this look and the next subscription, so a change
            // made while the joins begin, or while the last stop ran, is never missed.
            const position = findReady();
            if (position !== -1 || isPastDeadline()) {
              return position;
            }
            if (addEligible()) {
              continue;
            }
            // Nothing left to wait for: no join pending, and none passed by for startup
            // work that is still running.
            if (finishedStartJoins.size === startJoins.size && !isAnyHeld()) {
              return -1;
            }
            if (await waitUnlessHalted(nextChange)) {
              return -1;
            }
          }
        };

        // Every other running `start()` call of `name`, or of a component depending on
        // it - every one when no name is given: waited for before `name` is stopped, so
        // a stop does not run beside it on the same instance or under it. Not one the
        // manager gave up on - before the pass or while it waits - unless the pass waits
        // for abandoned starts: that one is reported in progress. Not with the override either, which stops without
        // waiting for pending starts.
        // A late start's cleanup that is stopping `name`, or a component depending on
        // it, runs beside the pass - its start may have come up mid-pass. Its stop ends
        // before anything under it is stopped, within the pass's budget. (With
        // `allowStopWithPendingStarts` the pass waits for none of it: dependencies of a
        // cleanup that begins between stops stay up while it runs, and the pass reports
        // it incomplete. One that has ended by the time the pass goes back to skipped
        // dependencies no longer holds them.) Not a cleanup whose component requested this pass: its stop may
        // be awaiting it.
        const joinActiveCleanups = async (name?: string): Promise<void> => {
          for (const [cleanupName, cleanupEnded] of this.core.lateStartRecovery
            .activeCleanups) {
            // A pass past its deadline has answered: it walks no more caller code.
            if (isPastDeadline()) {
              return;
            }
            const cleanupComponent =
              this.core.registry.getComponent(cleanupName);
            if (
              cleanupComponent !== undefined &&
              requestingComponents.has(cleanupComponent)
            ) {
              continue;
            }
            if (
              name === undefined ||
              cleanupName === name ||
              dependsOn(cleanupName, name)
            ) {
              joinedStartWork++;
              await waitUnlessHalted(
                timeoutPromise === null
                  ? cleanupEnded
                  : Promise.race([cleanupEnded, timeoutPromise]),
              );
              if (isPastDeadline() || findHaltingFailure() !== undefined) {
                return;
              }
            }
          }
        };

        const joinRunningStarts = async (name?: string): Promise<void> => {
          if (
            allowStopWithPendingStarts ||
            findHaltingFailure() !== undefined
          ) {
            return;
          }
          await joinActiveCleanups(name);
          if (isPastDeadline() || findHaltingFailure() !== undefined) {
            return;
          }
          for (const settlement of otherRunningStarts()) {
            if (isPastDeadline()) {
              return;
            }
            if (
              (shouldWaitForAbandonedStarts || !isGivenUp(settlement)) &&
              (name === undefined ||
                settlement.name === name ||
                dependsOn(settlement.name, name))
            ) {
              joinedStartWork++;
              // An abandoned start that came up late is stopped by its recovery, which
              // runs beside the pass: waited for too, before anything under it stops.
              if (
                !(await waitUnlessHalted(
                  shouldWaitForAbandonedStarts
                    ? settlement.rawStartSettled
                    : Promise.race([
                        settlement.rawStartSettled,
                        settlement.abandoned,
                      ]),
                )) &&
                shouldWaitForAbandonedStarts &&
                settlement.recovery
              ) {
                await waitUnlessHalted(settlement.recovery);
              }
              if (isPastDeadline() || findHaltingFailure() !== undefined) {
                return;
              }
            }
          }
        };

        // Keep reverse dependency order within each group, but drain unrelated
        // work before a start join can consume the remaining shutdown budget.
        const needsStartJoin = (name: string): boolean =>
          currentStarts.has(name) ||
          startupDependencies.has(name) ||
          runningStartComponents.has(name);
        const stopOrder = [
          ...runningComponentsToStop.filter((name) => !needsStartJoin(name)),
          ...runningComponentsToStop.filter(needsStartJoin),
        ];
        // Whether `name` must stay up for now: a dependency of startup work, or of a
        // concurrent owner still in progress. Recorded as still in progress if so.
        // Running components this pass never had on its list. Recomputed only when a
        // component has been marked running since the last read, so a deep registry is
        // not scanned for every candidate.
        let outsidePlan: string[] = [];
        let outsidePlanMark = -1;
        const runningOutsidePlan = (): readonly string[] => {
          if (outsidePlanMark !== this.core.state.runningComponentsMarked) {
            outsidePlanMark = this.core.state.runningComponentsMarked;
            outsidePlan = [...this.core.state.runningComponents].filter(
              (running) => !plannedStopNames.has(running),
            );
          }
          return outsidePlan;
        };
        const isSkippedForProtection = (name: string): boolean => {
          if (!isKeptUpForProtection(name)) {
            return false;
          }
          // Kept up by this pass, but another caller may already be taking it down - an
          // `unregisterComponent()` that forces the stop, say. That stop is waited for
          // after the loop, as any concurrent stop is, rather than reported unfinished.
          const state = this.core.state.componentStates.get(name);
          if (state === 'stopping' || state === 'force-stopping') {
            concurrentOwners.add(name);
          }
          return true;
        };
        const isKeptUpForProtection = (name: string): boolean => {
          refreshProtectedDependencies();
          if (protectedDependencies.has(name)) {
            stoppingComponents.add(name);
            startProtectedSkips.add(name);
            return true;
          }
          if (isProtectedByConcurrentOwner(name)) {
            stoppingComponents.add(name);
            concurrentlyProtectedSkips.add(name);
            return true;
          }
          // A dependent the manager still records running that this pass never had on
          // its list - a late start that came up mid-pass and whose cleanup could not
          // stop it, say - keeps `name` up, as a concurrent owner does.
          for (const running of runningOutsidePlan()) {
            if (
              running !== name &&
              this.core.state.runningComponents.has(running) &&
              dependsOn(running, name)
            ) {
              concurrentOwners.add(running);
              stoppingComponents.add(name);
              concurrentlyProtectedSkips.add(name);
              return true;
            }
          }
          return false;
        };
        // A component another stop is taking down - not one of this pass's - is waited
        // for after the loop, and its dependencies held until then.
        const noteStopInProgress = (name: string): void => {
          const state = this.core.state.componentStates.get(name);
          if (state === 'stopping' || state === 'force-stopping') {
            stoppingComponents.add(name);
            concurrentOwners.add(name);
            concurrentlyProtectedSkips.add(name);
          }
        };
        // The skips to go back to, in shutdown order, so each goes before what it depends
        // on. Besides the skips, a start in flight as the pass began that is stalled once
        // its startup work has settled, and that the pass has not tried, is retried too:
        // one whose automatic stop stalled after the loop passed it, or before the loop
        // ever had it on its list, and a stall the loop skipped while its forced start was
        // pending, which has since failed. So is one still running once its startup work
        // has settled: its automatic stop was refused for a dependent still active then,
        // and the pass stops it now that its dependents have had their turn.
        const isReleasedSkip = (name: string): boolean =>
          !attemptedStopNames.has(name) &&
          ((currentStarts.has(name) &&
            this.core.state.runningComponents.has(name) &&
            !isStartStillInProgress(name) &&
            isRunningByRecord(this.core, name)) ||
            ((startProtectedSkips.has(name) ||
              concurrentlyProtectedSkips.has(name)) &&
              (this.core.state.runningComponents.has(name) ||
                (shouldRetryStalled &&
                  this.core.state.stalledComponents.has(name)))) ||
            (shouldRetryStalled &&
              currentStarts.has(name) &&
              this.core.state.stalledComponents.has(name) &&
              !isStartStillInProgress(name)));
        const findReleasedSkips = (): string[] =>
          shutdownOrder.filter(isReleasedSkip);
        const shutdownPositions = new Map(
          shutdownOrder.map((name, at) => [name, at] as const),
        );
        // Whether startup work the stop loop waits for before stopping `name` is still
        // running: a late start's cleanup, or another running `start()`, of it or of a
        // component depending on it - as `joinRunningStarts()` joins them.
        // Worked out once per change for the looks at candidates: everything the running
        // work reaches, its dependency lists read fresh. A list that changes with no
        // change reported is outside what the pass follows (docs/design-scope.md).
        // Whatever it no longer holds is looked at again for a retry.
        let heldByRunningWork = new Set<string>();
        let heldAtChange = -1;
        const refreshHeldByRunningWork = (): void => {
          if (allowStopWithPendingStarts || heldAtChange === changeCount) {
            return;
          }
          heldAtChange = changeCount;
          const roots: string[] = [];
          for (const cleanupName of this.core.lateStartRecovery.activeCleanups.keys()) {
            const cleanupComponent =
              this.core.registry.getComponent(cleanupName);
            if (
              cleanupComponent === undefined ||
              !requestingComponents.has(cleanupComponent)
            ) {
              roots.push(cleanupName);
            }
          }
          for (const settlement of otherRunningStarts()) {
            if (shouldWaitForAbandonedStarts || !isGivenUp(settlement)) {
              roots.push(settlement.name);
            }
          }
          // Read fresh, as the join reads them, so a dependency the work gained mid-pass
          // holds its component here too.
          const held = new Set<string>();
          for (const root of roots) {
            held.add(root);
            walkDependencies(
              root,
              (dependency) => {
                if (held.has(dependency)) {
                  return 'skip';
                }
                held.add(dependency);
                return 'enter';
              },
              readDependencies,
            );
          }
          for (const released of heldByRunningWork) {
            if (!held.has(released)) {
              dirtyRetries.add(released);
            }
          }
          heldByRunningWork = held;
        };
        const isHeldByRunningWork = (name: string): boolean => {
          if (allowStopWithPendingStarts) {
            return false;
          }
          refreshHeldByRunningWork();
          return heldByRunningWork.has(name);
        };
        // While the pass would otherwise wait on starts, the skips and stall retries no
        // start still pending uses go now - a start that came up mid-pass, a stall its
        // automatic stop left, a dependency another caller's stop or a start held -
        // rather than after starts that do not use them. In shutdown order, and not one
        // still on the running loop's list (`isListed`): that loop reaches it. Only those
        // a change has touched since the last look are looked at, so a look costs what
        // changed, not the whole pass. None held by startup work the loop would wait for.
        const takeEligibleRetries = (
          isListed: (name: string) => boolean,
        ): string[] => {
          // Nothing the pass skipped and no start it began with: nothing to go back to,
          // and no dependency list is read to find it.
          if (
            currentStarts.size === 0 &&
            startProtectedSkips.size === 0 &&
            concurrentlyProtectedSkips.size === 0
          ) {
            changedNames.clear();
            dirtyRetries.clear();
            return [];
          }
          // What running work let go since the last look is looked at too.
          refreshHeldByRunningWork();
          // Each component's dependencies are walked once per look, however many changes
          // reach it. A running link stops on its own and reports that change, so the
          // walk goes no further past it unless it changed itself. Not needed when every
          // candidate is looked at anyway.
          if (!isEveryRetryDirty) {
            const expanded = new Set<string>();
            const toExpand: string[] = [];
            for (const changed of changedNames) {
              dirtyRetries.add(changed);
              toExpand.push(changed);
            }
            for (
              let next = toExpand.pop();
              next !== undefined;
              next = toExpand.pop()
            ) {
              if (expanded.has(next)) {
                continue;
              }
              expanded.add(next);
              // Read fresh: a start that settles releases what its list names now.
              for (const dependency of readDependencies(next)) {
                dirtyRetries.add(dependency);
                if (
                  !expanded.has(dependency) &&
                  !this.core.state.runningComponents.has(dependency)
                ) {
                  toExpand.push(dependency);
                }
              }
            }
          }
          changedNames.clear();
          const candidates = isEveryRetryDirty
            ? shutdownOrder
            : [...dirtyRetries]
                .filter((name) => shutdownPositions.has(name))
                .sort(
                  (first, second) =>
                    (shutdownPositions.get(first) ?? 0) -
                    (shutdownPositions.get(second) ?? 0),
                );
          isEveryRetryDirty = false;
          dirtyRetries.clear();
          return candidates.filter(
            (name) =>
              !isListed(name) &&
              areStartJoinsDone(name) &&
              isReleasedSkip(name) &&
              !isHeldByRunningWork(name),
          );
        };
        // Returns true when the pass must stop here: its deadline passed, or a failure
        // halted it under `haltOnStall`. A deadline is logged once, when it fires: the
        // loop can reach it after the pass has answered, and is silent then.
        const runStopLoop = async (
          initialNames: readonly string[],
        ): Promise<boolean> => {
          // The candidates, in order: those the loop was given, then any skip or stall
          // retry added once nothing given is ready (`addEligible`), so one loop stops
          // both and a halt in either ends it.
          const names = [...initialNames];
          // When the loop last yielded below. Not reset by an awaited stop or join: one
          // can settle on microtasks alone, or after synchronous caller code, without a
          // timer ever running, so only this yield is known to have let them run.
          let sliceStartedAt = Date.now();
          // Candidates are taken in order from `cursor`, and now and then one further on
          // ahead of it (`taken`). The first whose start joins are all over goes next, in
          // shutdown order. That keeps reverse dependency order: a component a start uses
          // has every component that depends on it used by that start too. Picked with
          // no wait when one is ready, so a stop follows the last as soon as it can.
          const taken = new Set<number>();
          let cursor = 0;
          // Where the next look for a ready candidate resumes: the ones before it were
          // not ready, and stay so until another start join ends.
          let scanFrom = 0;
          let scannedAtChange = -1;
          // Whether the last look passed one by only for startup work still running on
          // it: a late start's cleanup, or another running `start()`.
          let didPassHeld = false;
          // Ready: every start join that uses it over, and no startup work the loop would
          // wait for before stopping it still running - so a component held that way
          // waits its turn while one after it goes. What holds it holds everything it
          // depends on too, so reverse dependency order is kept.
          const isReady = (candidate: string): boolean =>
            areStartJoinsDone(candidate) && !isHeldByRunningWork(candidate);
          const findReady = (): number => {
            if (scannedAtChange !== changeCount) {
              scannedAtChange = changeCount;
              scanFrom = cursor;
              didPassHeld = false;
            }
            for (let at = Math.max(scanFrom, cursor); at < names.length; at++) {
              if (taken.has(at) || !areStartJoinsDone(names[at])) {
                continue;
              }
              if (isHeldByRunningWork(names[at])) {
                didPassHeld = true;
                continue;
              }
              scanFrom = at;
              return at;
            }
            scanFrom = names.length;
            return -1;
          };
          const namesLeft = (): string[] =>
            names.filter((_, at) => at >= cursor && !taken.has(at));
          const positionOf = new Map<string, number>();
          for (const [at, listed] of names.entries()) {
            positionOf.set(listed, at);
          }
          const isListed = (listed: string): boolean => {
            const at = positionOf.get(listed);
            return at !== undefined && at >= cursor && !taken.has(at);
          };
          const addEligible = (): boolean => {
            const eligible = takeEligibleRetries(isListed);
            for (const added of eligible) {
              positionOf.set(added, names.length);
              names.push(added);
            }
            if (eligible.length > 0) {
              // Ready already: looked for from the cursor again.
              scannedAtChange = -1;
            }
            return eligible.length > 0;
          };
          for (;;) {
            while (cursor < names.length && taken.has(cursor)) {
              cursor++;
            }
            if (cursor >= names.length) {
              break;
            }
            let position = isReady(names[cursor]) ? cursor : findReady();
            if (position === -1) {
              position = await waitForReadyCandidate(
                findReady,
                addEligible,
                () => didPassHeld,
              );
            }
            if (position === -1) {
              position = cursor;
            }
            taken.add(position);
            const name = names[position];
            // Consecutive protected skips otherwise never yield: their fresh graph
            // walks can starve both the shutdown deadline and the concurrent stop's
            // timers. Yield between candidates, then recheck all live ownership below.
            if (Date.now() - sliceStartedAt >= 8) {
              await sleep(0);
              sliceStartedAt = Date.now();
            }
            // Before any join, not only after it: a deadline that fired while the last
            // stop was awaited has already answered the pass, and a join begun now
            // would wait on starts for a pass that is over - with
            // `waitForAbandonedStarts`, on a raw `start()` that may never settle. Read
            // from the clock too: the last stop may have spent the budget synchronously.
            if (isPastDeadline()) {
              return true;
            }
            // A stall this pass is retrying, with a forced start of it in flight: joined
            // here, and retried below once that start has settled without bringing it up.
            // Or a stall recorded since the pass began by a stop this pass did not run:
            // another caller's, or the automatic stop of a start in flight as the pass
            // began - whether it entered before the pass, or after it, before the loop
            // reached it or once it had. The pass goes back to it as to any stall.
            const isRetryingStall =
              shouldRetryStalled &&
              (stalledComponentNames.has(name) ||
                ((concurrentOwners.has(name) || currentStarts.has(name)) &&
                  this.core.state.stalledComponents.has(name)));
            // Automatic cleanup already owns teardown; unrelated stops can proceed
            // before we join it at a dependency boundary or at the end of the pass.
            // A stop under way - that cleanup's, or another caller's - is waited for as
            // any concurrent stop is, its dependencies held until it settles.
            if (
              currentStarts.has(name) &&
              !this.core.registry.isComponentUp(name) &&
              !isRetryingStall
            ) {
              noteStopInProgress(name);
              continue;
            }
            // A stop owned by another caller, or one the pass joined, may have failed
            // while this pass awaited it or an unrelated component. Apply the same halt
            // policy as when that stall was already visible when the loop first reached
            // its component.
            const haltForJoinedFailure = (): boolean => {
              const failure = findHaltingFailure();
              if (failure === undefined) {
                return false;
              }
              for (const skipped of [name, ...namesLeft()]) {
                haltSkippedNames.add(skipped);
              }
              noteHalt();
              this.core.logger.warn(
                'Halting shutdown after component stop failure (haltOnStall=true)',
                { params: { componentName: failure } },
              );
              return true;
            };
            // Before any join as well: a failure already recorded - a concurrent stop
            // that stalled while the last stop ran, say - must not wait on a start.
            if (haltForJoinedFailure()) {
              return true;
            }
            if (currentStarts.has(name) || startupDependencies.has(name)) {
              // Until every start that uses it is joined: one whose join setup a failure
              // cut short is joined once that failure has cleared.
              do {
                await joinStarts(name);
                if (isPastDeadline() || haltForJoinedFailure()) {
                  return true;
                }
              } while (!areStartJoinsDone(name));
            }
            if (
              currentStarts.has(name) &&
              !this.core.registry.isComponentUp(name) &&
              !(isRetryingStall && !isStartStillInProgress(name))
            ) {
              noteStopInProgress(name);
              continue;
            }
            // Startup work that began since it was picked - a late start's cleanup - would
            // hold the loop here: it goes back on the list, and the loop takes another, or
            // waits for the next change.
            if (isHeldByRunningWork(name)) {
              taken.delete(position);
              scannedAtChange = -1;
              didPassHeld = true;
              continue;
            }
            await joinRunningStarts(name);
            if (isPastDeadline() || haltForJoinedFailure()) {
              return true;
            }

            // Already stopped during this shutdown - see below: nothing to protect, and
            // no stop to log.
            if (this.core.state.componentStates.get(name) === 'stopped') {
              stoppedComponents.add(name);
              continue;
            }

            // An earlier dependency stop can let raw startup settle and begin its
            // automatic cleanup. The override no longer permits releasing that
            // cleanup's remaining dependencies, even though the initial join did.
            if (isSkippedForProtection(name)) {
              continue;
            }

            // Kept off the warning list but released since: warned now, before its stop,
            // in a phase of its own bounded by what is left of the pass's budget. The
            // hook is caller code, so everything below is read after it.
            // Only a component still running, or a stall recorded as the pass began that
            // it retries - warned in the first phase too, had it not been kept up - and
            // not owned by another operation, is warned: one that stalled or that
            // another caller is stopping meanwhile is not, as no stall that arises during
            // the pass is. Tracked as the pass's warning phase, so a pass that times out
            // during it still publishes its outcome before it completes. A stop that
            // stalled meanwhile halts the pass here, as at the other waits, under
            // `haltOnStall`.
            const stall = this.core.state.stalledComponents.get(name);
            if (
              lateWarnings.delete(name) &&
              (isRunningByRecord(this.core, name) ||
                (stall !== undefined &&
                  stall === stallsAtPassStart.get(name) &&
                  !stallsLeftAsFound.has(name))) &&
              !isHookEntryBlocked(
                this.core.componentAccess,
                name,
                this.core.state.componentStates.get(name),
              )
            ) {
              warningPhase = this.runShutdownWarningPhase(
                [name],
                this.core.config.shutdownWarningTimeoutMS,
                effectiveTimeout > 0 ? startTime + effectiveTimeout : undefined,
              );
              await warningPhase;
              if (isPastDeadline() || haltForJoinedFailure()) {
                return true;
              }
              if (isSkippedForProtection(name)) {
                continue;
              }
            }

            this.core.logger.entity(name).info('Stopping component');

            // Logger sinks are caller code and can start cleanup synchronously.
            if (isSkippedForProtection(name)) {
              continue;
            }

            // Use internal method to bypass bulk operation checks.
            // - If running: normal stop flow
            // - If stalled and retryStalled: force-phase retry
            // - If stalled and no retry: left as it is, held under haltOnStall
            // - If already stopped during this shutdown (for example, via
            //   reportUnexpectedStop() during the warning phase), count it as a
            //   successful stop for shutdown accounting
            // - Otherwise: not running by some other path, skipped
            const isRunning = isRunningByRecord(this.core, name);
            // Read now, not from the snapshot taken as the pass began: a stall can clear
            // mid-pass - an old stop settling - and a retry of a component that is no
            // longer stalled or running only failed, halting the loop.
            const isStalled = this.core.state.stalledComponents.has(name);
            const currentState = this.core.state.componentStates.get(name);

            if (currentState === 'stopped') {
              stoppedComponents.add(name);
              continue;
            }

            // No longer running by some other path, in whatever state that left it - a
            // late-startup cleanup puts a component back to `starting-timed-out`, say.
            // Nothing to stop and nothing that failed, so it must not halt the loop
            // before the components after it; the settlement below agrees.
            if (!isRunning && !isStalled) {
              continue;
            }

            // Stalled since the pass began - by a stop it did not own - and not retried:
            // left as it is, as a stall found when the pass began is. No new failure of
            // this pass's, so it does not halt it; under haltOnStall its dependencies are
            // held instead.
            if (!isRunning && !shouldRetryStalled) {
              if (shouldHaltOnStall) {
                heldStalls.add(name);
              }
              continue;
            }

            // The protection walks and the reads above run caller code that can spend
            // the rest of the budget: no stop starts past the deadline.
            if (isPastDeadline()) {
              return true;
            }
            attemptedStopNames.add(name);
            const passDeadline: StopPassDeadline = {
              isPast: isPastDeadline,
              didSkip: false,
            };
            const result: ComponentOperationResult = isRunning
              ? await this.core.leftoverStops.stopAsCleanup(name, () =>
                  this.core.componentStop.stopComponentInternal(
                    name,
                    undefined,
                    undefined,
                    passDeadline,
                  ),
                )
              : await this.core.componentStop.retryStalledComponent(
                  name,
                  passDeadline,
                );
            // Its own reads spent the rest of the budget: never attempted.
            if (passDeadline.didSkip) {
              attemptedStopNames.delete(name);
              return true;
            }

            if (
              result.code === 'invalid_options' &&
              !invalidOptionsRefusals.has(name)
            ) {
              invalidOptionsRefusals.set(name, result.error);
            }
            if (result.success) {
              stoppedComponents.add(name);
              // A stop that ends past the deadline - before the timer ran, say - ends
              // the pass as a timeout, its component still reported stopped.
              if (isPastDeadline()) {
                return true;
              }
            } else if (this.core.componentStop.didRetryAttemptNothing(result)) {
              // A stalled retry with no force handler attempted nothing, so nothing
              // failed anew: the stall stands as recorded and is reported with the
              // pass. Halting here would leave every later component untried on every
              // pass for as long as it stays stalled. Under haltOnStall its dependencies
              // are held instead.
              if (shouldHaltOnStall) {
                heldStalls.add(name);
              }
              continue;
            } else if (
              result.code === 'component_already_stopping' ||
              result.code === 'component_already_starting'
            ) {
              // Preserve reverse dependency order. A concurrent stop still owns this
              // component; its dependencies must remain available until it settles.
              // Not a failure: it does not halt the pass, which goes on to the components
              // after it rather than leaving them running untried. Nor an attempt of
              // this pass's: should that stop stall, the pass still retries it, and it
              // holds its dependencies until then.
              attemptedStopNames.delete(name);
              stoppingComponents.add(name);
              concurrentOwners.add(name);
              concurrentlyProtectedSkips.add(name);
              continue;
            } else {
              // A configuration getter can report an unexpected stop after the loop's
              // initial check. Refusing that now-unneeded stop must not halt shutdown.
              if (
                !this.core.state.runningComponents.has(name) &&
                !this.core.state.stalledComponents.has(name)
              ) {
                if (this.core.state.componentStates.get(name) === 'stopped') {
                  stoppedComponents.add(name);
                }
                continue;
              }
              // A refused stop need not be a stall. Final accounting below reads the
              // actual state and keeps validation refusals distinct from failed cleanup.
              // Any refusal before cleanup can leave this component running, whether
              // it is invalid configuration or a throwing caller getter. Protect from
              // the actual state, not the result code: continuing independent cleanup
              // must never remove the dependencies of work that has not stopped. It holds
              // them as a concurrent owner does, so final accounting releases them the
              // same way once nothing in progress needs them.
              // The failure is logged first, before any read of live state that runs
              // caller code - an `isComponentRunning()` override - can fail or overrun.
              this.core.logger
                .entity(name)
                .error('Component failed to stop: {{error.message}}', {
                  params: {
                    error:
                      result.error ||
                      new Error(
                        result.reason ||
                          LIFECYCLE_MANAGER_MESSAGE_UNKNOWN_ERROR,
                      ),
                  },
                });
              // A stop that fails past the pass's deadline - after the pass answered, or
              // before its timer ran - is not the pass's to halt for: the timeout stands.
              if (isPastDeadline()) {
                return true;
              }
              if (isRunningByRecord(this.core, name)) {
                concurrentOwners.add(name);
              }

              if (shouldHaltOnStall) {
                for (const skipped of namesLeft()) {
                  haltSkippedNames.add(skipped);
                }
                noteHalt();
                this.core.logger.warn(
                  'Halting shutdown after component stop failure (haltOnStall=true)',
                  { params: { componentName: name } },
                );
                return true;
              }
            }
          }
          return false;
        };

        // The loop does not wait for a concurrent stop, so unrelated stops are not held
        // up by it. Once the loop ends, a stop another caller still has in flight is
        // waited for, within the pass's deadline: the dependencies skipped on its account
        // are this pass's to stop once it settles - unless its component requested this
        // pass through its own `lifecycle` handle, when that stop may be awaiting the
        // pass. A start owned elsewhere is not waited for here; the join handles the
        // starts the pass began with.
        // The stops other callers still have in flight that the pass waits for: not one
        // of a component that requested the pass, which may be awaiting it.
        const concurrentStopsInFlight = (): string[] =>
          [...concurrentOwners].filter((owner) => {
            const state = this.core.state.componentStates.get(owner);
            const component = this.core.registry.getComponent(owner);
            return (
              (state === 'stopping' || state === 'force-stopping') &&
              (component === undefined || !requestingComponents.has(component))
            );
          });
        const waitForConcurrentStops = async (): Promise<boolean> => {
          let didWait = false;
          while (!isPastDeadline()) {
            const stopping = concurrentStopsInFlight();
            if (stopping.length === 0) {
              break;
            }
            const settlements = stopping
              .map((owner) => this.core.componentStop.settledStops(owner))
              .filter((settlement) => settlement !== undefined);
            // Every claim of `stopping` is taken under the stop net, so a settlement is
            // always there; an owner without one leaves nothing to wait on, rather than
            // a poll that would never end without a deadline.
            if (settlements.length === 0) {
              break;
            }
            const settled = Promise.all(settlements);
            didWait = true;
            // Wakes as one of them stalls, not only once all have settled: under
            // `haltOnStall` that stall halts the pass, as it would in the loop.
            if (
              await waitUnlessHalted(
                timeoutPromise
                  ? Promise.race([settled, timeoutPromise])
                  : settled,
              )
            ) {
              break;
            }
          }
          return didWait;
        };
        // A failure found after the loop, while waiting for a concurrent stop or for
        // startup work: halts the pass under `haltOnStall` as the loop does. What it left
        // untried is reported as not attempted by the accounting below.
        const haltAfterLoop = (): boolean => {
          const failure = findHaltingFailure();
          if (failure === undefined) {
            return false;
          }
          noteHalt();
          this.core.logger.warn(
            'Halting shutdown after component stop failure (haltOnStall=true)',
            { params: { componentName: failure } },
          );
          return true;
        };
        // Whether anything the pass may still wait for is in flight: a start join, startup
        // work the loop waits for (a late start's cleanup, another running `start()`), or
        // another caller's stop.
        const hasWorkInFlight = (): boolean =>
          finishedStartJoins.size !== startJoins.size ||
          (!allowStopWithPendingStarts &&
            ([...this.core.lateStartRecovery.activeCleanups.keys()].some(
              (cleanupName) => {
                const cleanupComponent =
                  this.core.registry.getComponent(cleanupName);
                return (
                  cleanupComponent === undefined ||
                  !requestingComponents.has(cleanupComponent)
                );
              },
            ) ||
              otherRunningStarts().some(
                (settlement) =>
                  shouldWaitForAbandonedStarts || !isGivenUp(settlement),
              ))) ||
          concurrentStopsInFlight().length > 0;
        // Whether the pass has more to do before it answers: work in flight, or a change
        // not yet looked at - a start that settled during the last waits, say.
        const hasPendingWork = (): boolean =>
          hasWorkInFlight() || changedNames.size > 0 || dirtyRetries.size > 0;
        // Once the loop's list is done, the pass waits one change at a time while
        // anything it may wait for is in flight, and what each change lets go goes before
        // the next is waited for: one slow start, cleanup, or stop of another caller's
        // does not hold up what another has released. Whether the pass halted.
        const scheduleUntilSettled = async (): Promise<boolean> => {
          for (;;) {
            const eligible = takeEligibleRetries(() => false);
            if (eligible.length > 0) {
              if (await runStopLoop(eligible)) {
                return true;
              }
              continue;
            }
            await beginStartJoins();
            // Looked at again if something changed while the joins began.
            if (changedNames.size > 0 || dirtyRetries.size > 0) {
              continue;
            }
            if (isPastDeadline() || !hasWorkInFlight()) {
              return false;
            }
            // Counted as a join that waited, so the final rounds go back to the skips
            // once more after it.
            joinedStartWork++;
            if (await waitUnlessHalted(nextChange)) {
              return false;
            }
          }
        };
        let isHalted = await runStopLoop(stopOrder);
        if (!isHalted) {
          isHalted = await scheduleUntilSettled();
        }
        if (!isHalted) {
          await waitForConcurrentStops();
          isHalted = haltAfterLoop();
        }
        // One that has settled no longer needs the dependencies skipped on its account:
        // go back to them once, in the same order, rather than leave them running.
        if (
          !isHalted &&
          !isPastDeadline() &&
          ([...concurrentOwners, ...concurrentlyProtectedSkips].some(
            hasSettled,
          ) ||
            [...heldStalls].some(isHeldStallReleased))
        ) {
          isHalted = await runStopLoop(
            stopOrder.filter(
              (name) =>
                concurrentlyProtectedSkips.has(name) &&
                !attemptedStopNames.has(name),
            ),
          );
        }
        // A halted pass is over, as a timed-out one is: joining the starts still pending
        // would only hold its answer back - with no deadline, until a raw `start()`
        // settles. A start still unfinished is reported in progress below.
        //
        // Startup work those joins wait out - a late start's cleanup that began after
        // the loop passed its dependencies, say - no longer holds them: the loop goes
        // back to the skipped ones it has not tried, still running or a stall it is
        // retrying, in the same order, each checked for protection again. That can let
        // another late start's cleanup begin, so the joins run again after it, until
        // neither the joins waited on anything nor a pass over the skips tried anything
        // new. With `allowStopWithPendingStarts` the joins wait for nothing, so this
        // goes back once, to skips whose startup work has already ended.
        // Joins are counted from one decision to the next, so the retry's own waits
        // count as well as the joins after it.
        let didTryMore = true;
        let joinedAtLastDecision = -1;
        const runFinalRounds = async (): Promise<void> => {
          while (!isHalted && !isPastDeadline()) {
            isHalted = await scheduleUntilSettled();
            if (isHalted) {
              break;
            }
            // Work that began as the scheduler finished - a late start's cleanup, say - is
            // waited for by the scheduler again, one change at a time, never joined here
            // one after another.
            if (hasPendingWork() && !isPastDeadline()) {
              // Unless a failure halted the pass, which waits on nothing more.
              if (haltAfterLoop()) {
                isHalted = true;
                break;
              }
              continue;
            }
            await joinStarts();
            // A return that reached a component another caller is stopping skipped that
            // component's dependencies: wait for that stop, as after the loop, and count
            // the wait so the return is made again once it settles.
            const didWaitForStops = await waitForConcurrentStops();
            if (didWaitForStops) {
              joinedStartWork++;
            }
            if (haltAfterLoop()) {
              isHalted = true;
              break;
            }
            // Work that began during the waits just above goes back to the scheduler, with
            // no await between this look and the pass deciding it is done.
            if (hasPendingWork() && !isPastDeadline()) {
              joinedStartWork++;
              continue;
            }
            if (
              isPastDeadline() ||
              (!didTryMore && joinedStartWork === joinedAtLastDecision)
            ) {
              break;
            }
            joinedAtLastDecision = joinedStartWork;
            const releasedSkips = findReleasedSkips();
            if (releasedSkips.length === 0) {
              // Startup work can begin while a concurrent stop is waited for - a late
              // start it let come up: joined on the next round before the pass answers.
              if (!didWaitForStops) {
                break;
              }
              didTryMore = false;
              continue;
            }
            const attemptedBefore = attemptedStopNames.size;
            isHalted = await runStopLoop(releasedSkips);
            didTryMore = attemptedStopNames.size > attemptedBefore;
          }
          // A failure check that threw after the pass's last check - its waiter's work
          // settled first, say - is still the pass's to answer.
          throwSavedCheckError();
        };
        resumeFinalRounds = () =>
          !isHalted && !isPastDeadline() && hasPendingWork()
            ? runFinalRounds()
            : undefined;
        await runFinalRounds();
      };

      pendingShutdownOperation = shutdownOperation();

      // A saved check error ends the pass as its deadline does: its warning phase still
      // publishes its outcomes before the pass answers.
      const raceFailedCheck = async (
        racers: Promise<unknown>[],
      ): Promise<void> => {
        try {
          await Promise.race([...racers, failedCheck]);
        } catch (error) {
          if (failureCheckError !== null && warningPhase !== undefined) {
            await warningPhase.then(
              () => {},
              () => {},
            );
          }
          throw error;
        }
      };
      // The operation's answer takes a few turns to reach this point, and work can arrive
      // in them - a late start's cleanup beginning, a start settling. Looked for here,
      // with no await between this look and the result below, and the pass goes back to
      // its final rounds if any arrived.
      for (;;) {
        if (timeoutPromise) {
          await raceFailedCheck([pendingShutdownOperation, timeoutPromise]);
          // Only a pass that timed out can answer with the phase still running: otherwise
          // the operation already awaited it, and no extra turn is spent here. A failure
          // of the phase is the operation's own, answered through it.
          if (hasTimedOut && warningPhase !== undefined) {
            await warningPhase.then(
              () => {},
              () => {},
            );
          }
        } else {
          await raceFailedCheck([pendingShutdownOperation]);
        }
        if (!hasTimedOut) {
          noteLastLook();
        }
        const resumed = resumeFinalRounds();
        if (resumed === undefined) {
          break;
        }
        pendingShutdownOperation = resumed;
      }
      // A failure check that threw after the operation won the race - in the turns its
      // answer took to get here - is still the pass's to answer.
      if (failureCheckError !== null) {
        await raceFailedCheck([]);
      }

      const stalledComponents = collectStalledComponents(stallCandidateNames);
      const finalStalledNames = new Set(
        stalledComponents.map((stallInfo) => stallInfo.name),
      );
      const settledStoppedComponents =
        collectStoppedComponents(finalStalledNames);
      // Every candidate is settled against the registry once, here, whatever the loop
      // did or did not do with it: stopped, stalled (`stalledComponents`), still owned by
      // a concurrent stop (`stoppingComponents`), or still running. The last is the one
      // the loop cannot see on its own - a stop that failed without stalling, a
      // component a `haltOnStall` break never reached - and it fails the pass. Anything
      // else not running - a component a late-startup cleanup already stopped, say - is
      // simply not running, not a failure.
      // A component another stop owned is settled once that stop is done, however it
      // left it: a late-startup cleanup puts it back to `failed` or `starting-timed-out`
      // rather than `stopped`, which `collectStoppedComponents()` alone would take for
      // "still in progress". One that stop left stalled is reported under
      // `stalledComponents` alone, as if this pass had stopped it - unless its start is
      // still unfinished, which keeps it in progress too.
      //
      // Owners and the dependencies skipped on their account settle by one rule: still
      // in progress only while their own stop or start is, or while something still in
      // progress needs them. One that is merely running - a stop that failed and left
      // it up, say - holds its dependencies up, but nothing in progress needs them,
      // however far down the chain they sit; still running, each is reported as not
      // stopped.
      //
      // What the owners still in progress need is walked once, on first use, rather than
      // once for every component still marked stopping.
      let inProgressOwnerDependencies: Set<string> | undefined;
      const isNeededByInProgressOwner = (name: string): boolean => {
        if (inProgressOwnerDependencies === undefined) {
          inProgressOwnerDependencies = new Set<string>();
          for (const owner of [
            ...concurrentOwners,
            ...concurrentlyProtectedSkips,
          ]) {
            if (isWorkHolding(owner)) {
              protectDependencies(owner, inProgressOwnerDependencies);
            }
          }
        }

        return inProgressOwnerDependencies.has(name);
      };
      // Whether startup work still unfinished - a start in progress, a `start()` call
      // still running, or a late start's cleanup - needs `name`.
      let unfinishedStartDependencies: Set<string> | undefined;
      const isProtectedByUnfinishedStart = (name: string): boolean => {
        if (unfinishedStartDependencies === undefined) {
          const { state } = this.core;
          unfinishedStartDependencies = new Set<string>();
          const owners = new Set<string>([
            ...joinProtectedStarts,
            ...startingAtPassStart,
            ...state.runningStartsByName.keys(),
            ...state.pendingBulkStartupCleanup.keys(),
          ]);
          for (const owner of owners) {
            if (
              isWorkHolding(owner) ||
              [...(state.runningStartsByName.get(owner) ?? [])].some(
                (settlement) => !isReleased(settlement),
              ) ||
              state.pendingBulkStartupCleanup.has(owner)
            ) {
              protectDependencies(owner, unfinishedStartDependencies);
            }
          }
        }
        return unfinishedStartDependencies.has(name);
      };
      // A dependency kept up for an unfinished start is settled by the same rules, read
      // fresh: one that has since stopped is not in progress, whatever still needs it.
      // One still running was deliberately left up and never stopped by this pass, so it
      // stays in progress (`cleanup_incomplete`) rather than becoming a failed stop.
      // Work still running on a component as the pass ends is cleanup in progress,
      // however the pass left it - a stop of another caller's a `haltOnStall` break
      // never reached, a force retry from an earlier pass outside this one's plan, or
      // a forced start of a stall, or one whose raw `start()` is still running after it
      // timed out - not a component the pass never tried.
      for (const [name, state] of this.core.state.componentStates) {
        if (
          state === 'stopping' ||
          state === 'force-stopping' ||
          (this.core.state.stalledComponents.has(name) &&
            (state === 'starting' ||
              this.core.state.runningStartsByName.has(name)))
        ) {
          stoppingComponents.add(name);
        }
      }
      for (const name of Array.from(stoppingComponents)) {
        if (
          (finalStalledNames.has(name) && !isStartStillInProgress(name)) ||
          (startProtectedSkips.has(name) &&
            !attemptedStopNames.has(name) &&
            !isStartStillInProgress(name) &&
            !isNeededByInProgressOwner(name) &&
            !isProtectedByUnfinishedStart(name)) ||
          ((concurrentOwners.has(name) ||
            concurrentlyProtectedSkips.has(name)) &&
            !protectedDependencies.has(name) &&
            !isStartStillInProgress(name) &&
            !isNeededByInProgressOwner(name)) ||
          (!this.core.state.runningComponents.has(name) &&
            !this.core.claims.isInFlight(name) &&
            !this.core.state.stalledComponents.has(name))
        ) {
          stoppingComponents.delete(name);
        }
      }

      for (const name of startingAtPassStart) {
        // Completed hook-aborted starts are not unfinished merely because their
        // observability state remains starting-timed-out.
        if (!finalStalledNames.has(name) && isStartStillInProgress(name)) {
          stoppingComponents.add(name);
        }
      }
      for (const settlement of otherRunningStarts()) {
        stoppingComponents.add(settlement.name);
      }

      // A set first: a component that came up while its start was still settling is in
      // both lists, and would be named twice in the failure reason.
      const stillRunningComponents = Array.from(
        new Set([...runningComponentsToStop, ...startingAtPassStart]),
      ).filter(
        (name) =>
          this.core.state.runningComponents.has(name) &&
          !stoppingComponents.has(name) &&
          !finalStalledNames.has(name),
      );
      // Never tried by this pass: past a `haltOnStall` break, or held up for a component
      // still running after a failed stop, or for a stall the pass left as it was.
      // A stop under the pass that failed - a start's own, say - was attempted, even
      // for a name the loop itself skipped.
      const wasNotAttempted = (name: string): boolean =>
        !pass.failedStops.has(name) &&
        (haltSkippedNames.has(name) ||
          (pass.keptForDependents.has(name) && !attemptedStopNames.has(name)) ||
          ((concurrentlyProtectedSkips.has(name) ||
            startProtectedSkips.has(name)) &&
            !attemptedStopNames.has(name)));
      const failedToStopComponents = stillRunningComponents.filter(
        (name) => !wasNotAttempted(name),
      );
      const notAttemptedComponents = stillRunningComponents.filter((name) =>
        wasNotAttempted(name),
      );
      // The clock decides the answer, not only the timer: a pass whose last steps -
      // the accounting above included, which reads dependency lists - ran past the
      // deadline before its timer fired answers `shutdown_timeout`.
      isPastDeadline();
      const durationMS = Date.now() - startTime;
      const isSuccess =
        !hasTimedOut &&
        stalledComponents.length === 0 &&
        stoppingComponents.size === 0 &&
        stillRunningComponents.length === 0;

      // The guard matters here: a logger that threw would otherwise land in the `catch`
      // below and replace the result of a pass that finished - even a clean one - with
      // a failure.
      this.core.logger[isSuccess ? 'success' : 'warn'](
        isSuccess
          ? 'Shutdown completed successfully'
          : 'Shutdown attempt completed without confirming all components stopped',
        {
          params: {
            method,
            stopped: stoppedComponents.size,
            stalled: stalledComponents.length,
            durationMS,
          },
        },
      );

      // Every way the pass fell short, not just the first: a `haltOnStall` break used
      // to name only the components it never reached, leaving out the one that stalled.
      const failureReasonParts = [
        ...(stalledComponents.length > 0
          ? [`Stalled: ${Array.from(finalStalledNames).join(', ')}`]
          : []),
        ...(stoppingComponents.size > 0
          ? [
              `Shutdown is still in progress for: ${Array.from(stoppingComponents).join(', ')}`,
            ]
          : []),
        ...(failedToStopComponents.length > 0
          ? [`Failed to stop: ${failedToStopComponents.join(', ')}`]
          : []),
        ...(notAttemptedComponents.length > 0
          ? [`Not attempted: ${notAttemptedComponents.join(', ')}`]
          : []),
      ];

      // A refused stop only names the pass when it left something behind: its own
      // component still running, still in progress, or still stalled - a stall retry
      // refused for its force budget leaves the stall it found. One whose component went
      // down by another path is not a failure, so neither its code nor its `error`
      // describes what kept this pass short of its goal - a stall elsewhere, say.
      let hasRelevantRefusal = false;
      let invalidOptionsError: Error | undefined;
      for (const [name, error] of invalidOptionsRefusals) {
        if (
          this.core.state.runningComponents.has(name) ||
          stoppingComponents.has(name) ||
          this.core.state.stalledComponents.has(name)
        ) {
          hasRelevantRefusal = true;
          invalidOptionsError = error;
          break;
        }
      }

      // The result code, in priority order. A timeout outranks everything and reports
      // only the budget. Pending cleanup outranks a refused stop: a caller waiting for
      // `cleanup_incomplete` must still see it, and the refusal stays on `error`. A
      // refusal left behind always means `!isSuccess`, so `partial_state` is never
      // reached with one.
      let code: ShutdownResult['code'];
      if (hasTimedOut) {
        code = 'shutdown_timeout';
      } else if (stoppingComponents.size > 0) {
        code = 'cleanup_incomplete';
      } else if (hasRelevantRefusal) {
        code = 'invalid_options';
      } else if (failureReasonParts.length > 0) {
        code = 'partial_state';
      }

      const failure: Pick<ShutdownResult, 'code' | 'error' | 'reason'> =
        code === undefined
          ? {}
          : code === 'shutdown_timeout'
            ? {
                code,
                reason: `Shutdown timeout exceeded (${effectiveTimeout}ms)`,
              }
            : {
                code,
                ...(invalidOptionsError !== undefined
                  ? { error: invalidOptionsError }
                  : {}),
                reason: [
                  ...failureReasonParts,
                  ...(invalidOptionsError !== undefined
                    ? [describeError(invalidOptionsError)]
                    : []),
                ].join('; '),
              };

      const result: ShutdownResult = {
        success: isSuccess,
        // A stopped component whose raw start is still pending is reported in progress.
        stoppedComponents: settledStoppedComponents.filter(
          (name) => !stoppingComponents.has(name),
        ),
        stalledComponents,
        durationMS,
        timedOut: hasTimedOut || undefined,
        ...failure,
      };

      return this.core.dispatcher.withTransition(() => {
        // Store for getLastShutdownResult() - useful for debugging and metrics. Its own
        // copy: the result a restart decides on is not the one that hands out.
        this.core.state.lastShutdownResult = copyShutdownResult(result);

        // Before the completed event, as the last component's stop detached them before
        // this pass took the detach over: a listener there - one that calls
        // `process.exit()`, say - finds stdin restored and `signals-detached` already
        // emitted, and one that attaches again is not undone afterwards. Only a detach
        // that was deferred - by this pass's own stops, or by a refused or aborted startup
        // - and that no attach has superseded since: a pass that stopped nothing leaves
        // handlers someone attached alone. A failed pass that left anything running,
        // stalled or in flight keeps them, so the operator's next Ctrl+C still reaches
        // escalation. One that left only a start the manager gave up on does so under
        // `haltOnStall`.
        this.core.startSettlements.rememberHaltOnStall(shouldHaltOnStall);
        this.core.signals.runDeferredSignalDetach('shutdown', {
          isEndingShutdownPass: true,
        });

        this.core.lifecycleEvents.lifecycleManagerShutdownCompleted({
          ...copyShutdownResult(result),
          method,
          duringStartup: isDuringStartup,
          isFollowUp: pass.isFollowUp,
        });

        // "Completed" means the manager finished waiting and a shutdown result
        // snapshot exists, not necessarily that every component stopped cleanly.
        // Callers must inspect success / stalledComponents / timedOut to decide
        // what to do next. Set once the completed event is out, not before: a throw
        // ahead of it must still reach the `catch`'s own completed event.
        completedResult = result;

        this.core.shutdownEscalation.settleRepeatedShutdownAfterPass(isSuccess);

        return result;
      });
    } catch (error) {
      // A pass that dies resolves with a failed result rather than rejecting, so a caller
      // that fired `stopAllComponents()` without awaiting it can never be handed an
      // unhandled rejection. The failure itself is not lost: it goes on the global
      // channel here, rides on the result as `error`, and the completed event carries it.
      reportCallbackError(`shutdown after ${method}`, error);

      if (completedResult !== null) {
        // Only the escalation bookkeeping after the completed event threw. Tried once
        // more, contained: a failed pass that skipped arming took the operator's escape
        // hatch away, and a clean one that skipped the reset left a stale cycle.
        try {
          this.core.shutdownEscalation.settleRepeatedShutdownAfterPass(
            completedResult.success,
          );
        } catch (settleError) {
          reportCallbackError(
            `shutdown escalation settlement after ${method}`,
            settleError,
          );
        }
        return completedResult;
      }

      // Callers block on the `shutdown-completed` that pairs with `shutdown-initiated`,
      // so a pass that dies anywhere in here still owes them a result - otherwise they
      // wait forever. A pass that died before its announcement (escalation seeding or
      // the opening log line) announces itself first, so the pair holds. Only when the
      // `shutdown-initiated` emit is itself what threw is it not retried.
      //
      // Scoped exactly as the normal path scopes it, and empty for a pass that died
      // before it had a stop list: a stall this pass never had in view belongs to
      // whatever left it behind, not to this failure.
      const stalledComponents = collectStalledComponents(stallCandidateNames);
      const result: ShutdownResult = {
        success: false,
        // Reconciled the same way too, so a component that stopped without the stop
        // loop recording it - during the warning phase, or after the throw - is still
        // reported rather than dropped because the pass died before reaching it.
        stoppedComponents: collectStoppedComponents(
          new Set(stalledComponents.map((stallInfo) => stallInfo.name)),
        ),
        stalledComponents,
        durationMS: Date.now() - startTime,
        reason: `Shutdown failed before it could report a result: ${describeError(error)}`,
        // Not a stall or a timeout: the pass itself threw, which points at a bug in
        // the manager (or a component that broke its contract) rather than at a
        // component's stop.
        code: 'operation_crashed',
        error: toError(error),
      };

      return this.core.dispatcher.withTransition(() => {
        this.core.state.lastShutdownResult = copyShutdownResult(result);

        if (!didAnnounceShutdown) {
          didAnnounceShutdown = true;
          this.core.lifecycleEvents.lifecycleManagerShutdownInitiated(
            method,
            isDuringStartup,
            pass.isFollowUp,
          );
        }
        this.core.lifecycleEvents.lifecycleManagerShutdownCompleted({
          ...copyShutdownResult(result),
          method,
          duringStartup: isDuringStartup,
          isFollowUp: pass.isFollowUp,
        });

        // After the completed event, in the same order as a stalled or timed-out pass,
        // so a listener sees the same sequence whichever way the pass failed. Armed
        // exactly as that path arms it: a crash is the worst way for a pass to end, so it
        // is the last place to take the escape hatch away - dropping the cycle here would
        // reseed the operator's next press as a fresh one, `requestCount` would never
        // reach `forceAfterCount`, and `onForceShutdown` - the one thing left that can
        // still get the process down - would be unreachable. Carrying the count and the
        // force-shutdown flag over is this method's job, and it still declines when the
        // window is disabled or force has already fired.
        this.core.shutdownEscalation.armRepeatedShutdownAfterFailure();

        return result;
      });
    } finally {
      if (timeoutHandle) {
        clearTimeout(timeoutHandle);
      }

      if (
        (hasTimedOut || failureCheckError !== null) &&
        pendingShutdownOperation !== null
      ) {
        // The public timeout remains an early return, and the operation it raced cannot
        // be canceled. Per-component `stopping` state continues to prevent overlap, but
        // the process-wide shutdown latch must be released so logger.exit() and a later
        // shutdown/escalation are not held forever by a stop() that never settles. A
        // pass a saved check error ended early answers that error: the operation
        // throwing it again later is no new failure.
        // Written by the queued check's closure, which narrowing does not see.
        const answered = failureCheckError as { error: unknown } | null;
        const answeredError = answered?.error;
        observeRejection(pendingShutdownOperation, (error: unknown) => {
          if (answered !== null && Object.is(error, answeredError)) {
            return;
          }
          this.core.logger.warn(
            'Shutdown operation failed after the global timeout: {{error.message}}',
            { params: { error: toError(error) } },
          );
        });
      }

      this.core.dispatcher.withTransition(() => {
        this.core.state.activeShutdownPass = null;
        // Its cue is this pass's alone, and it holds the pass's requesting starts.
        this.core.state.pendingStartAbortRequest = undefined;
        this.core.registry.updateStartedFlag();
        this.core.leftoverStops.recheck();

        // A pass a component requested can leave a logger exit waiting on it with that
        // component's dependencies still up: the exit's own pass follows at once, taking
        // the latch before anything else can run, and settles the exit when it ends.
        if (
          (pass.requestingStarts.size > 0 ||
            pass.requestingComponents.size > 0) &&
          this.core.loggerExit.shouldFollowWithOwnShutdown()
        ) {
          if (this.beginLoggerExitFollowUpPass()) {
            return;
          }
          // Its budget is spent: the exit proceeds now, with no shutdown after it.
        } else {
          this.armFollowUpShutdown(
            method,
            pass,
            settledWorkAtLastLook,
            proceededExitsAtPassStart,
            hasTimedOut,
          );
        }
        this.core.loggerExit.finalizePendingLoggerExit();
      });
    }
  }

  /**
   * `abortPendingStarts`: abort the start signal of each start a shutdown pass found in
   * flight as it began - the cue to give up. Only that: the pass still joins those starts
   * and protects their dependencies as it would without it, and nothing here records a
   * timeout. A start that requested this shutdown is left alone - it already knows, and
   * may be awaiting the pass - as is one whose `start()` has settled or whose own
   * deadline already aborted its signal (`interruptStart()` checks both). Each settlement is asked in turn; abort listeners are the component's
   * code and may change the others, which each check again for itself.
   *
   * Every other `start()` call still running (`otherRunningStarts`) - one a newer attempt
   * replaced - is cued too, unless already aborted: the manager gave up on it, or an
   * earlier pass cued it. Waiting and protection are the same with the option or without.
   */
  private interruptPendingStarts(
    names: readonly string[],
    currentStarts: ReadonlyMap<string, StartSettlement>,
    requestingStarts: ReadonlySet<StartSettlement>,
    method: ShutdownMethod,
    otherRunningStarts: readonly StartSettlement[],
  ): void {
    const interrupt = (settlement: StartSettlement): boolean =>
      this.core.startSettlements.deliverShutdownCue(settlement, method);
    for (const name of names) {
      const settlement = currentStarts.get(name);
      if (
        settlement === undefined ||
        requestingStarts.has(settlement) ||
        !settlement.rawStartPending
      ) {
        continue;
      }
      interrupt(settlement);
    }
    for (const settlement of otherRunningStarts) {
      interrupt(settlement);
    }
  }

  /**
   * The pass's warning phase (see `runShutdownWarningPhase()` in `shutdown-warning.ts`).
   * Kept as a method, not inlined: it is the seam tests use to make a pass crash.
   */
  private runShutdownWarningPhase(
    componentNames: string[],
    timeoutMS: number,
    deadlineAt: number | undefined,
  ): Promise<void> {
    return runShutdownWarningPhase(
      this.core.componentAccess,
      componentNames,
      timeoutMS,
      deadlineAt,
      (operation) => this.core.dispatcher.afterNotifications(operation),
    );
  }
}

/**
 * A copy of a shutdown result: its lists and each stall record, so a
 * `shutdown-completed` listener or a `getLastShutdownResult()` reader that edits what it
 * was handed cannot change the result the caller - a restart, say - gets, or the one
 * the manager keeps. Errors are shared.
 */
export function copyShutdownResult(result: ShutdownResult): ShutdownResult {
  return {
    ...result,
    stoppedComponents: [...result.stoppedComponents],
    stalledComponents: result.stalledComponents.map((stall) => ({ ...stall })),
  };
}

/**
 * Whether `name` is running, by the manager's own record. A subclass's
 * `isComponentRunning()` is still called here, where it always was - it is caller code
 * that may have side effects a subclass relies on, and a throw from it still fails the
 * operation as before - but its answer does not decide what is stopped or unregistered.
 */
function isRunningByRecord(core: ManagerCore, name: string): boolean {
  // Its answer is unused; a promise an `async` override answered is still contained.
  if (containStrayPromise(core.manager.isComponentRunning(name))) {
    reportCallbackError(
      'lifecycle-manager isComponentRunning',
      new TypeError(
        'isComponentRunning() answered a promise; it must answer synchronously',
      ),
    );
  }
  return core.state.runningComponents.has(name);
}
