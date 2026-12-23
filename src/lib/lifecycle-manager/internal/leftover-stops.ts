import { reportCallbackError } from '../../safe-handle-callback';
import type { BaseComponent } from '../base-component';
import type { ComponentStallInfo } from '../types';
import type { IndividualStopContext } from './component-stop';
import type { ManagerCore } from './manager-core';
import type { LateStartCleanupOutcome } from './manager-state';

/** Why a component is still up though the manager means to stop it. */
interface Leftover {
  readonly component: BaseComponent;
  readonly startToken: string | undefined;
  // Whether its automatic stop was refused, rather than only a rollback leaving it up: no
  // caller ever had its start succeed, so this outlives a shutdown or a start begun since.
  // Either ends a rollback's mark: that shutdown owns the rest of the teardown, and that
  // start is a startup the caller wants.
  readonly isRefusedStop: boolean;
  // A rollback's stalls from before its startup: they hold back none of its stops.
  readonly stallsBeforeStartup: ReadonlyMap<string, ComponentStallInfo>;
  // The rollback's `keepStuckDependencies`, or undefined for a refused automatic stop.
  readonly keepStuckDependencies: boolean | undefined;
  // The last shutdown, and the count of starts, begun as this was marked: once there has
  // been another of either, the rollback's settings above no longer apply.
  readonly shutdownToken: string;
  readonly startAttempts: number;
  // The state and error a late start's cleanup leaves once it is stopped.
  readonly cleanupOutcome: LateStartCleanupOutcome | undefined;
}

/**
 * Components the manager still has to stop itself: what a startup rollback left up, and
 * a start's automatic stop refused while something depending on the component was
 * active. Nothing else stops them when no shutdown comes, and running alone does not
 * tell them from components the caller wants, so each is marked here.
 *
 * Only the mark is kept. What holds a component up is never recorded: each time any
 * start, stop, cleanup or stall ends, every marked component is asked about again, and
 * is stopped once nothing depending on it is active, one at a time, as every teardown
 * here is. A caller who asks to start one that is up takes it over (`keep()`). A
 * needless look costs one refused stop, while a list of what to wait for could miss
 * work that began after it was made.
 */
export class LeftoverStops {
  // In the order they are stopped, dependents first where the caller knows it. One whose
  // dependent is stopped after it is reached by the next look.
  private readonly leftovers = new Map<string, Leftover>();
  private isLookQueued = false;
  private isLooking = false;
  // Set when something ends while a look runs, which then looks again.
  private isLookWanted = false;
  // Bound once, so the startup's waiter set holds it once however often it is added.
  private readonly lookAfterStartup: () => void;

  constructor(private readonly core: ManagerCore) {
    this.lookAfterStartup = (): void => {
      this.queueLook();
    };
  }

  /** Marks a component whose automatic stop was refused for its active dependents. */
  public addRefusedStop(name: string): void {
    const { state } = this.core;
    const outcome = state.lateStartCleanupOutcomes.get(name);
    this.add(
      name,
      true,
      new Map(),
      outcome?.token === state.componentStartAttemptTokens.get(name)
        ? outcome
        : undefined,
      undefined,
    );
  }

  /**
   * Whether `name` is a late start left up for its dependents. Its cleanup's rules
   * still apply to it in a rollback: every stall holds it up, older than the startup
   * or not. Not another refused automatic stop, such as after a failed signal attach.
   */
  public isLateStart(name: string): boolean {
    const leftover = this.leftovers.get(name);
    return (
      leftover?.cleanupOutcome !== undefined && this.isSameRun(name, leftover)
    );
  }

  /**
   * Runs `stop`, a stop the manager makes of `name`, so that a late start left up ends
   * as its own cleanup would leave it - `starting-timed-out` or `failed`, with its error -
   * whichever stop reaches it: this class's, a shutdown's or a rollback's. One that finds
   * another stop already running leaves the outcome to that stop.
   */
  public stopAsCleanup<T>(name: string, stop: () => Promise<T>): Promise<T> {
    const leftover = this.leftovers.get(name);
    const outcome =
      leftover !== undefined && this.isSameRun(name, leftover)
        ? leftover.cleanupOutcome
        : undefined;
    if (outcome === undefined || this.core.claims.isInFlight(name)) {
      return stop();
    }
    const { state } = this.core;
    state.lateStartCleanupOutcomes.set(name, outcome);
    return stop().finally(() => {
      // Kept for a stall, whose stop may still finish late, and for another stop that
      // took the component first.
      if (
        state.lateStartCleanupOutcomes.get(name) === outcome &&
        !state.stalledComponents.has(name) &&
        !this.core.claims.isInFlight(name)
      ) {
        state.lateStartCleanupOutcomes.delete(name);
      }
    });
  }

  /** Marks what a rollback left up, in the order the rollback stops them. */
  public addRollback(
    names: readonly string[],
    stallsBeforeStartup: ReadonlyMap<string, ComponentStallInfo>,
    shouldKeepStuckDependencies: boolean,
  ): void {
    for (const name of names) {
      const earlier = this.leftovers.get(name);
      // A refused automatic stop has its own reason to be stopped, whatever starts.
      const refused =
        earlier?.isRefusedStop === true && this.isSameRun(name, earlier)
          ? earlier
          : undefined;
      const isLateStart = this.isLateStart(name);
      this.leftovers.delete(name);
      this.add(
        name,
        refused !== undefined,
        isLateStart ? new Map() : stallsBeforeStartup,
        refused?.cleanupOutcome,
        shouldKeepStuckDependencies,
      );
    }
  }

