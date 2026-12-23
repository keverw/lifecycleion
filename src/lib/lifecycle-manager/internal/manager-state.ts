import { ulid } from 'ulid';
import type { ProcessSignalManager } from '../../process-signal-manager';
import { sharedGlobal } from '../../internal/shared-global';
import type { BaseComponent } from '../base-component';
import type { StartupInterruptedByShutdownError } from '../errors';
import type {
  ComponentStallInfo,
  ComponentState,
  ShutdownMethod,
  ShutdownResult,
} from '../types';
import type { DependencyRead } from './dependency-policy';
import type { ShutdownPassOptions } from './manager-config';

// One table for every manager, in every bundled copy of the library (the ESM and
// CommonJS entry points included): a `start()` call still running keeps its instance
// from being registered anywhere until it settles. Not keyed by release - every copy
// must agree on which instances are blocked.
const START_BLOCKED_INSTANCES = sharedGlobal(
  Symbol.for('lifecycleion.startBlockedInstances.v1'),
  (value): value is WeakMap<BaseComponent, number> => value instanceof WeakMap,
  () => new WeakMap<BaseComponent, number>(),
);

/** A start and any automatic cleanup it still owns. */
export interface StartSettlement {
  readonly name: string;
  readonly promise: Promise<void>;
  /** Waiting on raw startup ended; its eventual cleanup is still owned by `promise`. */
  readonly abandoned: Promise<void>;
  readonly abandon: () => void;
  /**
   * Whether `abandon()` has run: the manager has given up on this start's `start()` - its
   * deadline or an observation failure - and stopped waiting on it. `abandoned`, read
   * synchronously (see `isGivenUp()`).
   */
  wasAbandoned?: boolean;
  readonly finish: () => void;
  didSettle: boolean;
  rawStartPending: boolean;
  /**
   * Resolves once `start()` itself has settled, or once the manager released this
   * settlement (see `releaseStartSettlements()`). `promise` can finish first: a component
   * that owns its late-start cleanup has nothing left for the manager to own after a
   * timeout, while its `start()` may still be running.
   */
  readonly rawStartDone: Promise<void>;
  /**
   * Clears `rawStartPending`, withdraws it from `runningStarts`, and resolves
   * `rawStartDone` and `rawStartSettled`. `didFulfill` is false when `start()` rejected or
   * threw: there is nothing for a late-start cleanup to stop, so the instance is free.
   */
  readonly settleRawStart: (didFulfill?: boolean) => void;
  /**
   * Resolves once `start()` itself has settled - unlike `rawStartDone`, not when the
   * manager releases this settlement. What a shutdown waits on for a `start()` call it
   * found running (`runningStarts`).
   */
  readonly rawStartSettled: Promise<void>;
  recovery?: Promise<void>;
  isAwaitingLateStart?: boolean;
  /**
   * The `haltOnStall` of the last shutdown or rollback that ended beside this start, for
   * what the manager does on its own afterward, should it hang. See
   * `StartSettlements.rememberHaltOnStall()`.
   */
  lastHaltOnStall?: boolean;
  /** An observation failure must not let unregister orphan raw startup or its cleanup. */
  didFailRawStartObservation?: boolean;
  component?: BaseComponent;
  token?: string;
  /**
   * Abort this attempt's start signal as a shutdown's cue (`abortPendingStarts`), unless
   * `start()` has settled or its signal was already aborted. Set by the attempt once it
   * has handed `start()` its signal. Answers whether it aborted the signal.
   */
  interruptStart?: (reason: StartupInterruptedByShutdownError) => boolean;
  /** Set once this start call has lifted its block on the instance. */
  hasReleasedInstanceBlock?: boolean;
  /**
   * What first aborted this attempt's start signal, if anything: its deadline, a
   * shutdown's cue, or a `start()` promise the manager could not observe. Set by the
   * attempt with `interruptStart`; the attempt's own record, kept current.
   */
  startAbort?: {
    readonly cause: 'timeout' | 'shutdown' | 'observation-failed' | undefined;
  };
}

/** Raw startup or its owned cleanup has not finished, regardless of display state. */
export function isStartUnfinished(
  settlement: StartSettlement | undefined,
): boolean {
  return (
    settlement !== undefined &&
    (settlement.rawStartPending || !settlement.didSettle)
  );
}

