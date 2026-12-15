import { containStrayPromise, adoptOverrideResult } from './override-result';
import type { ComponentAccessContext } from './component-access-context';
import type { BaseComponent } from '../base-component';
import { reportCallbackError } from '../../safe-handle-callback';
import type {
  HealthCheckResult,
  HealthReport,
  ComponentHealthResult,
  SignalBroadcastResult,
  ComponentSignalResult,
} from '../types';
import { isObjectLike } from '../../internal/is-object-like';
import { isNullish } from '../../internal/is-nullish';
import { toError, describeError } from '../../to-error';
import {
  LIFECYCLE_MANAGER_MESSAGE_COMPONENT_NOT_FOUND,
  LIFECYCLE_MANAGER_MESSAGE_COMPONENT_STALLED,
  LIFECYCLE_MANAGER_MESSAGE_COMPONENT_NOT_RUNNING,
} from '../constants';
import {
  toOperationTimerDelayMS,
  settledFailureCode,
  takeSettledFailureCode,
  settleOperation,
  crashedHealthCheckResult,
} from './operation-policy';
import {
  dispatchAnnouncedHook,
  isComponentEnterableNow,
  isComponentSelectedRunningMember,
  readHookThenRecheck,
  unavailableComponentCode,
  type UnavailableComponentCode,
} from './component-dispatch';

/** The public method each signal broadcast is named after when it reports a crash. */
const SIGNAL_TRIGGER_OPERATIONS = {
  reload: 'triggerReload',
  info: 'triggerInfo',
  debug: 'triggerDebug',
} as const;

interface SignalBroadcastDescriptor {
  signal: 'reload' | 'info' | 'debug';
  // The handler as read off the component, unbound: it is called with the component
  // as its receiver through `Reflect.apply`, never through its own `bind`.
  pickHandler: (component: BaseComponent) => unknown;
  startupLog: string;
  timeoutLog: string;
  errorLog: string;
  emitStarted: (name: string) => void;
  emitCompleted: (name: string) => void;
  emitFailed: (name: string, error: Error) => void;
}

type HealthRefusalCode = UnavailableComponentCode;

/** What a health check that timed out is reported as having answered. */
const HEALTH_CHECK_TIMEOUT_RESULT: ComponentHealthResult = Object.freeze({
  healthy: false,
  message: 'Health check timed out',
});

/**
 * Why a health hook must not be entered now, or `undefined` if it may be: the shared
 * rule (see `isComponentEnterable()`), labeled as every refusal is (see
 * `unavailableComponentCode()`). `isCurrent` is the caller's, as `readAvailability()`
 * takes it: whether the checked instance is still the one registered under `name`.
 * It is asked after the rule, whose overridable `isComponentRunning()` can replace
 * that instance (see `isComponentEnterableNow()`).
 */
function healthRefusal(
  context: ComponentAccessContext,
  name: string,
  isCurrent: () => boolean,
): HealthRefusalCode | undefined {
  const isEnterable = isComponentEnterableNow(context, name);
  const isStillCurrent = isCurrent();

  if (isStillCurrent && isEnterable) {
    return undefined;
  }
  return unavailableComponentCode(context, name, isStillCurrent);
}

const HEALTH_REFUSAL_MESSAGES: Record<HealthRefusalCode, string> = {
  not_found: LIFECYCLE_MANAGER_MESSAGE_COMPONENT_NOT_FOUND,
  stalled: LIFECYCLE_MANAGER_MESSAGE_COMPONENT_STALLED,
  stopped: LIFECYCLE_MANAGER_MESSAGE_COMPONENT_NOT_RUNNING,
};

/** The result for a health check whose component is not registered under its name. */
function notFoundHealthResult(
  name: string,
  checkedAt: number,
): HealthCheckResult {
  return {
    name,
    healthy: false,
    message: LIFECYCLE_MANAGER_MESSAGE_COMPONENT_NOT_FOUND,
    checkedAt,
    durationMS: 0,
    error: null,
    timedOut: false,
    code: 'not_found',
  };
}