  /**
   * The caller asked to start a component that is up: this run of it is theirs now, not
   * a leftover. That cancels a pending follow-up shutdown, as starting one that is down
   * does, so that does not stop it either.
   */
  public keep(name: string): void {
    // The caller's own run from here, so the timeout it came up after is over.
    if (this.isLateStart(name)) {
      this.core.state.componentErrors.set(name, null);
    }
    this.leftovers.delete(name);
    this.core.shutdownPass.cancelFollowUp();
  }

  /** A bulk startup found everything up and succeeded: that cancels a follow-up too. */
  public keepAll(names: readonly string[]): void {
    for (const name of names) {
      this.keep(name);
    }
    // With nothing registered, too.
    this.core.shutdownPass.cancelFollowUp();
  }

  /**
   * Called as anything that can hold a component up ends. Looks one timer turn later, so
   * the caller awaiting it sees its answer first.
   */
  public recheck(): void {
    if (this.leftovers.size === 0) {
      return;
    }
    if (this.isLooking) {
      this.isLookWanted = true;
      return;
    }
    this.queueLook();
  }

  private add(
    name: string,
    isRefusedStop: boolean,
    stallsBeforeStartup: ReadonlyMap<string, ComponentStallInfo>,
    cleanupOutcome: LateStartCleanupOutcome | undefined,
    shouldKeepStuckDependencies: boolean | undefined,
  ): void {
    const { state } = this.core;
    const component = this.core.registry.getComponent(name);
    if (component === undefined || !state.runningComponents.has(name)) {
      return;
    }
    this.leftovers.set(name, {
      component,
      startToken: state.componentStartAttemptTokens.get(name),
      isRefusedStop,
      stallsBeforeStartup,
      cleanupOutcome,
      keepStuckDependencies: shouldKeepStuckDependencies,
      shutdownToken: state.shutdownToken,
      startAttempts: state.startAttemptsBegun,
    });
    // What held it up may have ended between its refusal and now.
    this.recheck();
  }

  private queueLook(): void {
    if (this.isLookQueued) {
      return;
    }
    this.isLookQueued = true;
    setTimeout(() => {
      this.isLookQueued = false;
      this.look().catch((error: unknown) => {
        reportCallbackError('lifecycle-manager leftover stop', error);
      });
    }, 0);
  }

  // Whether it is still the same run of the same registration, still up.
  private isSameRun(name: string, leftover: Leftover): boolean {
    const { state } = this.core;
    return (
      state.runningComponents.has(name) &&
      this.core.registry.getComponent(name) === leftover.component &&
      state.componentStartAttemptTokens.get(name) === leftover.startToken
    );
  }

  // Whether no shutdown (a restart's stop phase included) or start has begun since the mark.
  private isRollbackCurrent(leftover: Leftover): boolean {
    const { state } = this.core;
    return (
      state.shutdownToken === leftover.shutdownToken &&
      state.startAttemptsBegun === leftover.startAttempts
    );
  }

  // Whether the mark still stands.
  private isCurrent(name: string, leftover: Leftover): boolean {
    return (
      this.leftovers.get(name) === leftover &&
      this.isSameRun(name, leftover) &&
      (leftover.isRefusedStop || this.isRollbackCurrent(leftover))
    );
  }

  private async look(): Promise<void> {
    if (this.isLooking) {
      this.isLookWanted = true;
      return;
    }
    this.isLooking = true;
    try {
      do {
        this.isLookWanted = false;
        for (const [name, leftover] of [...this.leftovers]) {
          // A bulk startup owns what is up until it ends.
          if (this.core.state.isStarting) {
            this.core.state.startupEndWaiters.add(this.lookAfterStartup);
            return;
          }
          // So does a shutdown, which looks for them again as it ends.
          if (this.core.shutdownPass.isShuttingDown) {
            return;
          }
          await this.stopLeftover(name, leftover);
        }
      } while (this.isLookWanted);
    } finally {
      this.isLooking = false;
    }
  }

  private async stopLeftover(name: string, leftover: Leftover): Promise<void> {
    const { state } = this.core;
    if (!this.isCurrent(name, leftover)) {
      this.drop(name, leftover);
      return;
    }
    const componentState = state.componentStates.get(name);
    // One another stop already has is left to it: its ending looks again.
    if (componentState === 'stopping' || componentState === 'force-stopping') {
      return;
    }
    const isRollbackCurrent = this.isRollbackCurrent(leftover);
    const stopContext: IndividualStopContext = {
      operation: 'stop',
      claimed: false,
      isStartupRollback: true,
      stallsBeforeStartup: isRollbackCurrent
        ? leftover.stallsBeforeStartup
        : undefined,
      keepStuckDependencies: isRollbackCurrent
        ? leftover.keepStuckDependencies
        : undefined,
      // Checked again right at the claim: a getter the stop reads can begin a shutdown.
      hasShutdownBegun: () =>
        this.core.shutdownPass.isShuttingDown ||
        !this.isCurrent(name, leftover),
      isQuietAboutDependents: true,
    };
    // Dependents first, before any getter of the component runs.
    if (
      this.core.componentStop.checkIndividualStopDependents(
        name,
        stopContext,
      ) !== undefined
    ) {
      return;
    }
    const result = await this.stopAsCleanup(name, () =>
      this.core.componentStop.stopComponentInternal(
        name,
        undefined,
        stopContext,
      ),
    );
    // A stop that failed for any other reason is not tried again.
    if (
      result.code !== 'has_running_dependents' &&
      result.code !== 'shutdown_in_progress' &&
      result.code !== 'component_already_stopping'
    ) {
      this.drop(name, leftover);
    }
  }

  private drop(name: string, leftover: Leftover): void {
    if (this.leftovers.get(name) === leftover) {
      this.leftovers.delete(name);
    }
  }
}