/** When a stop began, and whether its graceful phase timed out. */
export interface StopAttempt {
  readonly startedAt: number;
  readonly gracefulTimedOut: boolean;
}

/** What a late start's cleanup leaves once it has stopped the component. */
export interface LateStartCleanupOutcome {
  token: string;
  state: ComponentState;
  error: Error | null;
}

/**
 * A shutdown pass that has been accepted and is running.
 *
 * "A shutdown was requested while this pass was running" is a property of the pass, not of
 * the manager: a request path marks the pass that refused it, and a caller that owns a
 * pass - a `restartAllComponents()` stop phase - reads its own. The two have the same
 * lifetime by construction, so there is no window to open, close, or hand over.
 */
export interface ShutdownPass {
  /**
   * Set when a shutdown request lands while this pass is running, so the restart that
   * owns the pass skips its startup phase and nothing is started again.
   */
  shutdownRequested: boolean;

  /**
   * A `restartAllComponents()` stop phase, rather than a request to stay down. It does
   * not seed escalation: nobody has asked the process to go down yet, so there is no
   * operator cycle to start. The first signal that lands on it seeds one - see
   * `answerShutdownSignalDuringPass()`.
   */
  readonly isRestartStopPhase: boolean;

  /**
   * A follow-up shutdown the manager ran on its own, for what an earlier pass kept up
   * for work still running (`armFollowUpShutdown()`): its events say so.
   */
  readonly isFollowUp: boolean;

  /**
   * Every component marked running while this pass is active. A start in flight as the
   * pass began counts as stopped by it only if it came up here or a stop ran on it; read
   * from this record rather than inferred from `startedAt`, which a frozen or coarse
   * clock leaves unchanged across runs.
   */
  readonly cameUp: Set<string>;

  /**
   * Components whose late-start cleanup stop finished while this pass was active, at
   * once or after stalling. That stop leaves the failed start's state
   * (`starting-timed-out`, say) rather than `stopped`, so the pass reads this record to
   * report them stopped.
   */
  readonly lateCleanupStops: Set<string>;

  /**
   * Every component found stopped while this pass is active, in the order it stopped,
   * so the pass reports its stopped list in stop order however each stop reached it.
   */
  readonly stopOrder: string[];

  /**
   * Configuration refusals met stopping a component for this pass, keyed by the refused
   * component, first refusal kept: the pass's own stops, and the stop a start in flight
   * as it began runs on itself once `start()` settles. Either way the pass reports the
   * refusal while that component is still left behind when it ends.
   */
  readonly invalidOptionsRefusals: Map<string, Error | undefined>;

  /**
   * Components whose stop under this pass, run by someone other than the pass's own
   * stop loop, failed: the stop a start in flight as it began runs on itself once
   * `start()` settles, and a late start's cleanup. Under `haltOnStall` the pass halts
   * on one still running or stalled, as on a failure of its own stop.
   */
  readonly failedStops: Set<string>;

  /**
   * The `failedStops` the halt check still looks at: one that has since stopped, with
   * no stall and no start in progress, is dropped from here and kept in `failedStops`
   * for the pass's report.
   */
  readonly unsettledFailedStops: Set<string>;

  /**
   * Components a start's automatic stop under this pass left running for an active
   * dependent. No failed stop: the pass stops them itself once those dependents are
   * done, and reports one it never got to as not attempted.
   */
  readonly keptForDependents: Set<string>;

  /**
   * Components whose stall was recorded while this pass ran, by any stop. Under
   * `haltOnStall` the pass halts on one still stalled once its start is not in progress.
   * Only these are checked, so stalls recorded before the pass cost it nothing.
   */
  readonly newStalls: Set<string>;

  /**
   * Wakes the pass from a wait when a stop under it fails, a stall is recorded, or a
   * start settles - which can make a stall recorded during it one that halts - so it
   * can apply `haltOnStall` at once rather than after that wait ends.
   */
  notifyFailure: () => void;

  /**
   * Tells the pass that `name`'s state, stall, or late-start cleanup changed: a stop
   * another caller ran settled, say, or a start came up or failed. The pass looks again,
   * once it is waiting, at what that may have released. Records the name only: it runs
   * no caller code, wherever the change was made.
   */
  notifyChange: (name: string) => void;

  /** The options the pass runs with. */
  readonly options: ShutdownPassOptions;

