import type { BaseComponent } from '../base-component';
import { StartupInterruptedByShutdownError } from '../errors';
import type {
  ComponentOperationResult,
  ComponentStallInfo,
  ShutdownMethod,
} from '../types';
import type { ManagerCore } from './manager-core';
import type { StartSettlement } from './manager-state';

/**
 * Whether the manager has given up on a start's `start()`: its deadline - its own or a
 * bulk one - or an observation failure abandoned it (`abandon()`). A shutdown's cue alone
 * is not that: the attempt still waits on `start()` after it. The one answer the shutdown
 * pass and a start that came up under a shutdown both read.
 */
export function isGivenUp(settlement: StartSettlement): boolean {
  return settlement.wasAbandoned === true;
}

/**
 * Whether a start is hung: its `start()` is still running, but the manager has given up
 * on it and aborted its signal, and it may never settle.
 *
 * Why it is treated like a stall rather than as stopped: JavaScript cannot end a running
 * function, as a process manager kills a process, so the component may have come up and
 * be using its dependencies. Until `start()` settles, it is assumed to be. It holds what it depends on up
 * as a stall does: under `keepStuckDependencies`. Without that, what it depends on is stopped as if
 * it had ended. If it comes up after all, its late-start cleanup stops it, and holds what
 * it depends on up while that runs, whatever the option.
 */
export function isHungStart(settlement: StartSettlement): boolean {
  return (
    settlement.rawStartPending &&
    (isGivenUp(settlement) || settlement.isAwaitingLateStart === true)
  );
}

/**
 * The start settlements: the record each start attempt publishes of its start, keyed by
 * its claim and by its component's name - whether `start()` itself has settled, whether
 * the attempt has, and the late-start cleanup it owns - and the reads made of them.
 *
 * `ComponentStart` publishes an attempt's settlement, records its instance and attempt
 * token on it, and marks its raw start settled here. The shutdown pass and restart's
 * preflight ask which starts are current, unregistering releases a name's settlements,
 * and hook entry asks whether a raw start is still pending.
 */
export class StartSettlements {
  // The `keepStuckDependencies` a stuck component goes by depends on what got stuck: for a
  // hung `start()`, the startup setting its start began with, and for a stop that failed,
  // the shutdown setting as it failed, kept by the stall's record.
  private readonly keptByStart = new WeakMap<BaseComponent, boolean>();
  private readonly keptByStall = new WeakMap<ComponentStallInfo, boolean>();
  // The last shutdown's own value, for what it left unfinished: it overrides both.
  private readonly keptByShutdown = new WeakMap<BaseComponent, boolean>();

  constructor(private readonly core: ManagerCore) {}

  /**
   * As a shutdown ends, its `keepStuckDependencies` replaces the setting of every stall
   * and hung start, and is the one for anything it leaves still starting or stopping, or up
   * only until its automatic stop, that gets stuck later. A value given for one call would otherwise end with it, and the
   * manager could then stop what that call kept up. Not for a component it leaves up and
   * at rest: a stop of that one failing later has nothing to do with this shutdown.
   */
  public rememberKeepStuckDependencies(
    shouldKeepStuckDependencies: boolean,
  ): void {
    const { state, registry, claims, componentStart, leftoverStops } =
      this.core;
    for (const name of state.componentStates.keys()) {
      const component = registry.getComponent(name);
      if (component === undefined) {
        continue;
      }
      if (
        state.runningComponents.has(name) &&
        !claims.isInFlight(name) &&
        !componentStart.isStopDue(name) &&
        !leftoverStops.isStopOwed(name)
      ) {
        this.keptByShutdown.delete(component);
      } else {
        this.keptByShutdown.set(component, shouldKeepStuckDependencies);
      }
    }
    for (const stall of state.stalledComponents.values()) {
      this.keptByStall.set(stall, shouldKeepStuckDependencies);
    }
  }

  /** The caller took over a component left up: no shutdown before that counts for it. */
  public forgetShutdownSetting(name: string): void {
    const component = this.core.registry.getComponent(name);
    if (component !== undefined) {
      this.keptByShutdown.delete(component);
    }
  }

