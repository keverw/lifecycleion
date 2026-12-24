import type { Logger } from '../logger';
import type { EventEmitterProtected } from '../event-emitter';
import type { ProcessSignalManagerStatus } from '../process-signal-manager';

/**
 * Component configuration options passed to BaseComponent constructor.
 * Null or omitted durations use defaults; NaN/other non-numbers and negative durations throw.
 * Positive Infinity is capped at the runtime timer ceiling before minimums apply.
 */
export interface ComponentOptions {
  /** Unique component name (must be kebab-case) */
  name: string;

  /** Names of components this one depends on (default: []) */
  dependencies?: string[] | null;

  /**
   * If true, startup failure doesn't trigger rollback (default: false). Must be a
   * boolean: `null` or omitted selects the default, and anything else makes the
   * constructor throw a `TypeError`.
   */
  optional?: boolean | null;

  /** Time to wait for start() in milliseconds (default: 30000, 0 = disabled) */
  startupTimeoutMS?: number | null;

  /** Time to wait for graceful shutdown in milliseconds (default: 5000, minimum: 1000) */
  shutdownGracefulTimeoutMS?: number | null;

  /** Time to wait for force shutdown in milliseconds (default: 2000, minimum: 500) */
  shutdownForceTimeoutMS?: number | null;

  /** Time to wait for healthCheck() in milliseconds (default: 5000, 0 = disabled) */
  healthCheckTimeoutMS?: number | null;

  /** Time to wait for onReload/onInfo/onDebug in milliseconds (default: 5000, 0 = disabled) */
  signalTimeoutMS?: number | null;

  /**
   * Whether the component cleans up after its own late start (default: false). If the
   * manager gives up on a start it aborts the start signal - its `startupTimeoutMS`, a
   * `startAllComponents()` / `restartAllComponents()` deadline, a shutdown's
   * `abortPendingStarts` cue, or a `start()` promise it cannot observe - and a `start()`
   * that completes anyway is stopped by the manager with `stop()`, unless this is
   * `true`: the component then undoes that late start itself, with a `signal.aborted`
   * check as the last step before `start()` returns or from an `'abort'` listener while
   * it is still running. A shutdown's cue that lands only after `start()` settled, and a
   * start that resolved but lost to a bulk deadline in the same moment (not aborted at
   * all), are cleaned up by the manager even when this is `true`. Must be a boolean.
   */
  ownsLateStartCleanup?: boolean | null;
}

/**
 * Possible states a component can be in
 */
export type ComponentState =
  | 'registered' // Registered but never started
  | 'starting' // start() in progress
  | 'starting-timed-out' // start() timed out (observability only)
  | 'running' // start() completed successfully
  | 'failed' // Optional component failed to start
  | 'stopping' // stop() in progress (graceful phase)
  | 'force-stopping' // onShutdownForce() in progress
  | 'stopped' // stop() completed (can be restarted)
  | 'stalled'; // Failed to stop within timeout

/**
 * Detailed status information for a component
 */
export interface ComponentStatus {
  /** Component name */
  name: string;

  /** Current state */
  state: ComponentState;

  /** Unix timestamp (ms) when start() completed */
  startedAt: number | null;

  /** Unix timestamp (ms) when stop() completed */
  stoppedAt: number | null;

  /**
   * Last error from start/stop/message.
   *
   * Kept across a restart until the new run reaches `running`: while a component is
   * `starting` again after a failure, `lastError` still names that failure, and it is
   * cleared when the start succeeds - or by a clean stop. A reader that treats a
   * non-null `lastError` as "failed" should read it together with `state`.
   */
  lastError: Error | null;

  /** If stalled, details about why */
  stallInfo: ComponentStallInfo | null;
}

/**
 * Information about why a component is stalled
 */
export interface ComponentStallInfo {
  /** Component name */
  name: string;

  /** Which shutdown phase failed */
  phase: 'graceful' | 'force';

  /** Reason for stall */
  reason: 'timeout' | 'error' | 'both';

  /** When shutdown started for this component */
  startedAt: number;

  /** When the stall occurred */
  stalledAt: number;

  /** Error that caused the stall (if applicable) */
  error?: Error;
}

/**
 * How shutdown was triggered
 */
export type ShutdownMethod = 'manual' | 'SIGINT' | 'SIGTERM' | 'SIGTRAP';

/**
 * Base interface for all operation results
 *
 * Provides consistent structure across all operations with common fields
 * for success status, error handling, and optional component status.
 */
export interface BaseOperationResult {
  /** Whether the operation succeeded */
  success: boolean;

  /** Human-readable explanation if !success */
  reason?: string;

  /** Machine-readable failure code if !success */
  code?: string;

  /** Underlying error if applicable */
  error?: Error;

  /** Component status after the operation (if applicable) */
  status?: ComponentStatus;
}

/**
 * Result of an individual component operation (start/stop/restart)
 */
export interface ComponentOperationResult extends BaseOperationResult {
  /** Component name */
  componentName: string;

  /** Machine-readable failure code if !success */
  code?: ComponentOperationFailureCode;
}

/**
 * Options for manually starting a component
 */
export interface StartComponentOptions {
  /**
   * If true, allow starting even when required dependencies are registered
   * but not running. Missing dependencies still cause failure.
   * This is an explicit override that bypasses normal dependency checks.
   */
  allowNonRunningDependencies?: boolean | null;

  /**
   * If true, allow starting a component during bulk startup (startAllComponents).
   * By default, startComponent() is blocked during bulk operations to prevent
   * interference with dependency ordering. However, if the component's dependencies
   * are already running, this option allows you to start it dynamically.
   *
   * Note: Starting during shutdown is NEVER allowed, regardless of this option.
   *
   * Default: false
   */
  allowDuringBulkStartup?: boolean | null;

  /**
   * If true, force starting this component even if it's stalled without requiring
   * it to be unregistered or retried via stopAllComponents({ retryStalled: true }) first.
   *
   * Default: false
   */
  forceStalled?: boolean | null;
}

/**
 * Options for manually stopping a component
 */