export async function checkComponentHealthOperation(
  context: ComponentAccessContext,
  name: string,
): Promise<HealthCheckResult> {
  const startTime = Date.now();

  // Check if component exists
  const component = context.getComponent(name);

  if (!component) {
    return notFoundHealthResult(name, startTime);
  }

  const refused = (code: HealthRefusalCode): HealthCheckResult => ({
    name,
    healthy: false,
    message: HEALTH_REFUSAL_MESSAGES[code],
    checkedAt: startTime,
    durationMS: Date.now() - startTime,
    error: null,
    timedOut: false,
    code,
  });
  const recheck = () =>
    healthRefusal(
      context,
      name,
      () => context.getComponent(name) === component,
    );

  // `component` was just looked up by `name`. Only the rule's override has run since,
  // and a replacement it makes is refused by the recheck after the hook is read.
  const initialRefusal = healthRefusal(context, name, () => true);
  if (initialRefusal !== undefined) {
    return refused(initialRefusal);
  }

  // Read once, guarded, and that value is what gets called - as `onMessage` and
  // `getValue` are read - then availability rechecked: the getters can stop or
  // unregister the component, which then answers its refusal, not `no_handler`
  // (counted healthy) or a crash.
  let timeoutMS = 0;
  let readFailureMessage = 'Health check could not be read';
  const handlerRead = readHookThenRecheck(
    () => {
      const handler: unknown = Reflect.get(component, 'healthCheck');
      // A promise is not a missing handler: a getter that failed to answer must not
      // make the component healthy. Contained, and failed as a read that threw.
      if (typeof handler !== 'function' && containStrayPromise(handler)) {
        throw new TypeError('healthCheck must be a function, not a promise');
      }
      // Configuration getters are caller code too. Capture the timeout before
      // announcing the check, and distinguish its failure from the handler itself.
      // A component without a health handler does not need timeout configuration.
      if (typeof handler === 'function') {
        readFailureMessage = 'Health check timeout could not be read';
        timeoutMS = toOperationTimerDelayMS(
          component.healthCheckTimeoutMS,
          `${name}.healthCheckTimeoutMS`,
        );
      }
      return handler;
    },
    (error) => {
      if (settledFailureCode(error) !== 'invalid_options') {
        reportCallbackError('lifecycle-manager checkComponentHealth', error);
      }
    },
    recheck,
  );

  if (handlerRead.status === 'refused') {
    return refused(handlerRead.refusal);
  }

  if (handlerRead.status === 'read_failed') {
    const { error } = handlerRead;
    const err = toError(error);
    // Read before the logger and listeners are handed the error.
    const code = takeSettledFailureCode(error);

    // Logged and announced as every other failed check is - `started` first, so a
    // listener counting checks in flight stays paired - and counted as a failure.
    context.logger
      .entity(name)
      .error('Health check failed: {{error.message}}', {
        params: { error: err },
      });
    context.lifecycleEvents.componentHealthCheckStarted(name);
    context.lifecycleEvents.componentHealthCheckFailed(name, err);

    return {
      name,
      healthy: false,
      message:
        code === 'invalid_options' ? describeError(error) : readFailureMessage,
      checkedAt: startTime,
      durationMS: Date.now() - startTime,
      error: err,
      timedOut: false,
      // A getter that throws broke the component's contract: not a failed check.
      code,
    };
  }

  const healthCheckHandler = handlerRead.value;

  // Check if component implements healthCheck
  if (typeof healthCheckHandler !== 'function') {
    // No health check implemented - assume healthy
    return {
      name,
      healthy: true,
      message: 'No health check implemented',
      checkedAt: startTime,
      durationMS: Date.now() - startTime,
      error: null,
      timedOut: false,
      code: 'no_handler',
    };
  }

  const failed = (error: unknown): HealthCheckResult => {
    const durationMS = Date.now() - startTime;
    const err = toError(error);

    context.logger
      .entity(name)
      .error('Health check failed: {{error.message}}', {
        params: { error: err },
      });

    context.lifecycleEvents.componentHealthCheckFailed(name, err);

    return {
      name,
      healthy: false,
      message: 'Health check threw error',
      checkedAt: startTime,
      durationMS,
      error: err,
      timedOut: false,
      code: 'error',
    };
  };

  // Handler/configuration getters and started listeners may unregister this
  // instance or begin teardown. Keep the announced check paired without entering
  // a hook whose component is no longer available.
  const dispatch = await dispatchAnnouncedHook(context, {
    name,
    component,
    handler: healthCheckHandler,
    args: [],
    timeoutMS,
    announce: () => {
      context.lifecycleEvents.componentHealthCheckStarted(name);
    },
    recheck,
    timeoutLog: 'Health check timed out',
    timeoutLogParams: { timeoutMS },
    lateFailureMessage: 'Health check failed after it had already timed out',
  });

  if (dispatch.status === 'refused') {
    const result = refused(dispatch.refusal);
    context.lifecycleEvents.componentHealthCheckFailed(
      name,
      new Error(result.message),
    );
    return result;
  }

  if (dispatch.status === 'recheck_failed') {
    // The availability recheck threw, so `healthCheck()` never ran: a crash of the
    // operation, reported, with the announced check still paired with its failure.
    const err = toError(dispatch.error);
    reportCallbackError(
      'lifecycle-manager checkComponentHealth availability',
      err,
    );
    context.lifecycleEvents.componentHealthCheckFailed(name, err);
    return {
      ...crashedHealthCheckResult(name, err, 'operation_crashed'),
      checkedAt: startTime,
      durationMS: Date.now() - startTime,
    };
  }

  if (dispatch.status === 'threw') {
    return failed(dispatch.error);
  }

  try {
    // Normalize boolean to ComponentHealthResult
    const isTimedOut = dispatch.status === 'timed_out';
    // Typed as the hook promises; `isObjectLike()` and the type checks below are what
    // actually validate it.
    const result = isTimedOut
      ? HEALTH_CHECK_TIMEOUT_RESULT
      : (dispatch.value as Awaited<
          ReturnType<NonNullable<BaseComponent['healthCheck']>>
        >);
    // A malformed return is a contract failure, not a throw from the handler.
    // Read healthy once before validating its type: accepting truthy non-booleans
    // would let checkAllHealth report a malformed component as healthy. The other
    // fields are captured before publication too, so getters and event listeners
    // cannot make the completed event disagree with the returned snapshot.
    let isHealthy: unknown;
    let message: ComponentHealthResult['message'];
    let details: ComponentHealthResult['details'];
    let returnError: TypeError | undefined;
    try {
      isHealthy =
        typeof result === 'boolean'
          ? result
          : isObjectLike(result)
            ? result.healthy
            : undefined;
      // An invalid field is refused, a promise there (from an accidentally `async`
      // getter) observed first. `details` is the caller's opaque payload, not inspected.
      if (typeof isHealthy !== 'boolean') {
        containStrayPromise(isHealthy);
      } else if (typeof result !== 'boolean') {
        // Optional metadata from plain JavaScript and JSON often uses null for
        // absence. Normalize it before validation without re-reading any getter.
        // `message` is validated before `details` is read, so a promise there is
        // observed before a `details` getter could throw past it.
        message = result.message ?? undefined;
        if (message !== undefined && typeof message !== 'string') {
          containStrayPromise(message);
          returnError = new TypeError(
            'healthCheck() result.message must be a string or undefined',
          );
        } else {
          details = result.details ?? undefined;
        }
        if (
          details !== undefined &&
          (typeof details !== 'object' || Array.isArray(details))
        ) {
          // Details are opaque metadata. Class instances can satisfy the record
          // contract too, so validation does not require a plain prototype.
          returnError = new TypeError(
            'healthCheck() result.details must be a non-array object or undefined',
          );
        }
      }
    } catch (error) {
      // These getters belong to the returned value, not the completed invocation.
      // Keep their original failure as the cause without emitting a completed event
      // or describing the healthCheck call itself as having thrown.
      returnError = new TypeError(
        'healthCheck() returned a ComponentHealthResult whose fields could not be read',
        { cause: error },
      );
    }
    if (typeof isHealthy !== 'boolean' || returnError !== undefined) {
      const error =
        returnError ??
        new TypeError(
          'healthCheck() did not return a boolean or ComponentHealthResult',
        );
      context.logger
        .entity(name)
        .error('Health check returned an invalid result: {{error.message}}', {
          params: { error },
        });
      context.lifecycleEvents.componentHealthCheckFailed(name, error);
      return {
        name,
        healthy: false,
        message: error.message,
        checkedAt: startTime,
        durationMS: Date.now() - startTime,
        error,
        timedOut: false,
        code: 'error',
      };
    }

    const durationMS = Date.now() - startTime;
    context.lifecycleEvents.componentHealthCheckCompleted({
      name,
      healthy: isHealthy,
      message,
      details,
      durationMS,
      timedOut: isTimedOut,
    });

    return {
      name,
      healthy: isHealthy,
      message,
      details,
      checkedAt: startTime,
      durationMS,
      error: null,
      timedOut: isTimedOut,
      code: isTimedOut ? 'timeout' : 'ok',
    };
  } catch (error) {
    return failed(error);
  }
}

