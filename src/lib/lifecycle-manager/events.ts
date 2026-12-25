import type {
  BroadcastResult,
  ComponentHealthResult,
  ComponentStallInfo,
  ComponentStatus,
  ComponentState,
  InsertComponentAtResult,
  MessageResult,
  RegistrationFailureCode,
  RegisterComponentResult,
  ShutdownMethod,
  ShutdownResult,
  StartupResult,
  ValueResult,
} from './types';
import type { ShutdownSignal } from '../process-signal-manager';

/**
 * State notifications are FIFO: synchronous transitions queue them until their
 * outermost boundary. Listener re-entry appends notifications behind those pending,
 * after all listeners of the current notification. Failed transitions still flush,
 * delivery failures are contained, and listener promises are never awaited.
 *
 * Four control checkpoints are synchronous even during a transition or notification
 * drain: lifecycle-manager:signals-attached, lifecycle-manager:shutdown-initiated,
 * signal:shutdown, and
 * lifecycle-manager:shutdown-escalation-forced. They may interleave with notifications:
 * startup must allow intervention after attachment, shutdown initiation must precede
 * dependency reads and hook abort listeners, signals must precede a force exit,
 * and forced listeners must retain the active force/escalation guards. Call sites
 * commit the state needed by these listeners before dispatch and recheck afterwards.
 * Payloads describe the originating change; earlier listeners can change live state.
 */