export interface StopComponentOptions {
  /**
   * If true, force immediate shutdown without graceful period
   * Calls onShutdownForce(signal) directly, bypassing normal stop() flow; its signal
   * aborts at the component's shutdownForceTimeoutMS, as in any force phase
   * (default: false)
   */
  forceImmediate?: boolean | null;

  /**
   * Override the component's configured shutdown timeout in milliseconds
   * If not specified, uses the component's shutdownGracefulTimeoutMS
   * Only applies when forceImmediate is false. It is also when the signal passed to
   * stop(signal) aborts if stop() is still pending.
   */
  timeout?: number | null;

  /**
   * If true, allows stopping a component even if other running components depend on it,
   * directly or through components that are down
   * Without this flag, stopping a component with running dependents will fail
   * (default: false)
   */
  allowStopWithRunningDependents?: boolean | null;
}

/**
 * Options for restarting a component (stop + start)
 *
 * Combines options for both stop and start phases.
 */
export interface RestartComponentOptions {
  /** Options for the stop phase */
  stopOptions?: StopComponentOptions | null;

  /** Options for the start phase */
  startOptions?: StartComponentOptions | null;
}

/**
 * Stable, machine-readable failure codes for individual component operations.
 * `invalid_options` is an expected refusal of an option the manager validates itself - an
 * invalid timeout, or (for a start or restart) a component `ownsLateStartCleanup` that is
 * not a boolean - not a callback crash.
 * `error` is a component's own hook failing (`start()` or `stop()` threw or rejected,
 * `onShutdownForce()` failed), as `error` is for every other call that runs your code.
 * `operation_crashed` is the operation itself throwing - a bug in the manager, or a
 * component getter that broke its contract - and is never an expected outcome.
 */
export type ComponentOperationFailureCode =
  | 'invalid_options'
  | 'component_not_found'
  | 'component_already_running'
  | 'component_already_starting'
  | 'component_already_stopping'
  | 'component_not_running'
  | 'component_stalled'
  | 'missing_dependency'
  | 'dependency_not_running'
  | 'has_running_dependents'
  | 'startup_in_progress'
  | 'shutdown_in_progress'
  | 'component_unexpected_stop'
  | 'component_startup_timeout'
  | 'component_shutdown_timeout'
  | 'restart_stop_failed'
  | 'restart_start_failed'
  // restartComponent() skipped its start for a request to stay down.
  | 'shutdown_requested_during_restart'
  | 'signal_attach_failed'
  // An auto-start refused because the active bulk startup is already rolling back.
  | 'startup_rolled_back'
  | 'error'
  | 'operation_crashed';

/**
 * Failure codes for unregister operations
 */
export type UnregisterFailureCode =
  | 'component_not_found'
  | 'component_running'
  | 'component_starting'
  | 'component_stopping'
  | 'stop_failed'
  | 'bulk_operation_in_progress'
  | 'invalid_options'
  | 'operation_crashed';

/**
 * Additional details for why unregister stop failed
 */
export type UnregisterStopFailureReason =
  // Already stalled from an earlier stop: no stop was attempted. Or the unregister's
  // stop succeeded (`wasStopped: true`), but caller code started the component again
  // and that run stalled before the unregister finished. A stop the unregister runs
  // that stalls is reported by how it failed.
  | 'stalled'
  | 'timeout'
  | 'error'
  // The stop itself crashed; the component may be left stalled or still running.
  | 'operation_crashed';

/**
 * Result of unregistering a component
 */
export interface UnregisterComponentResult extends BaseOperationResult {
  /** Component name */
  componentName: string;

  /** Machine-readable failure code if !success */
  code?: UnregisterFailureCode;

  /** More detail when stop_failed occurs */
  stopFailureReason?: UnregisterStopFailureReason;

  /** Whether this call stopped the component before unregistering it */
  wasStopped: boolean;

  /** Whether the component was found in registry */
  wasRegistered: boolean;
}

/**
 * Result of starting all components
 */
export interface StartupResult {
  /**
   * True if all required components started before completion notifications.
   * Those notifications do not reopen rollback if a component subsequently stops.
   */
  success: boolean;

  /**
   * Names of components that started successfully. On success, snapshots those still
   * running after completion notifications. When shutdown interrupts startup,
   * includes only components from this pass still running when the result is returned.
   */
  startedComponents: string[];

  /** Optional components that failed (app continues) */
  failedOptionalComponents: Array<{
    name: string;
    error: Error;
  }>;

  /**
   * Components skipped because a required dependency failed, stalled or was itself
   * skipped. An optional dependency that did so does not block its dependents.
   */
  skippedDueToDependency: string[];

  /** Stalled components actually skipped with ignoreStalledComponents; absent when none were skipped. */
  skippedDueToStall?: string[];

  /** Present if stalled components blocked startup */
  blockedByStalledComponents?: string[];

  /** Reason for failure (when success is false) */
  reason?: string;

  /** Error code (when success is false) */
  code?:
    | 'already_in_progress'
    | 'component_unexpected_stop'
    | 'shutdown_in_progress'
    | 'dependency_cycle'
    | 'no_components_registered'
    | 'stalled_components_exist'
    | 'partial_state'
    | 'required_component_failed'
    | 'shutdown_requested_during_restart'
    | 'signal_attach_failed'
    | 'startup_timeout'
    | 'invalid_options'
    | 'operation_crashed';

  /** Error object for invalid options, dependency cycles, or unexpected failures. */
  error?: Error;

  /** Total startup duration in milliseconds */
  durationMS?: number;

  /** Present if startup timed out */
  timedOut?: boolean;
}

/**
 * Result of stopping all components
 */
export interface ShutdownResult {
  /** True if all components stopped cleanly */
  success: boolean;

  /** Names of components that stopped successfully */
  stoppedComponents: string[];

  /** Components that failed to stop */
  stalledComponents: ComponentStallInfo[];

  /** How long shutdown took */
  durationMS: number;

  /** True if shutdown exceeded the timeout and returned partial results */
  timedOut?: boolean;

  /** Reason for failure (when success is false) */
  reason?: string;