/**
 * A copy of a `checkComponentHealth()` answer, each field read once: the method is
 * overridable, so its answer is caller data whose getters could throw - or answer
 * differently - each time the report read them. A non-object throws, as a getter does,
 * for the caller's per-entry net to answer. The row is named for the component checked,
 * `name`, whatever name the answer carries.
 */
function snapshotHealthCheckResult(
  name: string,
  result: unknown,
): HealthCheckResult {
  if (typeof result !== 'object' || result === null) {
    throw new TypeError(
      'checkComponentHealth() did not return a HealthCheckResult',
    );
  }

  const {
    healthy: isHealthy,
    message,
    details,
    checkedAt,
    durationMS,
    error,
    timedOut: isTimedOut,
    code,
  } = result as HealthCheckResult;

  return {
    name,
    healthy: isHealthy === true,
    ...(message !== undefined ? { message } : {}),
    ...(details !== undefined ? { details } : {}),
    checkedAt,
    durationMS,
    error,
    timedOut: isTimedOut === true,
    code,
  };
}

export async function checkAllHealthOperation(
  context: ComponentAccessContext,
): Promise<HealthReport> {
  const startTime = Date.now();

  // Running members, selected as `broadcastMessage()` selects its recipients: a late
  // start's cleanup marks its component running only to stop it, so it is not one the
  // report is about. Checked, it would answer `stopped` and flip the aggregate to
  // `degraded`. A running member that is mid-stop is still selected and answers
  // `stopped`, as a broadcast reports it.
  // A selection check that throws (an `isComponentRunning()` override) is that
  // component's entry - reported, `operation_crashed` - not the whole report's.
  const crashedSelections = new Map<BaseComponent, Error>();
  const runningComponents = context.components.filter((c) => {
    const name = context.nameOf(c);
    try {
      return isComponentSelectedRunningMember(context, name);
    } catch (error) {
      const err = toError(error);
      reportCallbackError('lifecycle-manager checkAllHealth selection', err);
      crashedSelections.set(c, err);
      return true;
    }
  });

  // Check health of all running components in parallel
  const healthChecks = runningComponents.map((component) => {
    const name = context.nameOf(component);
    const selectionError = crashedSelections.get(component);
    if (selectionError !== undefined) {
      return Promise.resolve(
        crashedHealthCheckResult(name, selectionError, 'operation_crashed'),
      );
    }
    // Earlier hook getters can replace a later selected instance before this dispatch.
    // Keep the report about its original selection, never the replacement by name.
    if (context.getComponent(name) !== component) {
      return Promise.resolve(notFoundHealthResult(name, Date.now()));
    }
    // Through the public, overridable `checkComponentHealth()`, guarded per entry as
    // `getAllComponentStatuses()` guards its reads: an override that throws or rejects,
    // or answers something that is not a result, is reported and answers that
    // component's entry, not the whole report. Its fields are read once, inside the
    // same net, so the report below reads only the copy.
    return settleOperation(
      'checkAllHealth',
      async () =>
        snapshotHealthCheckResult(
          name,
          (await adoptOverrideResult(context.checkComponentHealth(name)))
            .value as Awaited<ReturnType<typeof context.checkComponentHealth>>,
        ),
      (error, _reason, code) => crashedHealthCheckResult(name, error, code),
    );
  });

  const results = await Promise.all(healthChecks);

  // Overall healthy only if all components are healthy. "no_handler" is healthy by
  // design (implicit OK); every refusal - not_found, stopped, stalled - is not.
  const isOverallHealthy = results.every((r) => r.healthy);
  const hasTimeout = results.some((r) => r.timedOut);
  // Only an entry that failed with an error carries one: a throw, an unreadable hook or
  // timeout, an invalid result. Refusals, timeouts and an unhealthy answer fail with
  // `error: null`, and no healthy entry carries one - nor does an override's entry
  // that leaves `error` undefined.
  const hasError = results.some((r) => !isNullish(r.error));
  // Any unhealthy entry without an error or a timeout leaves the report degraded.
  const code = hasError
    ? 'error'
    : hasTimeout
      ? 'timeout'
      : isOverallHealthy
        ? 'ok'
        : 'degraded';

  return {
    healthy: isOverallHealthy,
    components: results,
    checkedAt: startTime,
    durationMS: Date.now() - startTime,
    timedOut: hasTimeout,
    code,
  };
}