  /**
   * An automatic stop of `name` has failed. Returns whether the manager is done with it:
   * not while its dependents hold it up, or another stop or a shutdown has it. One still
   * up then is left running like any other, so no shutdown before that counts for it.
   */
  public noteAutomaticStopFailed(
    name: string,
    code: ComponentOperationResult['code'],
  ): boolean {
    if (
      code === 'has_running_dependents' ||
      code === 'shutdown_in_progress' ||
      code === 'component_already_stopping'
    ) {
      return false;
    }
    if (this.core.registry.isComponentUp(name)) {
      this.forgetShutdownSetting(name);
    }
    return true;
  }

  /**
   * A stop of `name` has failed: decides the setting its stall goes by. A shutdown running
   * now goes by its own instead, and replaces this one as it ends.
   */
  public decideStallSetting(name: string, stall: ComponentStallInfo): void {
    const { registry, config } = this.core;
    const component = registry.getComponent(name);
    this.keptByStall.set(
      stall,
      (component && this.keptByShutdown.get(component)) ??
        config.shutdownOptions.keepStuckDependencies,
    );
  }

  /** Whether a stall holds up what its component depends on, with no shutdown running. */
  public doesStallHold(stall: ComponentStallInfo): boolean {
    return this.keptByStall.get(stall) === true;
  }

  /** As `doesStallHold()`, for the hung start of `component`. */
  public doesHungStartHold(component: BaseComponent | undefined): boolean {
    return (
      component !== undefined &&
      (this.keptByShutdown.get(component) ??
        this.keptByStart.get(component)) === true
    );
  }

  /**
   * Create a start's settlement and publish it by its claim and its component's name,
   * with the `finishSettlement()` the start net runs once the attempt has settled.
   */
  public publishStartSettlement(
    name: string,
    claim: symbol,
  ): { settlement: StartSettlement; finishSettlement: () => void } {
    let resolveSettlement!: () => void;
    let resolveRawStart!: () => void;
    let resolveRawStartSettled!: () => void;
    let abandon!: () => void;
    const finishSettlement = (): void => {
      settlement.didSettle = true;
      // An aborted start may not have actually settled raw startup. Keep its
      // dependency protection until that work finishes or ownership is released.
      if (!settlement.rawStartPending) {
        this.deleteStartSettlement(claim);
      }
      resolveSettlement();
      this.core.state.activeShutdownPass?.notifyChange(name);
      // Only an attempt that began: a start refused before it recorded one did no work.
      if (settlement.token !== undefined) {
        this.noteStartSettled(settlement);
      }
    };
    const settlement: StartSettlement = {
      name,
      finish: () => {
        // Released ownership ends the raw start for every holder of this settlement,
        // not only the registry: a pass that captured it must stop protecting for it.
        // With the raw start ended, `finishSettlement()` withdraws the settlement too.
        settlement.rawStartPending = false;
        finishSettlement();
        resolveRawStart();
      },
      abandon: () => {
        settlement.wasAbandoned = true;
        abandon();
        // Without `keepStuckDependencies` it holds nothing up from here, and it may never settle to
        // say so.
        this.noteStartSettled(settlement);
      },
      abandoned: new Promise<void>((resolve) => {
        abandon = resolve;
      }),
      didSettle: false,
      rawStartPending: false,
      rawStartDone: new Promise<void>((resolve) => {
        resolveRawStart = resolve;
      }),
      settleRawStart: (didFulfill = true) => {
        settlement.rawStartPending = false;
        this.deleteRunningStart(settlement);
        // What a pending raw start held up can be released with no state of the
        // component changing - a timed-out start that rejects late, say: the shutdown
        // pass looks again.
        this.core.state.activeShutdownPass?.notifyChange(name);
        // A late start the manager will clean up stays blocked until its recovery has
        // taken the component, so a retry cannot slip in between. One that rejected
        // leaves recovery nothing to stop, and so does one whose instance is no longer
        // registered under its name: recovery cleans up only its own registration.
        if (
          settlement.isAwaitingLateStart !== true ||
          !didFulfill ||
          this.core.registry.getComponent(settlement.name) !==
            settlement.component
        ) {
          this.releaseInstanceBlock(settlement);
        }
        resolveRawStart();
        resolveRawStartSettled();
        this.noteStartSettled(settlement);
        // One with no late cleanup of the manager's to come held a detach back itself.
        if (isGivenUp(settlement) && settlement.isAwaitingLateStart !== true) {
          this.core.signals.runDeferredSignalDetach('late startup');
        }
      },
      rawStartSettled: new Promise<void>((resolve) => {
        resolveRawStartSettled = resolve;
      }),
      promise: new Promise<void>((resolve) => {
        resolveSettlement = resolve;
      }),
    };
    this.addStartSettlement(claim, settlement);

    return { settlement, finishSettlement };
  }