  /**
   * Error code (when success is false).
   * `cleanup_incomplete` means cleanup remains pending. `partial_state` can
   * describe either a preparation refusal or a completed shutdown pass that
   * left stalled/running components; it does not imply no shutdown ran.
   */
  code?:
    | 'already_in_progress'
    | 'partial_state'
    | 'shutdown_timeout'
    | 'cleanup_incomplete'
    | 'invalid_options'
    | 'operation_crashed';

  /** The validation error or thrown value when the pass itself failed. */
  error?: Error;
}

/**
 * Options for stopping all components
 */
export interface StopAllOptions {
  /**
   * Global shutdown timeout in milliseconds (default: 30000).
   * Zero disables the deadline, including while joining ordinary in-flight starts
   * and their cleanup. If an unresolved start times out during this wait, shutdown
   * returns `cleanup_incomplete` and releases its latch.
   * Cleanup already underway is still joined. Already timed-out unresolved starts are
   * not joined; `keepStuckDependencies` decides whether what they depend on stays up. Synchronous self-requesting start hooks are not
   * joined either, but what they depend on stays up unless allowStopWithPendingStarts is
   * explicitly enabled. Neither is a
   * start requesting through its component's own `lifecycle` handle, even after it has
   * yielded. A start() that yields and then awaits the manager's own stopAllComponents()
   * cannot be recognized as the requester: the pass joins it, so that wait lasts until
   * this deadline - or, when this is zero, until the start's own startup timeout, if any.
   */
  timeoutMS?: number | null;
  /** Retry stalled components during stopAllComponents (default: true) */
  retryStalled?: boolean | null;
  /**
   * Whether what a stuck component depends on stays up (default: true): a stalled one, or
   * a start the manager gave up on whose `start()` is still pending, which may have come
   * up. Everything else is stopped either way. A component whose stop was refused and left
   * it running keeps up what it depends on whatever this says. In `shutdownOptions` it
   * also decides that for stopComponent() beside such a start. Its default is the manager's own `keepStuckDependencies`.
   */
  keepStuckDependencies?: boolean | null;
  /**
   * Allow stopping dependencies while start() remains unresolved (default: false).
   * Skips waiting for those starts so the shutdown budget is available for stops.
   * Does not cancel start(); unfinished work still produces cleanup_incomplete.
   * Cleanup already underway and other stop failures retain dependency protection.
   * restartAllComponents always disables this override, including when configured globally.
   */
  allowStopWithPendingStarts?: boolean | null;
  /**
   * Wait for a start the manager has given up on - its `startupTimeoutMS` or a bulk
   * deadline passed, or its promise could not be observed - while its `start()` is still
   * unresolved, keeping up what it depends on meanwhile, instead of answering
   * `cleanup_incomplete` (default: false).
   * Applies whether it was given up on before the pass began or while the pass waited on
   * it, and to an earlier start of a component that a retry has since replaced.
   * The wait is bounded by `timeoutMS`: when it runs out, the pass answers
   * `shutdown_timeout`, and `keepStuckDependencies` decides what stays up. With `timeoutMS: 0` it lasts until `start()` settles. Once it does, its late cleanup
   * stops it and the pass goes on to its dependencies. allowStopWithPendingStarts takes
   * precedence: with it enabled, starts are not waited for at all.
   * restartAllComponents always disables this, including when configured globally.
   */
  waitForAbandonedStarts?: boolean | null;
  /**
   * Abort the start signal of each start still in flight as the pass begins, before its
   * warning phase, with a `StartupInterruptedByShutdownError` as `signal.reason`
   * (default: false). Only a cue to give up: nothing is marked timed out, and what the
   * pass waits for and keeps up is exactly what it would without the option (with
   * allowStopWithPendingStarts the starts are aborted too). It also reaches every other
   * `start()` call of a component still running - an earlier start a newer attempt
   * replaced, say. Skipped: a start the manager gave up on, whose signal is already
   * aborted, and a start that requested this shutdown itself. A start that then
   * rejects or throws with a failure linked to the abort - `signal.reason`, an
   * `AbortError`, or an error carrying either on its `cause` chain - is answered
   * `shutdown_in_progress`, as one that resolves is; any other failure is answered
   * `error`, exactly as without this option.
   * restartAllComponents always disables this, including when configured globally.
   */
  abortPendingStarts?: boolean | null;
}

/**
 * Result of restarting all components (stop + start)
 */
export interface RestartResult {
  /** Shutdown phase result */
  shutdownResult: ShutdownResult;

  /** Startup phase result */
  startupResult: StartupResult;

  /**
   * Present and `true` when a shutdown request arrived during the shutdown phase and
   * the startup phase was skipped, so nothing is started again. `startupResult` then
   * carries the `shutdown_requested_during_restart` code and `success` is false. Whether
   * every component actually stopped is `shutdownResult`'s to say: a shutdown phase that
   * stalled or timed out can leave some running, as any failed shutdown can.
   */
  startupSkippedByShutdownRequest?: boolean;

  /** True only if both shutdown and startup succeeded */
  success: boolean;
}

/**
 * Result of sending a message to a component
 */
export interface MessageResult {
  /** Was message delivered to handler */
  sent: boolean;

  /**
   * Did the component exist. Like `componentRunning`, as of the last check before the
   * handler was called: what the handler itself does to the component is not reflected.
   */
  componentFound: boolean;

  /** Was the component running, as of the last check before the handler was called */
  componentRunning: boolean;

  /** Does component have onMessage() method */
  handlerImplemented: boolean;

  /** Data returned from onMessage handler (undefined if handler returned nothing) */
  data: unknown;

  /** Error if handler threw */
  error: Error | null;

  /** True if handler timed out before responding */
  timedOut: boolean;

  /** Machine-readable outcome code */
  code:
    | 'sent'
    | 'not_found'
    | 'stopped'
    | 'stalled'
    | 'no_handler'
    | 'timeout'
    | 'invalid_options'
    | 'error'
    | 'operation_crashed';
}

/**
 * Options for sending a message to a component
 */
export interface SendMessageOptions {
  /**
   * Timeout in milliseconds for awaiting a response
   * (default: manager messageTimeoutMS, 0 = disabled)
   */
  timeout?: number | null;

  /**
   * Include stopped (not running, not stalled) components (default: false)
   */
  includeStopped?: boolean | null;