  /**
   * The starts that requested the pass - synchronously, or through their own `lifecycle`
   * handle: neither aborted nor waited on. Set as the pass begins.
   */
  requestingStarts: ReadonlySet<StartSettlement>;

  /**
   * The components that requested the pass through their own `lifecycle` handle, as the
   * pass began. A handle request the latch refused is not among them.
   */
  requestingComponents: ReadonlySet<BaseComponent>;

  /** Settles once the pass's `timeoutMS` passes; `undefined` without one. */
  deadline: Promise<unknown> | undefined;
}

/** The running bulk startup's ordering snapshot and registration boundary. */
export interface ActiveBulkStartup {
  readonly dependencyReads: Map<BaseComponent, DependencyRead>;
  // Registrations made from rollback callbacks are refused auto-start.
  isRollingBack: boolean;
  // During initial ordering, new registrations are included in the original batch.
  isOrdering: boolean;
  // Registrations from terminal notifications start independently of this pass.
  isCompleting: boolean;
  // Filled once ordering ends. Those names are this pass's to start already.
  readonly initialOrderNames: Set<string>;
  // Names the loop has taken past its deadline check, attempted or skipped.
  readonly reachedNames: Set<string>;
  // Deferred auto-starts this pass owns and has not reached yet.
  readonly frozenAutoStarts: Set<string>;
  // Late starts whose cleanup left them up for a dependent this pass was starting. A
  // rollback stops them too, in dependency order with what the pass started, and a
  // rolled-back result reports any it could not stop.
  readonly keptLateStarts: Set<string>;
  // A signal attach under `attachSignalsOnStart` that failed for one of those: the
  // pass fails with `signal_attach_failed` at its next reconciliation, as it does for
  // a component it started itself. A component's own failure, then a timeout, ranks
  // above it as the answer, whichever happened first; the rollback runs either way.
  lateSignalAttachFailure?: { readonly name: string; readonly error: Error };
}

/** Which attempt last claimed a component, and the state its claim replaced. */
export interface ComponentClaim {
  readonly claim: symbol;
  readonly previousState: ComponentState | undefined;
  // The stop this attempt runs, once known, so the stop net can record a crash
  // as the stall that stop would have recorded.
  readonly stop?: StopAttempt;
}

/** The repeated-shutdown escalation cycle: its requests, window and armed state. */
export interface RepeatedShutdownRequestState {
  requestCount: number;
  firstMethod: ShutdownMethod | null;
  latestMethod: ShutdownMethod | null;
  firstRequestAt: number | null;
  latestRequestAt: number | null;
  repeatedWindowStartedAt: number | null;
  hasTriggeredForceShutdown: boolean;
  remainsArmedUntil: number | null;
}

/**
 * The starts running caller code that may ask for a bulk stop or restart, which a
 * shutdown pass that begins meanwhile must not join: `start()` itself while it runs,
 * and a request through the component's `lifecycle` handle until that request settles.
 * The two overlap - `start()` can make the request and return before it settles - so
 * each mark is added and deleted on its own, and a start stays in the set until its
 * last mark is deleted. Iterates each marked start once.
 */
export class InvokingStarts implements Iterable<StartSettlement> {
  private readonly marks = new Map<StartSettlement, number>();

  public add(settlement: StartSettlement): void {
    this.marks.set(settlement, (this.marks.get(settlement) ?? 0) + 1);
  }

  public delete(settlement: StartSettlement): void {
    const count = this.marks.get(settlement);

    if (count === undefined || count <= 1) {
      this.marks.delete(settlement);
    } else {
      this.marks.set(settlement, count - 1);
    }
  }

  public has(settlement: StartSettlement): boolean {
    return this.marks.has(settlement);
  }

  public [Symbol.iterator](): Iterator<StartSettlement> {
    return this.marks.keys();
  }
}

/**
 * A map that reports each key it sets or deletes, after the write: the manager's state
 * maps, so a shutdown pass hears of every change to them from one place.
 */
export class ChangeReportingMap<V> extends Map<string, V> {
  constructor(private readonly onChange: (key: string) => void) {
    super();
  }

  public override set(key: string, value: V): this {
    super.set(key, value);
    this.onChange(key);
    return this;
  }

  public override delete(key: string): boolean {
    const didDelete = super.delete(key);
    if (didDelete) {
      this.onChange(key);
    }
    return didDelete;
  }
}