export interface LifecycleManagerEventMap {
  'component:unregistered': { name: string; duringShutdown?: boolean };
  'component:start-skipped': { name: string; reason: string };
  'component:start-failed-optional': { name: string; error: Error };
  'lifecycle-manager:started': {
    startedComponents: string[];
    failedOptionalComponents: StartupResult['failedOptionalComponents'];
    skippedComponents: string[];
  };
  /** Synchronous control checkpoint; automatic pre-start attachment precedes startup work. */
  'lifecycle-manager:signals-attached': undefined;
  'lifecycle-manager:signals-detached': undefined;
  'component:health-check-started': { name: string };
  'component:health-check-completed': {
    name: string;
    healthy: boolean;
    message?: string;
    details?: ComponentHealthResult['details'];
    durationMS: number;
    timedOut: boolean;
  };
  'component:health-check-failed': { name: string; error: Error };
  'component:message-sent': {
    componentName: string;
    from: string | null;
    payload: unknown;
  };
  /**
   * Follows `component:message-sent` for a handler that threw, rejected, or timed out.
   * For a timeout, `error` is one describing it - the event always carries an `Error` -
   * while the `MessageResult` answers `error: null` with `timedOut: true`.
   * It also follows `component:message-sent` when the target became unavailable before
   * dispatch - a sent listener or getter unregistered it, or it is no longer running or
   * stalled: the handler never ran, `code` is `not_found`, `stopped` or `stalled`, and
   * the `MessageResult` answers `sent: false` with `error: null`.
   * The one exception to that pairing: an `onMessage` getter that throws fails the call
   * before anything is sent, so this arrives alone, with `handlerImplemented: false`.
   */
  'component:message-failed': {
    componentName: string;
    from: string | null;
    error: Error;
    timedOut: boolean;
    code: MessageResult['code'];
    componentFound?: boolean;
    componentRunning?: boolean;
    handlerImplemented?: boolean;
    data?: unknown;
  };
  'component:broadcast-started': { from: string | null; payload: unknown };
  'component:broadcast-completed': {
    from: string | null;
    resultsCount: number;
    results: BroadcastResult[];
  };
  'component:value-requested': {
    componentName: string;
    key: string;
    from: string | null;
  };
  'component:value-returned': {
    componentName: string;
    key: string;
    from: string | null;
    found: boolean;
    value: unknown;
    componentFound: boolean;
    componentRunning: boolean;
    handlerImplemented: boolean;
    requestedBy: string | null;
    code: ValueResult['code'];
  };
  'component:registration-rejected': {
    name: string;
    reason: RegistrationFailureCode;
    message?: string;
    target?: string | null;
    cycle?: string[];
    registrationIndexBefore?: number | null;
    registrationIndexAfter?: number | null;
    startupOrder?: string[];
    requestedPosition?: InsertComponentAtResult['requestedPosition'];
    manualPositionRespected?: boolean;
    targetFound?: boolean;
  };
  'component:registered': {
    name: string;
    index: number | null;
    action:
      RegisterComponentResult['action'] | InsertComponentAtResult['action'];
    registrationIndexBefore: number | null;
    registrationIndexAfter: number | null;
    startupOrder: string[];
    requestedPosition?: InsertComponentAtResult['requestedPosition'];
    actualPosition?: InsertComponentAtResult['actualPosition'];
    manualPositionRespected?: boolean;
    targetFound?: boolean;
    duringStartup?: boolean;
    autoStartAttempted?: boolean;
    /** Left to an upcoming restart/startup batch; see `RegistrationResultBase`. */
    autoStartDeferred?: boolean;
    autoStartSucceeded?: boolean;
  };
  /** Synchronous control checkpoint after the shutdown latch is acquired, before hooks. */
  'lifecycle-manager:shutdown-initiated': {
    method: ShutdownMethod;
    duringStartup: boolean;
    /**
     * A follow-up shutdown the manager ran on its own, under the method of the
     * shutdown it follows, for what that one kept up for work still running.
     */
    isFollowUp: boolean;
  };
  'lifecycle-manager:shutdown-completed': ShutdownResult & {
    method: ShutdownMethod;
    duringStartup: boolean;
    /** See `lifecycle-manager:shutdown-initiated`. */
    isFollowUp: boolean;
  };
  /** Failed/timed-out shutdown left escalation armed briefly for follow-up force presses. */
  'lifecycle-manager:shutdown-escalation-armed': {
    firstMethod: ShutdownMethod;
    requestCount: number;
    armedUntil: number;
  };
  /** Armed escalation window expired and the manager cleared that old escalation state. */
  'lifecycle-manager:shutdown-escalation-expired': {
    firstMethod: ShutdownMethod;
    latestMethod: ShutdownMethod | null;
    requestCount: number;
    armedUntil: number;
  };
  /**
   * Synchronous control checkpoint after onForceShutdown() returns, with force and
   * escalation guards still active. Not emitted if that callback exits the process.
   */
  'lifecycle-manager:shutdown-escalation-forced': {
    firstMethod: ShutdownMethod;
    latestMethod: ShutdownMethod;
    requestCount: number;
    firstRequestAt: number;
    latestRequestAt: number;
    wasArmedAfterFailure: boolean;
  };
  'component:starting': { name: string };
  'component:started': { name: string; status?: ComponentStatus };
  'component:start-timeout': {
    name: string;
    error: Error;
    timeoutMS?: number;
    reason?: string;
  };
  'component:start-failed': {
    name: string;
    error: Error;
    reason?: string;
  };
  'lifecycle-manager:shutdown-warning': { timeoutMS: number };
  'component:shutdown-warning': { name: string };
  'component:shutdown-warning-completed': { name: string };
  /**
   * The invoked warning hook threw or rejected. Not emitted for a component already
   * reported by `component:shutdown-warning-timeout`: a late failure is only logged.
   */
  'component:shutdown-warning-failed': { name: string; error: Error };
  'component:shutdown-warning-skipped': {
    name: string;
    // `component_not_found`: unregistered. `component_changed`: another instance now
    // holds the name. `component_not_available`: same instance, no longer in the
    // state it was selected in, or hook entry is blocked by startup cleanup.
    reason:
      'component_not_found' | 'component_changed' | 'component_not_available';
    // The name's current state; absent when nothing is registered under it.
    state?: ComponentState;
  };
  'lifecycle-manager:shutdown-warning-completed': { timeoutMS: number };
  'component:shutdown-warning-timeout': { name: string; timeoutMS: number };
  'lifecycle-manager:shutdown-warning-timeout': {
    timeoutMS: number;
    pending: string[];
  };
  'component:stopping': { name: string };
  'component:stopped': { name: string; status?: ComponentStatus };
  'component:stop-timeout': {
    name: string;
    error: Error;
    timeoutMS?: number;
    reason?: string;
  };
  'component:shutdown-force': {
    name: string;
    /**
     * Describes this attempt: whether it ran `stop()`, and whether that timed out. A
     * stalled retry runs no graceful phase, so it reports `false` for both.
     */
    context: { gracefulPhaseRan: boolean; gracefulTimedOut: boolean };
  };
  'component:stalled': {
    name: string;
    stallInfo: ComponentStallInfo;
    reason?: string;
    code?: string;
  };
  'component:stalled-resolved': {
    name: string;
    stallInfo: ComponentStallInfo;
    stalledDurationMS: number;
    /**
     * Set when a forced start supersedes the old stop rather than that stop finishing:
     * `'forced-start'` when the forced start itself marks the component running (it
     * succeeded, or it is being stopped at once because shutdown began meanwhile), and
     * `'late-start-cleanup'` when a timed-out forced start succeeds late and its cleanup
     * retires the stall.
     */
    reason?: 'late-start-cleanup' | 'forced-start';
  };
  'component:unexpected-stop': { name: string; error?: Error };
  'component:shutdown-force-completed': { name: string };
  'component:shutdown-force-timeout': { name: string; timeoutMS: number };
  'component:startup-rollback': { name: string };
  /** Synchronous control checkpoint before this request can invoke onForceShutdown(). */
  'signal:shutdown': {
    method: ShutdownSignal;
    isAlreadyShuttingDown: boolean;
  };
  'signal:reload': undefined;
  'signal:info': undefined;
  'signal:debug': undefined;
  'component:reload-started': { name: string };
  'component:reload-completed': { name: string };
  'component:reload-failed': { name: string; error: Error };
  'component:info-started': { name: string };
  'component:info-completed': { name: string };
  'component:info-failed': { name: string; error: Error };
  'component:debug-started': { name: string };
  'component:debug-completed': { name: string };
  'component:debug-failed': { name: string; error: Error };
}