  /**
   * An attempt that has issued its token: the settlement of every earlier attempt of
   * `name` that issued one released, and the attempt's instance and token recorded on its
   * own - unless a release before this already withdrew it, when there is none to answer.
   *
   * A settlement with no token yet is left alone: its attempt has published but not
   * claimed - still in `prepareStart()`, whose component code started this one - so it
   * tracks no raw start to end, and needs its settlement once it claims after this.
   *
   * One whose `start()` is still running - the component reported an unexpected stop
   * from inside it and a listener started it again, or this is a retry of a start the
   * manager gave up on - stays in `runningStarts` until that call settles: a shutdown
   * still does not stop the component beside it.
   */
  public recordStartAttempt(
    name: string,
    claim: symbol,
    component: BaseComponent,
    startAttemptToken: string,
  ): StartSettlement | undefined {
    for (const other of this.core.state.startSettlementsByName.get(name) ??
      []) {
      if (other.token !== undefined) {
        other.finish();
      }
    }
    const settlement = this.core.state.startSettlements.get(claim);
    if (settlement) {
      settlement.component = component;
      settlement.token = startAttemptToken;
      // Counted only once an attempt is recorded: what a follow-up shutdown reads as a
      // start the caller began after its pass ended.
      this.core.state.startAttemptsBegun++;
      this.keptByShutdown.delete(component);
      // Read now, as this start can hang after the bulk startup it began in has answered.
      this.keptByStart.set(
        component,
        this.core.state.bulkStartupKeepStuckDependencies ??
          this.core.config.startupOptions.keepStuckDependencies,
      );
    }
    return settlement;
  }

  /**
   * Deliver a shutdown's `abortPendingStarts` cue to a start: its signal aborted with a
   * `StartupInterruptedByShutdownError` through `interruptStart()`, and logged, unless
   * that refuses - `start()` has settled, or its signal was already aborted. Whether it
   * aborted. Shared by the shutdown pass and a start delivering a cue it missed.
   */
  public deliverShutdownCue(
    settlement: StartSettlement,
    method: ShutdownMethod,
  ): boolean {
    if (
      settlement.interruptStart?.(
        new StartupInterruptedByShutdownError({
          componentName: settlement.name,
          method,
        }),
      ) !== true
    ) {
      return false;
    }
    this.core.logger
      .entity(settlement.name)
      .info('Aborted pending start for shutdown');
    return true;
  }

  /** A raw start has settled: its settlement withdrawn if the attempt has too. */
  public markRawStartSettled(
    settlement: StartSettlement,
    claim: symbol,
    didFulfill: boolean,
  ): void {
    settlement.settleRawStart(didFulfill);
    if (settlement.didSettle) {
      this.deleteStartSettlement(claim);
    }
  }

  /**
   * The start settlements that still describe each component's current start: the
   * attempt holding its claim, or the registration and attempt token it last ran under.
   * Keyed by name. Shared by the shutdown pass and restart's preflight so the two agree
   * on which starts are current.
   */
  public currentStartSettlements(): Map<string, StartSettlement> {
    const currentStarts = new Map<string, StartSettlement>();
    for (const [claim, settlement] of this.core.state.startSettlements) {
      if (
        this.core.state.componentClaims.get(settlement.name)?.claim === claim ||
        this.isCurrentStartAttempt(
          settlement.name,
          settlement.component,
          settlement.token,
        )
      ) {
        currentStarts.set(settlement.name, settlement);
      }
    }
    return currentStarts;
  }