/**
 * Everything `LifecycleManager` changes after construction: the registry, per-component
 * status and attempt bookkeeping, the startup and shutdown latches, escalation, and
 * signal integration.
 *
 * Plain fields, owned by no subsystem in particular: the manager and its subsystems
 * read and write them in place, so every read stays live. Bookkeeping only one
 * subsystem touches lives on that subsystem instead (the logger exit's flags on
 * `LoggerExitHook`, the stall details on `StopOutcomes`), and configuration that never
 * changes lives in the frozen `ManagerConfig`.
 */
export class LifecycleManagerState {
  // Component management
  public componentEntries: BaseComponent[] = [];

  // Operations share this committed snapshot. Publication and unregister replace
  // it once; reads during registration hooks never allocate a filtered copy.
  public components: BaseComponent[] = [];
  // `components` by name, rebuilt with it in `publishRegistry()` - its only writer - so
  // `getComponent()` and `isNameRegistered()` are lookups rather than scans of the
  // registry, which the startup loop and every dispatch made per component. A name is
  // recorded once, at registration (`nameOf()`), so it cannot drift from the snapshot.
  public componentsByName = new Map<string, BaseComponent>();

  public runningComponents: Set<string> = new Set();
  // Each write tells an active shutdown pass which component changed, so it can look
  // again at what that change may have released without polling.
  public componentStates: Map<string, ComponentState> = new ChangeReportingMap(
    (name) => this.activeShutdownPass?.notifyChange(name),
  );
  public stalledComponents: Map<string, ComponentStallInfo> =
    new ChangeReportingMap((name) =>
      this.activeShutdownPass?.notifyChange(name),
    );

  // State tracking for individual components
  public componentTimestamps: Map<
    string,
    { startedAt: number | null; stoppedAt: number | null }
  > = new Map();
  public componentErrors: Map<string, Error | null> = new Map();
  /**
   * Whether `reportUnexpectedStop()` was called with a real `Error`, as opposed to with
   * nothing or with an off-type value.
   *
   * Recorded separately because `componentErrors` holds a *normalized* error: `toError`
   * turns any reported value into an `Error`, which is what keeps a hostile value from
   * stranding the manager, but it also means `instanceof Error` cannot answer "did the
   * component explain why it stopped?". The overlapping-startup-failure
   * rule in `startComponent` depends on that distinction.
   */
  public componentUnexpectedStopHadError: Map<string, boolean> = new Map();
  public componentStartAttemptTokens: Map<string, string> = new Map();
  // The start token of the last attempt that brought each component up (not a late
  // start's cleanup, which marks it running only to stop it). A start a newer attempt
  // replaced is cleaned up under that attempt's token only if it never came up.
  public startTokenThatCameUp: Map<string, string> = new Map();
  public pendingBulkStartupCleanup = new Map<string, string>();
  // Components marked running whose `attachSignalsOnStart` check has not run yet. Not
  // counted as another component up by that check (`isAnotherComponentUp()`): two that
  // come up in the same turn would otherwise each leave the attach to the other.
  public componentsAwaitingSignalCheck = new Set<string>();
  // The state and error a late-start cleanup's stop leaves its component in, keyed by
  // name with the cleanup's start token. Written by `markComponentStopped()` itself, so
  // the cleanup's `component:stopped` carries the status the component keeps rather than
  // a `stopped` the cleanup then rewrote without an event.
  public lateStartCleanupOutcomes = new Map<string, LateStartCleanupOutcome>();

  // Published before start callbacks run; settlement includes automatic stop cleanup.
  public readonly startSettlements = new Map<symbol, StartSettlement>();
  // The same settlements by component name, kept in step by `addStartSettlement()` /
  // `deleteStartSettlement()`: `isRawStartPending()` runs for every dispatch target, and
  // scanning every settlement there made a broadcast quadratic.
  public readonly startSettlementsByName = new Map<
    string,
    Set<StartSettlement>
  >();
  public readonly invokingStarts = new InvokingStarts();
  // Components with a bulk stop or restart request outstanding through their own
  // `lifecycle` handle, each with how many (`requestedBy()`): a stop of one may be
  // awaiting the pass that request began, so that pass does not wait for it.
  public readonly requestingComponents = new Map<BaseComponent, number>();
  // Set while the logger exit hook calls `stopAllComponents()`, and taken by the built-in
  // method that call reaches before it runs any caller code: the pass it begins was
  // requested by the logger, not by the hook whose log line triggered the exit - nothing
  // can await an exit - so it records no requesters and stops their dependencies.
  public isLoggerExitShutdownCall = false;