  /**
   * Include stalled components (default: false)
   */
  includeStalled?: boolean | null;
}

/**
 * Options for requesting a value from a component. Neither option permits
 * invoking a component during stopping or force-stopping.
 */
export interface GetValueOptions {
  /**
   * Include stopped (not running, not stalled) components (default: false)
   */
  includeStopped?: boolean | null;

  /**
   * Include stalled components (default: false)
   */
  includeStalled?: boolean | null;
}

/**
 * Options for broadcasting messages to components
 */
export interface BroadcastOptions extends SendMessageOptions {
  /** Filter to specific component names (default: all components) */
  componentNames?: string[] | null;
}

/**
 * Result of broadcasting a message to multiple components
 */
export interface BroadcastResult {
  /** Component name */
  name: string;

  /** Was message delivered */
  sent: boolean;

  /** Was the component running, as of the last check before the handler was called */
  running: boolean;

  /** Data returned from onMessage handler (undefined if not sent or no return) */
  data: unknown;

  /** Error if handler threw */
  error: Error | null;

  /** True if handler timed out before responding */
  timedOut: boolean;

  /** Machine-readable outcome code */
  code:
    | 'sent'
    // Also a target unregistered while the broadcast was running.
    | 'stopped'
    | 'stalled'
    | 'no_handler'
    | 'timeout'
    | 'error'
    | 'operation_crashed';
}

/**
 * Component health check result (simple or rich)
 */
export interface ComponentHealthResult {
  /** Is the component healthy */
  healthy: boolean;

  /** Human-readable status message */
  message?: string;

  /** Arbitrary metrics/metadata */
  details?: Record<string, unknown>;
}

/**
 * Result of checking a single component's health
 */
export interface HealthCheckResult {
  /** Component name */
  name: string;

  /** Is the component healthy */
  healthy: boolean;

  /** Status message from component */
  message?: string;

  /** Details from component */
  details?: Record<string, unknown>;

  /** When the check was performed */
  checkedAt: number;

  /** How long the check took */
  durationMS: number;

  /** Error if the health check threw or returned an invalid result */
  error: Error | null;

  /** True if health check timed out */
  timedOut: boolean;

  /** Machine-readable outcome code */
  code:
    | 'ok'
    | 'not_found'
    | 'stopped'
    | 'stalled'
    | 'no_handler'
    | 'timeout'
    | 'invalid_options'
    | 'error'
    | 'operation_crashed';
}

/**
 * Aggregate health report for all components
 */
export interface HealthReport {
  /** True only if ALL components are healthy */
  healthy: boolean;

  /** Health check results for each component */
  components: HealthCheckResult[];

  /** When the check was performed */
  checkedAt: number;

  /** How long the check took */
  durationMS: number;

  /** True if any component timed out */
  timedOut: boolean;

  /** Machine-readable outcome code */
  code: 'ok' | 'degraded' | 'timeout' | 'error' | 'operation_crashed';

  /** The thrown value, when the check itself failed unexpectedly (`code: 'operation_crashed'`). An invalid component timeout is that component's `invalid_options` entry. */
  error?: Error;
}

/**
 * Result of broadcasting a signal (reload/info/debug)
 */
export interface SignalBroadcastResult {
  /** Which signal was broadcast */
  signal: 'reload' | 'info' | 'debug';

  /** Results for each component */
  results: ComponentSignalResult[];

  /** True if any component timed out */
  timedOut: boolean;

  /** Machine-readable outcome code */
  code:
    | 'ok'
    | 'partial_timeout'
    | 'timeout'
    | 'partial_error'
    | 'error'
    | 'operation_crashed';

  /**
   * The thrown value, when the broadcast itself failed rather than a component's handler:
   * a custom `on*Requested` callback that threw or rejected (`code: 'error'`), or an
   * unexpected failure of the call (`code: 'operation_crashed'`). Per-component failures,
   * including an invalid component timeout (`invalid_options`), are on `results`.
   */
  error?: Error;
}

/**
 * Result of a signal handler on a specific component
 */
export interface ComponentSignalResult {
  /** Component name */
  name: string;

  /** True if handler was called (component implements it) */
  called: boolean;

  /** Handler/configuration failure, or the target became unavailable before dispatch. */
  error: Error | null;

  /** True if handler timed out before completing */
  timedOut: boolean;

  /** Machine-readable outcome code */
  code:
    | 'called'
    | 'no_handler'
    | 'unavailable'
    | 'timeout'
    | 'invalid_options'
    | 'error'
    | 'operation_crashed';
}

/**
 * Simple result type for component getValue() methods
 * Components return this, and LifecycleManager wraps it with additional metadata
 */
export interface ComponentValueResult<T = unknown> {
  /** True if component has a value for the requested key */
  found: boolean;

  /** The value (undefined when not found) */
  value: T | undefined;
}

/**
 * Result of requesting a value from a component
 */
export interface ValueResult<T = unknown> {
  /** The strict boolean `found` returned by the component's getValue() result. */
  found: boolean;

  /** The returned value */
  value: T | undefined;

  /**
   * Component exists in registry. Like `componentRunning`, as of the last check before
   * the handler was called: what the handler itself does to the component is not
   * reflected.
   */
  componentFound: boolean;

  /** Component is in 'running' state, as of the last check before the handler was called */
  componentRunning: boolean;

  /** Component has getValue() method */
  handlerImplemented: boolean;

  /** Who requested (for logging) */
  requestedBy: string | null;

  /** Machine-readable outcome code */
  code:
    | 'found'
    | 'not_found'
    | 'stopped'
    | 'stalled'
    | 'no_handler'
    | 'error'
    | 'invalid_options'
    | 'operation_crashed';

  /**
   * The failure behind `code: 'error'` - what the component's `getValue()` handler threw -
   * or behind `code: 'operation_crashed'`: what its `getValue` getter or the lookup itself
   * threw unexpectedly.
   */
  error?: Error;
}