  /**
   * `currentStartSettlements().get(name)`, read for `name` alone: the last of its
   * settlements, in publication order, that holds its claim or is its current attempt.
   */
  public currentStartSettlementOf(name: string): StartSettlement | undefined {
    const heldClaim = this.core.state.componentClaims.get(name)?.claim;
    let current: StartSettlement | undefined;
    for (const settlement of this.core.state.startSettlementsByName.get(name) ??
      []) {
      if (
        (heldClaim !== undefined &&
          this.core.state.startSettlements.get(heldClaim) === settlement) ||
        this.isCurrentStartAttempt(name, settlement.component, settlement.token)
      ) {
        current = settlement;
      }
    }
    return current;
  }

  /**
   * Whether `component` is still the instance registered under `name` and
   * `startAttemptToken` the start attempt last issued for it: the attempt, or the
   * settlement that recorded both, still describes the name's current start. Shared by
   * the start pipeline's supersession checks, this map, and late-start recovery.
   */
  public isCurrentStartAttempt(
    name: string,
    component: BaseComponent | undefined,
    startAttemptToken: string | undefined,
  ): boolean {
    return (
      component !== undefined &&
      this.core.registry.getComponent(name) === component &&
      this.core.state.componentStartAttemptTokens.get(name) ===
        startAttemptToken
    );
  }

  /**
   * Release every start settlement of `name`: each ends the raw start it tracks for
   * whoever captured it, not only in the registry, and every `start()` call of it still
   * running leaves `runningStarts`.
   */
  public releaseStartSettlements(name: string): void {
    for (const settlement of this.core.state.startSettlementsByName.get(name) ??
      []) {
      settlement.finish();
    }
    for (const settlement of this.core.state.runningStarts) {
      if (settlement.name === name) {
        this.deleteRunningStart(settlement);
      }
    }
  }

  /**
   * Whether a `start()` of the current registration of `name` has not settled yet, of
   * whatever attempt.
   */
  public isRawStartPending(name: string): boolean {
    const settlements = this.core.state.startSettlementsByName.get(name);
    if (settlements === undefined) {
      return this.runningStartCallOf(name) !== undefined;
    }
    // A pending raw start always has its instance recorded: `rawStartPending` is set only
    // once `recordStartAttempt()` has run.
    const component = this.core.registry.getComponent(name);
    for (const settlement of settlements) {
      if (settlement.rawStartPending && settlement.component === component) {
        return true;
      }
    }
    // An earlier start a newer attempt replaced is withdrawn from the name's index,
    // but its `start()` may still be running.
    return this.runningStartCallOf(name, component) !== undefined;
  }

  /**
   * A `start()` call of `component` under `name` that is still running, of whatever
   * attempt: the current one, one a newer attempt replaced, or one the manager gave up
   * on (`runningStarts`). `isRawStartPending()` sees only the attempts still indexed by
   * name, and a newer attempt's `recordStartAttempt()` withdraws an older one from
   * there while its call keeps running.
   */
  public runningStartCallOf(
    name: string,
    component: BaseComponent | undefined = this.core.registry.getComponent(
      name,
    ),
  ): StartSettlement | undefined {
    if (component === undefined) {
      return undefined;
    }
    for (const settlement of this.core.state.runningStartsByName.get(name) ??
      []) {
      if (settlement.component === component) {
        return settlement;
      }
    }
    return undefined;
  }

  /**
   * Whether a `start()` call of `component` under `name` is still running, counting one
   * the manager gave up on (`isHungStart()`) only with `shouldCountHung`.
   */
  public hasHoldingStart(
    name: string,
    component: BaseComponent,
    shouldCountHung: boolean,
  ): boolean {
    for (const settlement of this.core.state.runningStartsByName.get(name) ??
      []) {
      if (
        settlement.component === component &&
        (shouldCountHung || !isHungStart(settlement))
      ) {
        return true;
      }
    }
    return false;
  }

  /**
   * Whether `component` may not be started now: a `start()` call of it is still running,
   * or one that settled is still being handed to its late-start recovery. Held by the
   * instance, for every manager: registering it again, here or elsewhere, is refused
   * while it holds.
   */
  public isInstanceStartBlocked(component: BaseComponent): boolean {
    return (this.core.state.startBlockedInstances.get(component) ?? 0) > 0;
  }

