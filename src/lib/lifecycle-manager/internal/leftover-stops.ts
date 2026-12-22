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
  // Set for what only a rollback left up: a shutdown begun since owns the rest of that
  // teardown, and a start begun since is a startup the caller wants. A refused automatic
  // stop outlives both: no caller ever had that component's start succeed.
  readonly rollback: {
    readonly shutdownToken: string;
    readonly startAttempts: number;
  } | null;
  // A rollback's stalls from before its startup: they hold back none of its stops.
  readonly stallsBeforeStartup: ReadonlyMap<string, ComponentStallInfo>;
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
  // The start attempt of each component whose caller asked to keep it up: that may come
  // before the automatic stop it overrules is refused.
  private readonly keptRuns = new WeakMap<BaseComponent, string | undefined>();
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
    const component = this.core.registry.getComponent(name);
    if (
      component !== undefined &&
      this.keptRuns.has(component) &&
      this.keptRuns.get(component) ===
        state.componentStartAttemptTokens.get(name)
    ) {
      this.core.shutdownPass.cancelFollowUp();
      return;
    }
    const outcome = state.lateStartCleanupOutcomes.get(name);
    this.add(
      name,
      null,
      new Map(),
      outcome?.token === state.componentStartAttemptTokens.get(name)
        ? outcome
        : undefined,
    );
  }

  /** Marks what a rollback left up, in the order the rollback stops them. */
  public addRollback(
    names: readonly string[],
    stallsBeforeStartup: ReadonlyMap<string, ComponentStallInfo>,
  ): void {
    for (const name of names) {
      const earlier = this.leftovers.get(name);
      this.leftovers.delete(name);
      // A late start already marked keeps its mark whole: its own reason to be stopped,
      // whatever starts, and every stall holding it up, older than the startup or not.
      if (earlier?.rollback === null && this.isSameRun(name, earlier)) {
        this.leftovers.set(name, earlier);
        this.recheck();
        continue;
      }
      this.add(
        name,
        {
          shutdownToken: this.core.state.shutdownToken,
          startAttempts: this.core.state.startAttemptsBegun,
        },
        stallsBeforeStartup,
        undefined,
      );
    }
  }

  /**
   * The caller asked to start a component that is up: this run of it is theirs now, not
   * a leftover. Taking a late start over also cancels a pending follow-up shutdown, as
   * starting it would, so that does not stop it either.
   */
  public keep(name: string): void {
    const component = this.core.registry.getComponent(name);
    if (component !== undefined) {
      this.keptRuns.set(
        component,
        this.core.state.componentStartAttemptTokens.get(name),
      );
    }
    const leftover = this.leftovers.get(name);
    this.leftovers.delete(name);
    // Only a late start's mark outlives the shutdown a follow-up finishes.
    if (leftover?.rollback === null && this.isSameRun(name, leftover)) {
      this.core.shutdownPass.cancelFollowUp();
    }
  }

  /** A bulk startup found everything up and succeeded: that cancels a follow-up too. */
  public keepAll(names: readonly string[]): void {
    for (const name of names) {
      this.keep(name);
    }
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
    rollback: Leftover['rollback'],
    stallsBeforeStartup: ReadonlyMap<string, ComponentStallInfo>,
    cleanupOutcome: LateStartCleanupOutcome | undefined,
  ): void {
    const { state } = this.core;
    const component = this.core.registry.getComponent(name);
    if (component === undefined || !state.runningComponents.has(name)) {
      return;
    }
    this.leftovers.set(name, {
      component,
      startToken: state.componentStartAttemptTokens.get(name),
      rollback,
      stallsBeforeStartup,
      cleanupOutcome,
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

  // Whether the mark still stands: for a rollback's, with no shutdown (a restart's stop
  // phase included) or start since.
  private isCurrent(name: string, leftover: Leftover): boolean {
    const { state } = this.core;
    return (
      this.leftovers.get(name) === leftover &&
      this.isSameRun(name, leftover) &&
      (leftover.rollback === null ||
        (state.shutdownToken === leftover.rollback.shutdownToken &&
          state.startAttemptsBegun === leftover.rollback.startAttempts))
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
    const stopContext: IndividualStopContext = {
      operation: 'stop',
      claimed: false,
      isStartupRollback: true,
      stallsBeforeStartup: leftover.stallsBeforeStartup,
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
    const { cleanupOutcome } = leftover;
    if (cleanupOutcome !== undefined) {
      state.lateStartCleanupOutcomes.set(name, cleanupOutcome);
    }
    try {
      const result = await this.core.componentStop.stopComponentInternal(
        name,
        undefined,
        stopContext,
      );
      // A stop that failed for any other reason is not tried again.
      if (
        result.code !== 'has_running_dependents' &&
        result.code !== 'shutdown_in_progress' &&
        result.code !== 'component_already_stopping'
      ) {
        this.drop(name, leftover);
      }
    } finally {
      // Kept for a stall, whose stop may still finish late.
      if (
        cleanupOutcome !== undefined &&
        state.lateStartCleanupOutcomes.get(name) === cleanupOutcome &&
        !state.stalledComponents.has(name)
      ) {
        state.lateStartCleanupOutcomes.delete(name);
      }
    }
  }

  private drop(name: string, leftover: Leftover): void {
    if (this.leftovers.get(name) === leftover) {
      this.leftovers.delete(name);
    }
  }
}