export async function runSignalBroadcast(
  context: ComponentAccessContext,
  descriptor: SignalBroadcastDescriptor,
): Promise<SignalBroadcastResult> {
  const results: ComponentSignalResult[] = [];

  // Each candidate's name and registration as selected, read before any eligibility
  // check: a handler, or an `isComponentRunning()` override, can unregister a target
  // and register the same instance again - under its name or another - and that
  // registration was never selected.
  interface SignalTarget {
    component: BaseComponent;
    name: string;
    generation: number | undefined;
  }
  const candidates: SignalTarget[] = context.components.map((component) => ({
    component,
    name: context.nameOf(component),
    generation: context.registrationGenerationOf(component),
  }));

  const canDispatch = ({
    component,
    name,
    generation,
  }: SignalTarget): boolean => {
    // The rule first: its overridable `isComponentRunning()` can replace the component
    // (see `isComponentEnterableNow()`).
    const isEnterable = isComponentEnterableNow(context, name);

    return (
      context.getComponent(name) === component &&
      context.registrationGenerationOf(component) === generation &&
      isEnterable
    );
  };
  // `canDispatch()` runs caller code (an `isComponentRunning()` override). A throw
  // there fails that component alone: reported, answered `operation_crashed`, and the
  // broadcast goes on to the rest.
  const crashedTargets = new Map<BaseComponent, Error>();
  const canDispatchGuarded = (target: SignalTarget): boolean | 'crashed' => {
    const { component } = target;
    if (crashedTargets.has(component)) {
      return 'crashed';
    }
    try {
      return canDispatch(target);
    } catch (error) {
      const err = toError(error);
      reportCallbackError(
        `lifecycle-manager ${SIGNAL_TRIGGER_OPERATIONS[descriptor.signal]} eligibility`,
        err,
      );
      crashedTargets.set(component, err);
      return 'crashed';
    }
  };
  const targets = candidates.filter(
    (target) => canDispatchGuarded(target) !== false,
  );

  if (context.isStarting) {
    context.logger.info(descriptor.startupLog);
  }

  for (const target of targets) {
    const { component, name } = target;
    const eligibility = canDispatchGuarded(target);
    if (eligibility === 'crashed') {
      results.push({
        name,
        called: false,
        error: crashedTargets.get(component) ?? null,
        timedOut: false,
        code: 'operation_crashed',
      });
      continue;
    }
    if (!eligibility) {
      continue;
    }
    const recheck = () =>
      canDispatch(target) ? undefined : ('unavailable' as const);
    // A target selected for dispatch that caller code then makes unavailable - its
    // handler or timeout getter, or a `*-started` listener - answers one `unavailable`
    // entry, announced `started` then `failed` like every other failed dispatch.
    const refuseUnavailable = (): void => {
      const error = new Error(
        `Component "${name}" became unavailable before ${descriptor.signal} dispatch`,
      );
      descriptor.emitFailed(name, error);
      results.push({
        name,
        called: false,
        error,
        timedOut: false,
        code: 'unavailable',
      });
    };
    // The handler, and its timeout when there is one, are the component's own
    // properties, so they are read here, per component: one that throws becomes that
    // component's `operation_crashed` entry - an invalid timeout its `invalid_options`
    // entry - rather than ending the broadcast for every component after it.
    let timeoutMS = 0;
    const handlerRead = readHookThenRecheck(
      () => {
        const handler = descriptor.pickHandler(component);

        // Only when there is a handler to time: a component without one answers
        // `no_handler`, whatever its timeout getter would have done.
        if (typeof handler === 'function') {
          timeoutMS = toOperationTimerDelayMS(
            component.signalTimeoutMS,
            `${name}.signalTimeoutMS`,
          );
        }
        return handler;
      },
      (error) => {
        // Reported as every other getter that throws is; an invalid timeout is an
        // expected refusal, not a crash.
        if (settledFailureCode(error) !== 'invalid_options') {
          reportCallbackError(
            `lifecycle-manager ${SIGNAL_TRIGGER_OPERATIONS[descriptor.signal]}`,
            error,
          );
        }
      },
      recheck,
    );

    // The read itself took the component down. It was already selected for this
    // dispatch, so it is reported as a started listener taking it down is - `started`
    // then `failed`, back to back, as a failed read is - whether or not the read found a
    // handler or threw (that failure was reported above; availability answers).
    if (handlerRead.status === 'refused') {
      descriptor.emitStarted(name);
      refuseUnavailable();
      continue;
    }

    if (handlerRead.status === 'read_failed') {
      const err = toError(handlerRead.error);
      // Read before the logger and listeners are handed the error.
      const code = takeSettledFailureCode(handlerRead.error);

      // Logged and announced as a health check whose configuration read fails is -
      // `started` first, so a listener counting signals in flight stays paired - and
      // counted as a failure.
      context.logger.entity(name).error(descriptor.errorLog, {
        params: { error: err },
      });
      descriptor.emitStarted(name);
      descriptor.emitFailed(name, err);

      results.push({
        name,
        called: false,
        error: err,
        timedOut: false,
        code,
      });
      continue;
    }

    const handler = handlerRead.value;

    if (typeof handler !== 'function') {
      results.push({
        name,
        called: false,
        error: null,
        timedOut: false,
        code: 'no_handler',
      });
      continue;
    }

    // Event listeners can synchronously begin teardown too; the dispatch rechecks after
    // the started event's listeners, even for a broadcast made from inside another
    // manager event listener, where `*-started` is only queued.
    const dispatch = await dispatchAnnouncedHook(context, {
      name,
      component,
      handler,
      args: [],
      timeoutMS,
      announce: () => {
        descriptor.emitStarted(name);
      },
      recheck,
      timeoutLog: descriptor.timeoutLog,
      timeoutLogParams: { timeoutMS },
      lateFailureMessage:
        'Lifecycle handler failed after it had already timed out',
    });

    if (dispatch.status === 'refused') {
      refuseUnavailable();
    } else if (dispatch.status === 'timed_out') {
      descriptor.emitFailed(
        name,
        new Error(
          `${descriptor.signal} handler timed out after ${timeoutMS}ms`,
        ),
      );
      results.push({
        name,
        called: true,
        error: null,
        timedOut: true,
        code: 'timeout',
      });
    } else if (dispatch.status === 'recheck_failed') {
      // The availability recheck threw: the handler was not called.
      const err = toError(dispatch.error);
      reportCallbackError(
        `lifecycle-manager ${descriptor.signal} availability`,
        err,
      );
      descriptor.emitFailed(name, err);
      results.push({
        name,
        called: false,
        error: err,
        timedOut: false,
        code: 'operation_crashed',
      });
    } else if (dispatch.status === 'threw') {
      const err = toError(dispatch.error);

      context.logger.entity(name).error(descriptor.errorLog, {
        params: { error: err },
      });

      descriptor.emitFailed(name, err);

      results.push({
        name,
        called: true,
        error: err,
        timedOut: false,
        code: 'error',
      });
    } else {
      descriptor.emitCompleted(name);
      results.push({
        name,
        called: true,
        error: null,
        timedOut: false,
        code: 'called',
      });
    }
  }

  // Called handlers, plus any component that failed before its handler could be called:
  // only those carry an error without being called.
  const calledResults = results.filter(
    (result) => result.called || result.error !== null,
  );
  const hasError = calledResults.some((result) => result.error);
  const isAllError =
    calledResults.length > 0 && calledResults.every((result) => result.error);
  const hasTimeout = calledResults.some((result) => result.timedOut);
  const isAllTimeout =
    calledResults.length > 0 &&
    calledResults.every((result) => result.timedOut);
  const code = hasError
    ? isAllError
      ? 'error'
      : 'partial_error'
    : hasTimeout
      ? isAllTimeout
        ? 'timeout'
        : 'partial_timeout'
      : 'ok';

  return {
    signal: descriptor.signal,
    results,
    timedOut: hasTimeout,
    code,
  };
}