  // The handle requests (`requestedBy()`) whose call is running right now, innermost
  // last. The built-in `stopAllComponents()` or `restartAllComponents()` that such a call
  // reaches synchronously claims it, and drops its marks once it has decided - refused,
  // or a pass begun that captured them before its first await - so a refused request
  // leaves none for a later pass to capture. A request an override forwards only after
  // awaiting is no longer here by then, and keeps its marks until it settles.
  public readonly handleRequests: Array<{
    isClaimed: boolean;
    release: () => void;
  }> = [];
  // Every `start()` call still running, of whatever attempt: the current one, one a newer
  // attempt replaced, or one the manager gave up on. Added as `start()` is called, and
  // withdrawn once that call settles or its registration is released. A shutdown does
  // not stop a component, or anything it depends on, while a call of it is in here.
  public readonly runningStarts = new Set<StartSettlement>();
  // `runningStarts` by component name, kept in step by `StartSettlements`: hook entry
  // asks it for every dispatch target, and a scan of every running start there made a
  // broadcast quadratic.
  public readonly runningStartsByName = new Map<string, Set<StartSettlement>>();
  // Bumped each time a component is marked running, so a shutdown pass can tell
  // whether anything came up since it last looked without scanning the running set.
  public runningComponentsMarked = 0;
  // Bumped each time a start attempt begins - every start, individual or bulk, once its
  // checks have passed and it records its attempt, not one refused before that - and
  // as a restart's stop takes its claim, so a follow-up shutdown or rollback leftover can
  // tell that a start the caller wants began after it was armed, finished or not.
  public startAttemptsBegun = 0;
  // Bumped each time a start or a late-start cleanup settles, a component's stop is
  // recorded (a stall that resolved late included), a component newly stalls, or a
  // stall ends otherwise: a shutdown pass compares it at its last look and as it ends, to arm its
  // follow-up shutdown.
  public settledWorkCount = 0;
  // Each component instance with a `start()` call still running, or one whose late
  // start's recovery has not yet decided whether to stop it. Keyed by the instance, not
  // its registration, and shared by every manager: an instance held here cannot be
  // registered again, with this manager or another, until it is released. The
  // one-start-at-a-time rule reads this.
  public readonly startBlockedInstances = START_BLOCKED_INSTANCES;
  // The shutdown pass that most recently began, when it asked to abort pending starts
  // (`abortPendingStarts`), keyed by its `shutdownToken`. A start whose caller code began
  // that pass after the start claimed its component - before it could be interrupted -
  // delivers the pass's cue to itself (see `ComponentStart.queueMissedShutdownCue()`),
  // unless its lifecycle handle requested the pass from a starting listener. Cleared once
  // the pass ends.
  public pendingStartAbortRequest:
    | {
        shutdownToken: string;
        method: ShutdownMethod;
        requestingStarts: ReadonlySet<StartSettlement>;
      }
    | undefined;
  // Use per-stop ULIDs instead of incrementing counters because a stalled
  // component can be unregistered and replaced by a same-name instance before
  // the old floating stop promise settles.
  public componentStopAttemptTokens: Map<string, string> = new Map();
  // The tokens of the earlier attempts of the stop a stalled component's force retry
  // continues: its original graceful/force attempt and any earlier retries. Each retry
  // issues its own token, but those attempts' hooks may still finish late, and that
  // finishes the same stop - so their late resolution still clears the stall. Reset by
  // any token issued for a new stop or run.
  public stalledStopEarlierTokens: Map<string, Set<string>> = new Map();
  public pendingForceStopWaiters: Map<string, Set<() => void>> = new Map();
  public unexpectedStopsDuringStartup: Map<string, Error | null> = new Map();