  /**
   * Whether the registered instance of `name` has a late start that settled with its
   * start block still held: recovery has not yet decided whether to stop what it brought
   * up, so nothing may enter the component meanwhile.
   */
  public isLateStartAwaitingRecovery(name: string): boolean {
    const component = this.core.registry.getComponent(name);
    if (component === undefined) {
      return false;
    }
    for (const settlement of this.core.state.startSettlementsByName.get(name) ??
      []) {
      if (
        settlement.component === component &&
        settlement.isAwaitingLateStart === true &&
        !settlement.rawStartPending &&
        settlement.hasReleasedInstanceBlock !== true
      ) {
        return true;
      }
    }
    return false;
  }

  /** Lift the block one start call held on its instance, once. */
  public releaseInstanceBlock(settlement: StartSettlement): void {
    const { component } = settlement;
    if (
      component === undefined ||
      settlement.hasReleasedInstanceBlock === true
    ) {
      return;
    }
    settlement.hasReleasedInstanceBlock = true;
    const count =
      (this.core.state.startBlockedInstances.get(component) ?? 1) - 1;
    if (count > 0) {
      this.core.state.startBlockedInstances.set(component, count);
    } else {
      this.core.state.startBlockedInstances.delete(component);
    }
  }

  /**
   * Take back the block a settled start lifted, for a start handed to late-start
   * recovery after it settled - one that fulfilled past a bulk deadline: the instance
   * stays blocked until that recovery releases it.
   */
  public holdInstanceBlock(settlement: StartSettlement): void {
    const { component } = settlement;
    if (
      component === undefined ||
      settlement.hasReleasedInstanceBlock !== true
    ) {
      return;
    }
    settlement.hasReleasedInstanceBlock = false;
    this.core.state.startBlockedInstances.set(
      component,
      (this.core.state.startBlockedInstances.get(component) ?? 0) + 1,
    );
  }

  /** A `start()` call has begun: tracked until it settles or its name is released. */
  public addRunningStart(settlement: StartSettlement): void {
    if (settlement.component !== undefined) {
      this.core.state.startBlockedInstances.set(
        settlement.component,
        (this.core.state.startBlockedInstances.get(settlement.component) ?? 0) +
          1,
      );
    }
    this.core.state.runningStarts.add(settlement);
    let byName = this.core.state.runningStartsByName.get(settlement.name);
    if (byName === undefined) {
      byName = new Set();
      this.core.state.runningStartsByName.set(settlement.name, byName);
    }
    byName.add(settlement);
  }

  private deleteRunningStart(settlement: StartSettlement): void {
    this.core.state.runningStarts.delete(settlement);
    const byName = this.core.state.runningStartsByName.get(settlement.name);
    byName?.delete(settlement);
    if (byName?.size === 0) {
      this.core.state.runningStartsByName.delete(settlement.name);
    }
  }

  /** Publish a start's settlement, by its claim and by its component's name. */
  private addStartSettlement(claim: symbol, settlement: StartSettlement): void {
    this.core.state.startSettlements.set(claim, settlement);
    let byName = this.core.state.startSettlementsByName.get(settlement.name);
    if (byName === undefined) {
      byName = new Set();
      this.core.state.startSettlementsByName.set(settlement.name, byName);
    }
    byName.add(settlement);
  }

  /** Withdraw the settlement `claim` published, from both of its indexes. */
  private deleteStartSettlement(claim: symbol): void {
    const settlement = this.core.state.startSettlements.get(claim);
    if (settlement === undefined) {
      return;
    }
    this.core.state.startSettlements.delete(claim);
    const byName = this.core.state.startSettlementsByName.get(settlement.name);
    byName?.delete(settlement);
    if (byName?.size === 0) {
      this.core.state.startSettlementsByName.delete(settlement.name);
    }
  }

  // Not once another component has taken the name: a follow-up shutdown waiting on that
  // one is not waiting on this start.
  private noteStartSettled({ name, component }: StartSettlement): void {
    const registered = this.core.registry.getComponent(name);
    if (registered === undefined || registered === component) {
      this.core.shutdownPass.noteWorkSettled(name);
    }
  }
}