export type LifecycleManagerEventName = keyof LifecycleManagerEventMap;

export type LifecycleManagerEmit = <K extends LifecycleManagerEventName>(
  event: K,
  data: LifecycleManagerEventMap[K],
) => void;

export class LifecycleManagerEvents {
  constructor(private readonly emit: LifecycleManagerEmit) {}

  public componentUnregistered(
    name: string,
    wasDuringShutdown?: boolean,
  ): void {
    this.emit('component:unregistered', {
      name,
      duringShutdown: wasDuringShutdown,
    });
  }

  public componentStartSkipped(name: string, reason: string): void {
    this.emit('component:start-skipped', { name, reason });
  }

  public componentStartFailedOptional(name: string, error: Error): void {
    this.emit('component:start-failed-optional', { name, error });
  }

  public lifecycleManagerStarted(
    startedComponents: string[],
    failedOptionalComponents: StartupResult['failedOptionalComponents'],
    skippedComponents: string[],
  ): void {
    this.emit('lifecycle-manager:started', {
      startedComponents,
      failedOptionalComponents,
      skippedComponents,
    });
  }

  public lifecycleManagerSignalsAttached(): void {
    this.emit('lifecycle-manager:signals-attached', undefined);
  }

  public lifecycleManagerSignalsDetached(): void {
    this.emit('lifecycle-manager:signals-detached', undefined);
  }

  public componentHealthCheckStarted(name: string): void {
    this.emit('component:health-check-started', { name });
  }

  public componentHealthCheckCompleted(input: {
    name: string;
    healthy: boolean;
    message?: string;
    details?: ComponentHealthResult['details'];
    durationMS: number;
    timedOut: boolean;
  }): void {
    this.emit('component:health-check-completed', input);
  }

  public componentHealthCheckFailed(name: string, error: Error): void {
    this.emit('component:health-check-failed', { name, error });
  }

  public componentMessageSent(input: {
    componentName: string;
    from: string | null;
    payload: unknown;
  }): void {
    this.emit('component:message-sent', input);
  }

  public componentMessageFailed(
    componentName: string,
    from: string | null,
    error: Error,
    info?: {
      timedOut?: boolean;
      code?: MessageResult['code'];
      componentFound?: boolean;
      componentRunning?: boolean;
      handlerImplemented?: boolean;
      data?: unknown;
    },
  ): void {
    this.emit('component:message-failed', {
      componentName,
      from,
      error,
      timedOut: info?.timedOut ?? false,
      code: info?.code ?? 'error',
      componentFound: info?.componentFound,
      componentRunning: info?.componentRunning,
      handlerImplemented: info?.handlerImplemented,
      data: info?.data,
    });
  }

  public componentBroadcastStarted(
    from: string | null,
    payload: unknown,
  ): void {
    this.emit('component:broadcast-started', { from, payload });
  }

  public componentBroadcastCompleted(
    from: string | null,
    resultsCount: number,
    results: BroadcastResult[],
  ): void {
    this.emit('component:broadcast-completed', { from, resultsCount, results });
  }

  public componentValueRequested(
    componentName: string,
    key: string,
    from: string | null,
  ): void {
    this.emit('component:value-requested', { componentName, key, from });
  }