/**
 * State notifications are FIFO at the end of synchronous transitions, including failed
 * transitions. Listener re-entry queues notifications behind those pending; promises
 * are observed for failure, not awaited. Four control events instead run synchronously,
 * even during another event's delivery: lifecycle-manager:signals-attached,
 * lifecycle-manager:shutdown-initiated, signal:shutdown, and
 * lifecycle-manager:shutdown-escalation-forced. This preserves
 * pre-start intervention and immediate force-exit behavior; there is no global FIFO
 * across control events and notifications. Payloads describe their originating change,
 * while live status may reflect changes made by earlier listeners.
 */
type EventEmitterSurface = Pick<
  EventEmitterProtected,
  'on' | 'once' | 'hasListener' | 'hasListeners' | 'listenerCount'
>;

/**
 * Public value lookup surface shared by LifecycleManager and component-scoped
 * lifecycle references.
 */
export interface LifecycleValueProvider {
  getValue<T = unknown>(
    componentName: string,
    key: string,
    options?: GetValueOptions | null,
  ): ValueResult<T>;
}

/**
 * Common lifecycle interface shared by LifecycleManager and ComponentLifecycle
 *
 * Keep in sync with public LifecycleManager API and ComponentLifecycle proxy.
 * Purpose: define the shared surface both expose to avoid drift across the two.
 */
export interface LifecycleCommon
  extends EventEmitterSurface, LifecycleValueProvider {
  hasComponent(name: string): boolean;
  isComponentRunning(name: string): boolean;
  getComponentNames(): string[];
  getRunningComponentNames(): string[];
  getComponentCount(): number;
  getRunningComponentCount(): number;
  getStalledComponentCount(): number;
  getStoppedComponentCount(): number;
  getComponentStatus(name: string): ComponentStatus | undefined;
  getAllComponentStatuses(): ComponentStatus[];
  getSystemState(): SystemState;
  getStatus(): LifecycleManagerStatus;
  getStalledComponents(): ComponentStallInfo[];
  getStalledComponentNames(): string[];
  getStoppedComponentNames(): string[];
  getStartupOrder(): StartupOrderResult;
  validateDependencies(): DependencyValidationResult;

  startAllComponents(options?: StartupOptions | null): Promise<StartupResult>;
  stopAllComponents(options?: StopAllOptions | null): Promise<ShutdownResult>;
  restartAllComponents(
    options?: RestartAllOptions | null,
  ): Promise<RestartResult>;

  startComponent(
    name: string,
    options?: StartComponentOptions | null,
  ): Promise<ComponentOperationResult>;
  stopComponent(
    name: string,
    options?: StopComponentOptions | null,
  ): Promise<ComponentOperationResult>;
  restartComponent(
    name: string,
    options?: RestartComponentOptions | null,
  ): Promise<ComponentOperationResult>;

  attachSignals(): void;
  detachSignals(): void;
  getSignalStatus(): LifecycleSignalStatus;
  getShutdownEscalationStatus(): ShutdownEscalationStatus;
  triggerReload(): Promise<SignalBroadcastResult>;
  triggerInfo(): Promise<SignalBroadcastResult>;
  triggerDebug(): Promise<SignalBroadcastResult>;

  // Messaging, Health, Values methods
  sendMessageToComponent(
    componentName: string,
    payload: unknown,
    options?: SendMessageOptions | null,
  ): Promise<MessageResult>;
  broadcastMessage(
    payload: unknown,
    options?: BroadcastOptions | null,
  ): Promise<BroadcastResult[]>;
  checkComponentHealth(name: string): Promise<HealthCheckResult>;
  checkAllHealth(): Promise<HealthReport>;
}

/**
 * Internal callback functions passed to ComponentLifecycle
 * These allow ComponentLifecycle to call internal implementations with 'from' tracking
 */
export interface LifecycleInternalCallbacks {
  sendMessageInternal: (
    componentName: string,
    payload: unknown,
    from: string | null,
    options?: SendMessageOptions | null,
  ) => Promise<MessageResult>;
  broadcastMessageInternal: (
    payload: unknown,
    from: string | null,
    options?: BroadcastOptions | null,
  ) => Promise<BroadcastResult[]>;
  getValueInternal: <T = unknown>(
    componentName: string,
    key: string,
    from: string | null,
    options?: GetValueOptions | null,
  ) => ValueResult<T>;
  /** `stopAllComponents()` requested by this component, from its own handle. */
  stopAllComponentsInternal: (
    options?: StopAllOptions | null,
  ) => Promise<ShutdownResult>;
  /** `restartAllComponents()` requested by this component, from its own handle. */
  restartAllComponentsInternal: (
    options?: RestartAllOptions | null,
  ) => Promise<RestartResult>;
}

/**
 * Component-scoped lifecycle interface injected into BaseComponent
 * This is a restricted view of LifecycleManager suitable for components.
 */
export type ComponentLifecycleRef = LifecycleCommon;

/**
 * Overall system state
 */
export type SystemState =
  | 'no-components' // No components registered
  | 'ready' // Components registered, not started
  | 'starting' // startAllComponents() in progress
  | 'running' // Any components running (use getRunningComponentCount() to check if all are running)
  | 'stalled' // Some components failed to stop (stuck running)
  | 'shutting-down'; // stopAllComponents() in progress

/**
 * Aggregated status snapshot for the lifecycle manager.
 */
export interface LifecycleManagerStatus {
  /** Overall system state derived from manager flags and component state */
  systemState: SystemState;

  /** True if any component is running (or stalled) */
  isStarted: boolean;

  /** True while startAllComponents() is running */
  isStarting: boolean;

  /** True while stopAllComponents() is running */
  isShuttingDown: boolean;

  /** Counts of registered, running, stopped, and stalled components */
  counts: {
    total: number;
    running: number;
    stopped: number;
    stalled: number;
    startTimedOut: number;
  };

  /** Component name lists for quick inspection */
  components: {
    registered: string[];
    running: string[];
    stopped: string[];
    stalled: string[];
    startTimedOut: string[];
  };
}

/**
 * Options for registering a component
 */
export interface RegisterOptions {
  /** Request auto-start (default: false); active bulk startup defers it to a batch. */
  autoStart?: boolean | null;
}

/**
 * Options for unregistering a component
 */
export interface UnregisterOptions {
  /**
   * Stop the component first if it's running (default: true)
   * Set to false to require manual stop before unregister
   */
  stopIfRunning?: boolean | null;