  // State flags
  public isStarting = false;
  // Called once each as a bulk startup releases its latch: work that a running startup
  // only put off, such as a requester's follow-up shutdown.
  public readonly startupEndWaiters = new Set<() => void>();
  public autoAttachedSignalsDuringStartup = false;
  // Auto-starts inherited from a restart gap, accepted during initial ordering, or
  // queued for a follow-up batch. Removed when their batch freezes its order; those
  // still pending when startup ends are reported as abandoned.
  // Only ever non-empty while `isStarting` holds, which also refuses every unregister.
  public deferredAutoStartNames = new Set<string>();
  // Accepted restart stop phases awaiting a startup latch. Each owns its gap
  // registrations until a startup claims the registry or that restart abandons them.
  public readonly pendingRestartAutoStarts = new Set<Set<string>>();
  // The running bulk startup's ordering snapshot and registration boundary.
  public activeBulkStartup: ActiveBulkStartup | null = null;
  public isStarted = false;
  // Unique token used to detect shutdowns that happened during async start().
  public shutdownToken = ulid();
  // The shutdown pass currently running, or `null` when none is. It is the shutdown
  // latch - `isShuttingDown` reads it - so a request refused as "already in progress"
  // can always be recorded against the pass that refused it. See {@link ShutdownPass}.
  public activeShutdownPass: ShutdownPass | null = null;
  // How many requests to stay down have arrived, whether accepted as a pass or refused
  // and recorded on a running one. A restart compares it across its stop: see
  // `restartAllComponentsOperation()` and `restartComponentOperation()`.
  public stayDownRequestCount = 0;
  // Each registered component's name, read once when it is committed to the registry.
  // See the manager's `nameOf()`.
  public readonly registeredNames = new WeakMap<BaseComponent, string>();

  // Registry bookkeeping exists while the component receives its lifecycle ref and
  // registration hook. Those overrides can re-enter, but may still throw and roll
  // registration back. Never let start() acquire resources for an uncommitted entry:
  // rollback would remove the only manager record capable of stopping them.
  public readonly pendingRegistrations = new Set<BaseComponent>();
  // Rollback removes registry entries before cleanup hooks, but keeps their original
  // names reserved independently until cleanup returns. Registry readers never need
  // to know about half-rolled-back entries or filter them at individual call sites.
  public readonly rollbackReservations = new Map<BaseComponent, string>();
  // Successful registrations retain their validated read for reports and checks of
  // components committed by nested hooks, without probing caller getters again.
  // Kept from the commit until the component is unregistered.
  public readonly committedDependencyReads = new WeakMap<
    BaseComponent,
    DependencyRead
  >();
  // How deep the manager is inside escalation handling - `onForceShutdown` and the
  // escalation events it emits. A shutdown request made from in there continues the
  // cycle being handled rather than starting one. See `acceptShutdownPass()`.
  public escalationHandlingDepth = 0;
  // Narrower than `escalationHandlingDepth`: only while `onForceShutdown` and the
  // `shutdown-escalation-forced` listeners run. The logger exit hook keys on this one - an
  // exit from there is the force itself - and not on the wider depth, which also covers a
  // fresh request's `signal:shutdown` listeners, where an exit must still wait.
  public forceHandlingDepth = 0;
  // Every claim an attempt still running has taken, owned or since superseded. A
  // failure is a refusal only for an attempt that never claimed - one that claimed has
  // acted, whoever holds the component now. Removed by the attempt's net as it settles.
  public readonly claimsTaken = new Set<symbol>();
  // Which attempt last claimed each component as `starting`, `stopping` or
  // `force-stopping`, and the state it replaced. The start and stop nets act on a
  // component only through a claim they own: an attempt that crashed before claiming
  // it - while another claimed it across an `await` - must leave that other attempt's
  // claim alone.
  public readonly componentClaims = new Map<string, ComponentClaim>();
  public shutdownMethod: ShutdownMethod | null = null;
  public lastShutdownResult: ShutdownResult | null = null;
  public repeatedShutdownRequestState: RepeatedShutdownRequestState = {
    requestCount: 0,
    firstMethod: null,
    latestMethod: null,
    firstRequestAt: null,
    latestRequestAt: null,
    repeatedWindowStartedAt: null,
    hasTriggeredForceShutdown: false,
    remainsArmedUntil: null,
  };

  // Signal management
  public processSignalManager: ProcessSignalManager | null = null;

  /** Claim the innermost running handle request, if one is running and unclaimed. */
  public claimHandleRequest(): { release: () => void } | undefined {
    const request = this.handleRequests.at(-1);
    if (request === undefined || request.isClaimed) {
      return undefined;
    }
    request.isClaimed = true;
    return request;
  }
}