  public componentValueReturned(
    componentName: string,
    key: string,
    from: string | null,
    input: {
      found: boolean;
      value: unknown;
      componentFound: boolean;
      componentRunning: boolean;
      handlerImplemented: boolean;
      requestedBy: string | null;
      code: ValueResult['code'];
    },
  ): void {
    this.emit('component:value-returned', {
      componentName,
      key,
      from,
      ...input,
    });
  }

  public componentRegistrationRejected(input: {
    name: string;
    reason: RegistrationFailureCode;
    message?: string;
    target?: string | null;
    cycle?: string[];
    registrationIndexBefore?: number | null;
    registrationIndexAfter?: number | null;
    startupOrder?: string[];
    requestedPosition?: InsertComponentAtResult['requestedPosition'];
    manualPositionRespected?: boolean;
    targetFound?: boolean;
  }): void {
    this.emit('component:registration-rejected', input);
  }

  public componentRegistered(input: {
    name: string;
    index: number | null;
    action:
      RegisterComponentResult['action'] | InsertComponentAtResult['action'];
    registrationIndexBefore: number | null;
    registrationIndexAfter: number | null;
    startupOrder: string[];
    requestedPosition?: InsertComponentAtResult['requestedPosition'];
    actualPosition?: InsertComponentAtResult['actualPosition'];
    manualPositionRespected?: boolean;
    targetFound?: boolean;
    duringStartup?: boolean;
    autoStartAttempted?: boolean;
    /** Left to an upcoming restart/startup batch; see `RegistrationResultBase`. */
    autoStartDeferred?: boolean;
    autoStartSucceeded?: boolean;
  }): void {
    this.emit('component:registered', input);
  }

  public lifecycleManagerShutdownInitiated(
    method: ShutdownMethod,
    isDuringStartup: boolean,
    isFollowUp = false,
  ): void {
    this.emit('lifecycle-manager:shutdown-initiated', {
      method,
      duringStartup: isDuringStartup,
      isFollowUp,
    });
  }

  public lifecycleManagerShutdownCompleted(
    input: ShutdownResult & {
      method: ShutdownMethod;
      duringStartup: boolean;
      isFollowUp?: boolean;
    },
  ): void {
    this.emit('lifecycle-manager:shutdown-completed', {
      ...input,
      isFollowUp: input.isFollowUp ?? false,
    });
  }

  public lifecycleManagerShutdownEscalationArmed(input: {
    firstMethod: ShutdownMethod;
    requestCount: number;
    armedUntil: number;
  }): void {
    this.emit('lifecycle-manager:shutdown-escalation-armed', input);
  }

  public lifecycleManagerShutdownEscalationExpired(input: {
    firstMethod: ShutdownMethod;
    latestMethod: ShutdownMethod | null;
    requestCount: number;
    armedUntil: number;
  }): void {
    this.emit('lifecycle-manager:shutdown-escalation-expired', input);
  }

  public lifecycleManagerShutdownEscalationForced(input: {
    firstMethod: ShutdownMethod;
    latestMethod: ShutdownMethod;
    requestCount: number;
    firstRequestAt: number;
    latestRequestAt: number;
    wasArmedAfterFailure: boolean;
  }): void {
    this.emit('lifecycle-manager:shutdown-escalation-forced', input);
  }

  public componentStarting(name: string): void {
    this.emit('component:starting', { name });
  }

  public componentStarted(name: string, status?: ComponentStatus): void {
    this.emit('component:started', { name, status });
  }

  public componentStartTimeout(
    name: string,
    error: Error,
    info?: { timeoutMS?: number; reason?: string },
  ): void {
    this.emit('component:start-timeout', {
      name,
      error,
      timeoutMS: info?.timeoutMS,
      reason: info?.reason,
    });
  }

  public componentStartFailed(
    name: string,
    error: Error,
    info?: { reason?: string },
  ): void {
    this.emit('component:start-failed', {
      name,
      error,
      reason: info?.reason,
    });
  }

  public lifecycleManagerShutdownWarning(timeoutMS: number): void {
    this.emit('lifecycle-manager:shutdown-warning', { timeoutMS });
  }

  public componentShutdownWarning(name: string): void {
    this.emit('component:shutdown-warning', { name });
  }

  public componentShutdownWarningSkipped(
    name: string,
    reason: LifecycleManagerEventMap['component:shutdown-warning-skipped']['reason'],
    state?: ComponentState,
  ): void {
    // Omitted, not present as `undefined`, when there is no state: the docs promise the
    // key only when there is one, and `'state' in payload` should agree with them.
    this.emit(
      'component:shutdown-warning-skipped',
      state === undefined ? { name, reason } : { name, reason, state },
    );
  }