  /**
   * If true (along with stopIfRunning), allows stopping a component even if
   * other components depend on it before unregistering
   * (default: false)
   */
  forceStop?: boolean | null;
}

/**
 * Options for starting all components
 */
export interface StartupOptions {
  /** Allow bulk startup to proceed by skipping stalled components (default: false) */
  ignoreStalledComponents?: boolean | null;
  /** Startup time budget in milliseconds, excluding failure rollback (default: constructor's startupTimeoutMS) */
  timeoutMS?: number | null;
  /**
   * Whether, if this startup fails, its rollback keeps up what a stuck component depends
   * on: a start the manager gave up on whose `start()` is still pending, or a component
   * that stalled during this startup. Without it the rollback stops them. It still
   * decides after the rollback for each start and stall that was stuck as it ended, until
   * a shutdown runs or that component is no longer stuck. A stall from before this
   * startup is not covered, though a hung forced start of the same component is.
   * (default: the constructor's `startupOptions.keepStuckDependencies`, then its
   * `keepStuckDependencies`)
   */
  keepStuckDependencies?: boolean | null;
}

/**
 * Options for restarting all components (stop + start)
 */
export interface RestartAllOptions {
  /** Startup options for the start phase */
  startupOptions?: StartupOptions | null;

  /** Timeout for the shutdown phase in milliseconds (default: shutdownOptions.timeoutMS) */
  shutdownTimeoutMS?: number | null;
}

/**
 * Insert position for registering a component relative to the current registry list
 */
export type InsertPosition = 'start' | 'end' | 'before' | 'after';

/**
 * Stable, machine-readable failure codes for registration operations
 */
export type RegistrationFailureCode =
  | 'duplicate_name'
  | 'duplicate_instance'
  // A start() of this instance from an earlier registration, with this manager or
  // another, is still running.
  | 'component_already_starting'
  | 'shutdown_in_progress'
  | 'startup_in_progress'
  | 'target_not_found'
  | 'invalid_position'
  | 'dependency_cycle'
  // An option was invalid - an `autoStart` that is not a boolean, say - or the component
  // defines onStartupAborted(), onGracefulStopTimeout() or onShutdownForceAborted(), which
  // are not supported. The reason names the option, or each hook and the abort signal to
  // use instead.
  | 'invalid_options'
  | 'operation_crashed';

/**
 * Common result shape for component registration operations
 */
export interface RegistrationResultBase extends BaseOperationResult {
  /**
   * Whether this call added the component to the registry. It stays `true` for one that
   * failed after it was added - an auto-start that crashed, say - and for one a listener
   * has removed again since, whose `registrationIndexAfter` is then `null` and which has
   * no `actualPosition`.
   */
  registered: boolean;

  /** Component name */
  componentName: string;

  /** Machine-readable failure code if !success */
  code?: RegistrationFailureCode;

  /**
   * Index in the committed registry before the operation. Null for an unpublished
   * reservation too, even when its reserved name causes a duplicate_name refusal.
   */
  registrationIndexBefore: number | null;

  /** Registration index after the operation (null if not registered) */
  registrationIndexAfter: number | null;

  /**
   * Resolved startup order after applying dependency constraints. On a refusal it is the
   * order of the registry as it stands, or empty when the registration was refused before
   * it had read every registered component's dependencies - an invalid position, or a
   * shutdown in progress. Also empty for an `operation_crashed` failure before the commit.
   */
  startupOrder: string[];

  /** Whether registration occurred during startup */
  duringStartup?: boolean;

  /**
   * Whether auto-start was attempted after registration. Also `true` for one refused
   * before `start()` ran - the bulk startup it would have joined was already rolling
   * back - with `startResult` saying why.
   */
  autoStartAttempted?: boolean;

  /**
   * `true` when `autoStart` was left to an upcoming restart startup or an active bulk
   * startup batch. Registration returns immediately with `autoStartAttempted: false`
   * and no `startResult`, so a component's `start()` can await registration without
   * waiting on its own batch. Registrations after the initial order is fixed join a
   * dependency-ordered follow-up batch under the same overall deadline and rollback
   * rules. The bulk startup result reports their outcome. A canceled or failed pass
   * can leave deferred registrations unstarted and warns about abandoned auto-starts.
   * Final completion notifications do not extend the completed pass.
   */
  autoStartDeferred?: boolean;

  /** Whether auto-start succeeded (only present when autoStartAttempted is true) */
  autoStartSucceeded?: boolean;

  /** Result of auto-start operation (only present when autoStartAttempted is true) */
  startResult?: ComponentOperationResult;
}

/**
 * Stable, machine-readable failure codes for getStartupOrder()
 */
export type StartupOrderFailureCode = 'dependency_cycle' | 'operation_crashed';

/**
 * Result of getStartupOrder()
 */
export interface StartupOrderResult extends BaseOperationResult {
  /** Resolved startup order after applying dependency constraints */
  startupOrder: string[];

  /** Machine-readable failure code if !success */
  code?: StartupOrderFailureCode;
}

/**
 * Result of registerComponent()
 */
export interface RegisterComponentResult extends RegistrationResultBase {
  action: 'register';
}

/**
 * Result of insertComponentAt()
 */
export interface InsertComponentAtResult extends RegistrationResultBase {
  action: 'insert';

  /** Requested insertion position */
  requestedPosition: {
    /**
     * The requested position.
     *
     * Note: This is `string` (not just `InsertPosition`) so untyped/JS callers can
     * still get back the original invalid value when the operation fails with
     * `code: 'invalid_position'`.
     */
    position: InsertPosition | (string & {});
    targetComponentName?: string;
  };

  /** Actual position where component was inserted (after dependency resolution) */
  actualPosition?: {
    /** The actual registry index where the component was inserted */
    index: number;
    /** Human-readable description of position (e.g., "at start", "after database, before api") */
    description?: string;
  };

  /** True if positioning was respected, false if reordered, undefined if order is unavailable. */
  manualPositionRespected?: boolean;

  /** Present when inserting before/after a target */
  targetFound?: boolean;
}

/**
 * Result of validateDependencies()
 *
 * Provides a report of dependency issues without throwing.
 * Reports all issues regardless of whether components are optional - the optional
 * flag affects startup behavior, not whether dependencies must exist.
 */