  public componentShutdownWarningCompleted(name: string): void {
    this.emit('component:shutdown-warning-completed', { name });
  }

  public componentShutdownWarningFailed(name: string, error: Error): void {
    this.emit('component:shutdown-warning-failed', { name, error });
  }

  public lifecycleManagerShutdownWarningCompleted(timeoutMS: number): void {
    this.emit('lifecycle-manager:shutdown-warning-completed', { timeoutMS });
  }

  public componentShutdownWarningTimeout(
    name: string,
    timeoutMS: number,
  ): void {
    this.emit('component:shutdown-warning-timeout', { name, timeoutMS });
  }

  public lifecycleManagerShutdownWarningTimeout(
    timeoutMS: number,
    pending: string[],
  ): void {
    this.emit('lifecycle-manager:shutdown-warning-timeout', {
      timeoutMS,
      pending,
    });
  }

  public componentStopping(name: string): void {
    this.emit('component:stopping', { name });
  }

  public componentStopped(name: string, status?: ComponentStatus): void {
    this.emit('component:stopped', { name, status });
  }

  public componentStopTimeout(
    name: string,
    error: Error,
    info?: { timeoutMS?: number; reason?: string },
  ): void {
    this.emit('component:stop-timeout', {
      name,
      error,
      timeoutMS: info?.timeoutMS,
      reason: info?.reason,
    });
  }

  public componentShutdownForce(input: {
    name: string;
    context: { gracefulPhaseRan: boolean; gracefulTimedOut: boolean };
  }): void {
    this.emit('component:shutdown-force', input);
  }

  public componentStalled(
    name: string,
    stallInfo: ComponentStallInfo,
    info?: { reason?: string; code?: string },
  ): void {
    // A copy: the manager's own record stays out of listeners' reach.
    this.emit('component:stalled', {
      name,
      stallInfo: { ...stallInfo },
      reason: info?.reason,
      code: info?.code,
    });
  }

  public componentStalledResolved(
    name: string,
    stallInfo: ComponentStallInfo,
    stalledDurationMS: number,
    reason?: LifecycleManagerEventMap['component:stalled-resolved']['reason'],
  ): void {
    this.emit('component:stalled-resolved', {
      name,
      stallInfo: { ...stallInfo },
      stalledDurationMS,
      ...(reason === undefined ? {} : { reason }),
    });
  }

  public componentUnexpectedStop(name: string, error?: Error): void {
    this.emit('component:unexpected-stop', { name, error });
  }

  public componentShutdownForceCompleted(name: string): void {
    this.emit('component:shutdown-force-completed', { name });
  }

  public componentShutdownForceTimeout(name: string, timeoutMS: number): void {
    this.emit('component:shutdown-force-timeout', { name, timeoutMS });
  }

  public componentStartupRollback(name: string): void {
    this.emit('component:startup-rollback', { name });
  }

  public signalShutdown(
    method: ShutdownSignal,
    isAlreadyShuttingDown = false,
  ): void {
    this.emit('signal:shutdown', { method, isAlreadyShuttingDown });
  }

  public signalReload(): void {
    this.emit('signal:reload', undefined);
  }

  public signalInfo(): void {
    this.emit('signal:info', undefined);
  }

  public signalDebug(): void {
    this.emit('signal:debug', undefined);
  }

  public componentReloadStarted(name: string): void {
    this.emit('component:reload-started', { name });
  }

  public componentReloadCompleted(name: string): void {
    this.emit('component:reload-completed', { name });
  }

  public componentReloadFailed(name: string, error: Error): void {
    this.emit('component:reload-failed', { name, error });
  }

  public componentInfoStarted(name: string): void {
    this.emit('component:info-started', { name });
  }

  public componentInfoCompleted(name: string): void {
    this.emit('component:info-completed', { name });
  }

  public componentInfoFailed(name: string, error: Error): void {
    this.emit('component:info-failed', { name, error });
  }

  public componentDebugStarted(name: string): void {
    this.emit('component:debug-started', { name });
  }

  public componentDebugCompleted(name: string): void {
    this.emit('component:debug-completed', { name });
  }

  public componentDebugFailed(name: string, error: Error): void {
    this.emit('component:debug-failed', { name, error });
  }
}