export interface DependencyValidationResult {
  /** True if all dependencies are valid (no circular cycles, no missing dependencies or invalid dependency lists) */
  valid: boolean;

  /** Missing dependencies: components that depend on non-registered components */
  missingDependencies: Array<{
    componentName: string;
    /** Whether the component with the missing dependency is optional */
    componentIsOptional: boolean;
    missingDependency: string;
  }>;

  /**
   * Detected circular dependency cycles.
   * Each cycle is an array of component names forming a circle (e.g., ['A', 'B', 'C'] means A→B→C→A).
   */
  circularCycles: string[][];

  /**
   * Components whose `getDependencies()` threw, did not return an array, or returned a
   * non-string entry. The component's own start fails on the same list, so any entry
   * here makes `valid` false. An `isOptional()` that throws is not listed: it is reported
   * and read as required, as startup reads it.
   */
  invalidDependencyLists: Array<{
    componentName: string;
    error: Error;
  }>;

  /**
   * Set only when cycle detection itself failed unexpectedly (the walk is iterative,
   * so chain depth alone cannot cause this). The graph could not be confirmed acyclic, so `valid`
   * is false, and `circularCycles` is empty because nothing was found, not because
   * nothing is there. Reported on the global error channel as well.
   */
  cycleCheckError?: Error;

  /** Summary counts for quick overview */
  summary: {
    /** Total number of missing dependencies */
    totalMissingDependencies: number;
    /** Missing dependencies from required components */
    requiredMissingDependencies: number;
    /** Missing dependencies from optional components */
    optionalMissingDependencies: number;
    /** Total number of circular dependency cycles detected */
    totalCircularCycles: number;
    /** Number of `invalidDependencyLists` entries */
    totalInvalidDependencyLists: number;
  };
}

/**
 * Extended signal status with lifecycle-specific information
 */
export interface LifecycleSignalStatus extends ProcessSignalManagerStatus {
  /** How shutdown was triggered (null if not shut down) */
  shutdownMethod: ShutdownMethod | null;
}

export interface ShutdownEscalationStatusDisabled {
  /** Whether repeated shutdown escalation is configured */
  configured: false;

  /** Whether a shutdown is currently in progress */
  isShuttingDown: boolean;

  /** Escalation cannot be armed when the policy is disabled */
  isArmed: false;

  /** Config fields are unavailable while the policy is disabled */
  forceAfterCount: null;
  withinMS: null;
  armedAfterFailureMS: null;
  armedAfterFailureMSSource: null;

  /** Runtime counters remain empty while the policy is disabled */
  requestCount: 0;
  firstMethod: null;
  latestMethod: null;
  firstRequestAt: null;
  latestRequestAt: null;
  repeatedWindowStartedAt: null;
  armedUntil: null;
  hasTriggeredForceShutdown: false;
}

export interface ShutdownEscalationStatusEnabled {
  /** Whether repeated shutdown escalation is configured */
  configured: true;

  /** Whether a shutdown is currently in progress */
  isShuttingDown: boolean;

  /** Whether escalation remains armed after an unsuccessful shutdown */
  isArmed: boolean;

  /** Configured force threshold when policy is enabled */
  forceAfterCount: number;

  /** Configured escalation window when policy is enabled */
  withinMS: number;

  /** Effective post-failure armed duration in ms when policy is enabled */
  armedAfterFailureMS: number;

  /** Whether the effective armed duration was explicitly configured or derived from defaults */
  armedAfterFailureMSSource: 'explicit' | 'derived';

  /** Whether manual stopAllComponents() retries continue the armed escalation state */
  countManualRetriesTowardEscalation: boolean;

  /**
   * Number of follow-up shutdown requests counted in the current escalation
   * window (resets when a new window starts). This is a window-local count,
   * not a cumulative total of all requests since shutdown began.
   */
  requestCount: number;

  /** Method that started the current/most recent shutdown escalation cycle */
  firstMethod: ShutdownMethod | null;

  /** Most recent shutdown request method seen by escalation tracking */
  latestMethod: ShutdownMethod | null;

  /** Timestamp of the first shutdown request that seeded this escalation state */
  firstRequestAt: number | null;

  /** Timestamp of the most recent shutdown request counted by escalation tracking */
  latestRequestAt: number | null;

  /** Timestamp when the current post-start escalation window began */
  repeatedWindowStartedAt: number | null;

  /** Timestamp when armed-after-failure escalation will expire */
  armedUntil: number | null;

  /** Whether onForceShutdown() has already been dispatched for this shutdown cycle */
  hasTriggeredForceShutdown: boolean;
}

/**
 * Read-only snapshot of repeated shutdown escalation configuration and runtime state.
 */
export type ShutdownEscalationStatus =
  ShutdownEscalationStatusDisabled | ShutdownEscalationStatusEnabled;

/**
 * Context passed to repeated shutdown force handlers.
 *
 * The first request starts graceful shutdown. If additional shutdown requests
 * arrive within the configured time window and the threshold is reached, the
 * LifecycleManager invokes `onForceShutdown()` with this snapshot.
 */
export interface ForceShutdownContext {
  /** Number of escalation requests counted after shutdown had already started */
  requestCount: number;

  /** Method that started the current shutdown cycle */
  firstMethod: ShutdownMethod;

  /** Most recent shutdown request method */
  latestMethod: ShutdownMethod;

  /** Unix timestamp in ms for the request that started the current shutdown cycle */
  firstRequestAt: number;

  /** Unix timestamp in ms for the most recent request in the current window */
  latestRequestAt: number;

  /**
   * Whether shutdown is still actively running when the force callback fires.
   *
   * This is `true` when escalation fires during an active shutdown (the normal
   * path: operator pressed the shutdown signal multiple times while
   * `stopAllComponents()` was still running).
   *
   * This is `false` when escalation fires from the post-failure armed window
   * (i.e. a previous shutdown attempt already returned unsuccessfully and the
   * manager kept escalation armed briefly). In that path the force callback
   * fires before the follow-up `stopAllComponents()` call is issued, so no
   * shutdown is actively in progress at the moment the callback runs.
   *
   * Check `wasArmedAfterFailure` to distinguish the two cases.
   */
  isShuttingDown: boolean;

  /**
   * Whether this force-shutdown was triggered from the post-failure armed
   * state rather than during an active shutdown.
   *
   * `true`  — a previous shutdown attempt returned unsuccessfully, the manager
   *           kept escalation armed, and the force threshold was crossed while
   *           that armed window was still open (no shutdown running yet).
   *
   * `false` — the force threshold was crossed while `stopAllComponents()` was
   *           actively in progress (the common path).
   *
   * Use this to decide whether your force handler needs to start or re-trigger
   * shutdown, or whether it can assume a shutdown run is already underway.
   */
  wasArmedAfterFailure: boolean;
}

/**
 * Optional policy for escalating repeated shutdown requests during an already
 * running shutdown.
 */
export interface RepeatedShutdownRequestPolicy {
  /**
   * Number of shutdown requests required before force escalation runs.
   * Only escalation requests received after shutdown has already started count
   * toward this threshold. The initial request that starts graceful shutdown
   * does not count.
   * Finite values are clamped to at least 1; a non-finite number, or a value left out or
   * `null`, uses 3. A value that is not a number makes the constructor throw a `TypeError`.
   * Fractions are accepted: force runs once the integer count reaches the threshold.
   * @default 3
   */
  forceAfterCount?: number | null;

  /**
   * Time window in ms for counting follow-up escalation requests received
   * after shutdown has already started.
   * Requests outside the window start a new escalation window.
   * @default 2000
   */
  withinMS?: number | null;

  /**
   * How long escalation should remain armed after an unsuccessful shutdown
   * returns. When omitted, the manager derives it as `withinMS * forceAfterCount`,
   * using the default 2000 ms window when `withinMS` is `0`. The effective
   * duration is capped at 2,147,483,647 ms (the timer limit).
   * Set to `0` to disable post-failure arming entirely — the escalation window
   * will not persist once a shutdown attempt returns, and each new request will
   * start a fresh escalation cycle. (Note: `withinMS = 0` is a separate option
   * that controls the width of the active-shutdown escalation window, not this.)
   */
  armedAfterFailureMS?: number | null;

  /**
   * If true, manual `stopAllComponents()` retries that happen while the
   * post-failure armed window is still open continue the same escalation state.
   * When false, manual retries always start a fresh escalation cycle.
   * @default false
   */
  countManualRetriesTowardEscalation?: boolean | null;

  /**
   * Invoked once per shutdown cycle when repeated requests reach the threshold.
   * Typical uses: final logging, telemetry flush, `logger.exit()`, or
   * `process.exit()` by the application.
   */
  onForceShutdown: (context: ForceShutdownContext) => void | Promise<void>;
}

/**
 * Configuration options for LifecycleManager.
 * Null or omitted timeout values use defaults. Invalid numeric durations throw at
 * construction; negative warning timeouts retain their documented skip meaning.
 * Per-call invalid durations instead use the public operation's failure result.
 */
export interface LifecycleManagerOptions {
  /** Name for logger scope (`null` or omitted: 'lifecycle-manager') */
  name?: string | null;

  /** Root logger instance (required) */
  logger: Logger;

  /** Global timeout for startup in ms (default: 60000, 0 = disabled) */
  startupTimeoutMS?: number | null;

  /**
   * Whether a stuck component keeps what it depends on up (default: true): one whose stop
   * failed, or whose `start()` is still pending after the manager gave up on it.
   * Everything else is stopped either way. The default for
   * `shutdownOptions.keepStuckDependencies` and `startupOptions.keepStuckDependencies`,
   * which override it for shutdowns and individual stops, and for a failed startup's
   * rollback and what the manager stops by itself after it.
   * A caller's stop, restart or unregister beside a stalled dependent is refused with
   * either value.
   */
  keepStuckDependencies?: boolean | null;

  /**
   * Defaults for every startAllComponents() call, which a call's own options override.
   * The startup's time budget is `startupTimeoutMS`.
   */
  startupOptions?: Pick<StartupOptions, 'keepStuckDependencies'> | null;

  /**
   * Defaults for every stopAllComponents() pass - manual calls as well as signal and
   * logger hooks. A call's own options override them field by field.
   */
  shutdownOptions?: StopAllOptions | null;

  /** Global warning phase timeout in ms (default: 500, 0 = fire-and-forget, <0 = skip) */
  shutdownWarningTimeoutMS?: number | null;

  /** Default message timeout in ms (default: 5000, 0 = disabled) */
  messageTimeoutMS?: number | null;

  /** Auto-attach signals before startAllComponents()/startComponent() begins work, even if startup later fails (default: false) */
  attachSignalsBeforeStartup?: boolean | null;

  /** Auto-attach signals when the first component successfully starts (default: false) */
  attachSignalsOnStart?: boolean | null;

  /** Auto-detach signals when last component stops (default: false) */
  detachSignalsOnStop?: boolean | null;

  /** Enable Logger exit hook integration (default: false). When enabled, logger.exit() triggers graceful component shutdown before process exit. */
  enableLoggerExitHook?: boolean | null;

  /** Custom reload signal handler (called instead of default broadcast, receives broadcast function you can optionally call) */
  onReloadRequested?:
    | ((
        broadcastReload: () => Promise<SignalBroadcastResult>,
      ) => void | Promise<void>)
    | null;

  /** Custom info signal handler (called instead of default broadcast, receives broadcast function you can optionally call) */
  onInfoRequested?:
    | ((
        broadcastInfo: () => Promise<SignalBroadcastResult>,
      ) => void | Promise<void>)
    | null;

  /** Custom debug signal handler (called instead of default broadcast, receives broadcast function you can optionally call) */
  onDebugRequested?:
    | ((
        broadcastDebug: () => Promise<SignalBroadcastResult>,
      ) => void | Promise<void>)
    | null;

  /**
   * Optional policy for escalating repeated shutdown requests received while a
   * graceful shutdown is already in progress. `null` or omitted means no policy.
   */
  repeatedShutdownRequestPolicy?: RepeatedShutdownRequestPolicy | null;
}
