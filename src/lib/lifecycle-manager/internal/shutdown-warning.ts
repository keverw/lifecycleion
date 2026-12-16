import { readComponentSetting } from './override-result';
import type { BaseComponent } from '../base-component';
import type { ComponentAccessContext } from './component-access-context';
import { adoptResult, UnreadableReturn } from '../../internal/adopt-promise';
import { raceDeadline } from '../../internal/race-deadline';
import { reportCallbackError } from '../../safe-handle-callback';
import { toError } from '../../to-error';
import { isHookEntryBlocked } from './component-dispatch';

export type ShutdownWarningContext = Pick<
  ComponentAccessContext,
  | 'getComponent'
  | 'componentStates'
  | 'isRawStartPending'
  | 'isLateStartCleanupPending'
  | 'logger'
  | 'lifecycleEvents'
>;

/**
 * The warning phase of every shutdown pass - `stopAllComponents()`, a shutdown signal,
 * the logger exit hook, a restart's stop phase - but not of a single `stopComponent()`.
 * Calls onShutdownWarning() on running components, and on stalled ones the pass is
 * retrying, under one shared timeout. Both modes also end by `deadlineAt`, the pass's
 * own deadline, read from the clock before each hook is read and again right before
 * it is called: the hook reads, the announcements, and earlier hooks are caller code
 * that spends the pass's budget too. A hook whose turn comes past it is not called, and its component is reported
 * as timed out, with the budget the phase actually had.
 */
export async function runShutdownWarningPhase(
  context: ShutdownWarningContext,
  componentNames: string[],
  timeoutMS: number,
  deadlineAt?: number,
  afterNotifications?: (operation: () => void) => void,
): Promise<void> {
  if (timeoutMS < 0 || componentNames.length === 0) {
    return;
  }
  const phaseStartedAt = Date.now();
  const isPastPassDeadline = (): boolean =>
    deadlineAt !== undefined && Date.now() >= deadlineAt;

  // Running components and deliberately retried stalls may receive warnings.
  const warningTargets: Array<{
    name: string;
    component: BaseComponent;
    // `undefined` for an eligible component whose hook was never read: the pass's
    // deadline had passed by its turn. It is selected all the same, and reported as
    // timed out with the hooks not called.
    hook: (() => unknown) | undefined;
    state: 'running' | 'stalled';
  }> = [];

  for (const name of componentNames) {
    const component = context.getComponent(name);
    const state = context.componentStates.get(name);

    // A global timeout releases the manager-wide latch while this component can still
    // be stopping. Do not run its warning hook alongside stop()/onShutdownForce(),
    // alongside a timed-out forced start() that left it `stalled`, nor on a late
    // start's cleanup, which marks it `running` only to stop it: the shared rule (see
    // `isHookEntryBlocked()`). Unlike the other hooks, a `stalled` component the pass
    // retries is warned too, so this does not also require running membership.
    // Decided before the hook is read: the read runs the component's code, which has no
    // business running - nor its failure being reported - for a component never warned.
    if (
      component === undefined ||
      (state !== 'running' && state !== 'stalled') ||
      isHookEntryBlocked(context, name, state)
    ) {
      continue;
    }

    // Each read runs the component's code: once one has spent the pass's budget, no
    // further hook is read, and the component is reported as timed out below - if it
    // may have one. Its descriptors are looked up without running a getter, so a
    // component with no hook is not named as one that timed out.
    if (isPastPassDeadline()) {
      if (mayHaveWarningHook(component)) {
        warningTargets.push({ name, component, hook: undefined, state });
      }
      continue;
    }

    // Contained per component: the read runs the component's code, and a getter that
    // threw here used to end the whole pass as `operation_crashed` with every component
    // still running. That component just gets no warning; its stop still runs.
    let warningHook: unknown;

    try {
      warningHook = readComponentSetting(
        Reflect.get(component, 'onShutdownWarning'),
      );
    } catch (error) {
      reportCallbackError(
        `lifecycle-manager shutdown warning for ${name}`,
        error,
      );
    }

    // The getter may have begun teardown; the recheck before invocation skips it then.
    if (typeof warningHook === 'function') {
      warningTargets.push({
        name,
        component,
        hook: warningHook as () => unknown,
        state,
      });
    }
  }

  if (warningTargets.length === 0) {
    return;
  }

  context.logger.info('Shutdown warning phase');
  context.lifecycleEvents.lifecycleManagerShutdownWarning(timeoutMS);

  // Each selected component gets exactly one terminal event: completed, failed,
  // skipped, or timeout. The outcome is recorded synchronously where its event is
  // emitted, so the timeout branch - which resumes some microtasks after its deadline
  // fired - never announces a component whose hook settled in that gap, and a hook that
  // settles after its timeout was announced emits nothing further (a late failure is
  // still logged).
  const outcomes = new Map<
    string,
    'completed' | 'failed' | 'skipped' | 'timeout'
  >();
  const settle = (
    name: string,
    outcome: 'completed' | 'failed' | 'skipped' | 'timeout',
  ): boolean => {
    if (outcomes.has(name)) {
      return false;
    }
    outcomes.set(name, outcome);
    return true;
  };

  // Both delivery modes share the invocation boundary. Neither awaits the outcome: the
  // timed mode races the settled promises against its deadline, and the detached mode
  // ignores them.
  // The targets whose hook was not called because the pass's deadline, or a timed
  // phase's own, had passed by their turn.
  const skippedForDeadline = new Set<string>();
  // A timed phase's own deadline, set as its timer is armed, before any hook is called:
  // an earlier hook can spend it, and a hook whose turn comes after it is not called.
  let warningDeadlineAt: number | undefined;
  // Whether a timed phase's deadline has passed by the clock. A hook that settles
  // after it - in a continuation that ran before the phase's timer got its turn, say -
  // settled late: its component is left for the timeout report, and a late failure is
  // only logged.
  const isPastWarningDeadline = (): boolean =>
    warningDeadlineAt !== undefined && Date.now() >= warningDeadlineAt;
  const startWarning = ({
    name,
    component,
    hook,
    state: selectedState,
  }: (typeof warningTargets)[number]): Promise<void> => {
    context.lifecycleEvents.componentShutdownWarning(name);
    return (async () => {
      // Whether the hook returned past the deadline, read as it returns, before its
      // return value is inspected: that runs the value's own code.
      let didReturnLate = false;
      // Whether a returned promise settled - or failed to be observed - past the
      // deadline, read by the adoption's own callback: the continuation after the
      // `await` below can come later, once a sibling hook or another microtask has run.
      let didSettleLate: boolean | undefined;
      const noteSettled = (): void => {
        didSettleLate ??= isPastWarningDeadline();
      };
      try {
        await Promise.resolve(undefined);
        // Reported as timed out by the phase: no hook is called past the deadline.
        if (
          hook === undefined ||
          isPastPassDeadline() ||
          isPastWarningDeadline()
        ) {
          skippedForDeadline.add(name);
          return;
        }
        // Target selection and notifications preceded this microtask. Automatic
        // cleanup of a failed start can begin meanwhile even though public stops
        // are refused during shutdown. Require the selected state too: a running
        // target that became stalled has finished a failed teardown, whereas a
        // target selected as stalled was explicitly included for another stop try.
        const current = context.getComponent(name);
        const state = context.componentStates.get(name);
        if (
          current !== component ||
          state !== selectedState ||
          // The same state, but a phase took the component meanwhile - a late start's
          // cleanup keeps it `running` - and owns it until that phase ends.
          isHookEntryBlocked(context, name, state)
        ) {
          // Unregistered and replaced are told apart: `component_changed` for a target
          // that was simply removed sent listeners looking for a replacement.
          if (settle(name, 'skipped')) {
            context.lifecycleEvents.componentShutdownWarningSkipped(
              name,
              current === undefined
                ? 'component_not_found'
                : current !== component
                  ? 'component_changed'
                  : 'component_not_available',
              state,
            );
          }
          return;
        }
        const returned: unknown = Reflect.apply(hook, component, []);
        didReturnLate = isPastWarningDeadline();
        // Classified once, as every caller-supplied return is: a value with no async
        // work completed as it returned, so a sibling hook's turn cannot make it late.
        const pending = adoptResult(returned, {
          onSettled: noteSettled,
          onObservationFailure: noteSettled,
        });
        if (pending instanceof UnreadableReturn) {
          throw pending;
        }
        if (pending === undefined) {
          didSettleLate = didReturnLate;
        } else {
          await pending;
        }
        if (didReturnLate || (didSettleLate ?? isPastWarningDeadline())) {
          return;
        }
        if (settle(name, 'completed')) {
          context.lifecycleEvents.componentShutdownWarningCompleted(name);
        }
      } catch (error) {
        // A synchronous throw from the hook lands here too, through `Reflect.apply`.
        // Past the deadline the failure is only logged: the component's terminal event
        // is its timeout.
        const isFirstOutcome =
          !didReturnLate &&
          !(didSettleLate ?? isPastWarningDeadline()) &&
          settle(name, 'failed');
        let failure: Error | undefined;
        try {
          failure = toError(error);
          context.logger
            .entity(name)
            .warn(
              isFirstOutcome
                ? 'Shutdown warning phase failed: {{error.message}}'
                : 'Shutdown warning failed after its deadline: {{error.message}}',
              { params: { error: failure } },
            );
        } catch {
          // A detached warning must contain a failure in its reporting path.
        }
        if (isFirstOutcome) {
          // Event delivery contains listener failures, so this cannot escape.
          context.lifecycleEvents.componentShutdownWarningFailed(
            name,
            failure ?? new Error('Shutdown warning hook failed'),
          );
        }
      }
    })();
  };

  // `budgetMS` is the budget the hooks had. `onlyNames` limits the report to those
  // targets: a fire-and-forget phase times out only the hooks it did not call, and
  // leaves the called ones to report when they settle.
  const reportTimeout = (
    budgetMS: number,
    onlyNames?: ReadonlySet<string>,
  ): void => {
    // Components whose hook already completed, failed, or was skipped are not pending.
    const pendingComponents = warningTargets.filter(
      ({ name }) =>
        (onlyNames === undefined || onlyNames.has(name)) &&
        settle(name, 'timeout'),
    );

    for (const { name } of pendingComponents) {
      context.logger.entity(name).warn('Shutdown warning phase timed out', {
        params: { timeoutMS: budgetMS },
      });

      context.lifecycleEvents.componentShutdownWarningTimeout(name, budgetMS);
    }

    // Global timeout: proceed to graceful shutdown regardless of pending warnings.
    context.logger.warn('Shutdown warning phase timed out', {
      params: { timeoutMS: budgetMS, pending: pendingComponents.length },
    });

    context.lifecycleEvents.lifecycleManagerShutdownWarningTimeout(
      budgetMS,
      pendingComponents.map(({ name }) => name),
    );
  };

  if (timeoutMS === 0) {
    for (const target of warningTargets) {
      void startWarning(target);
    }
    // Start warning callbacks before publishing the fire-and-forget broadcast. Each
    // has checked the deadline by then, and called its hook's synchronous part.
    await Promise.resolve(undefined);
    if (skippedForDeadline.size > 0) {
      // The phase has no deadline of its own here: the pass's, as it stood when the
      // phase began, is the budget that ran out.
      reportTimeout(
        Math.max(0, (deadlineAt ?? phaseStartedAt) - phaseStartedAt),
        skippedForDeadline,
      );
      return;
    }
    context.lifecycleEvents.lifecycleManagerShutdownWarningCompleted(timeoutMS);
    return;
  }

  const warningPromises: Promise<void>[] = [];
  for (const target of warningTargets) {
    warningPromises.push(startWarning(target));
  }

  // The announcements can be queued behind a transition the pass is still inside:
  // their listeners run once it ends, before the hooks are called. The phase's own
  // timeout counts from once they have run - caller code that is not the hooks' - and
  // the pass's deadline is read then too, since they spend it.
  // Armed in that same turn, before any hook is called: a timer a hook sets must
  // not get its turn ahead of the phase's own. The budget is read then, and is what
  // a timeout reports.
  let budgetMS = 0;
  let race!: Promise<'completed' | 'timeout'>;
  const armDeadline = (): void => {
    const armedAt = Date.now();
    budgetMS = Math.max(
      0,
      deadlineAt === undefined
        ? timeoutMS
        : Math.min(timeoutMS, deadlineAt - armedAt),
    );
    warningDeadlineAt = armedAt + budgetMS;
    // The warning phase uses an ordinary deadline; shutdown abort hooks stay local.
    // Raced even with nothing left: a hook that settled synchronously still reports
    // its own outcome before the timer's turn.
    race = raceDeadline(
      Promise.allSettled(warningPromises).then(() => 'completed' as const),
      budgetMS,
      () => 'timeout' as const,
    );
  };
  if (afterNotifications === undefined) {
    armDeadline();
  } else {
    await new Promise<void>((resolve) => {
      afterNotifications(() => {
        armDeadline();
        resolve();
      });
    });
  }
  const result = await race;

  // A hook not called, or one that settled past the deadline, leaves its component
  // without an outcome: pending, even when the race saw every hook settle.
  if (
    result === 'timeout' ||
    warningTargets.some(({ name }) => !outcomes.has(name))
  ) {
    reportTimeout(budgetMS);
    return;
  }

  context.lifecycleEvents.lifecycleManagerShutdownWarningCompleted(timeoutMS);
}

/** How many prototypes {@link mayHaveWarningHook} walks before giving up. */
const MAX_PROTOTYPE_DEPTH = 1000;

/**
 * Whether `component` may have an `onShutdownWarning()` hook, judged from descriptors
 * alone so no getter runs: a data property holding a function, or an accessor, whose
 * answer is not known without calling it. False when the nearest property holds
 * anything else or no property is found. A chain too deep to walk, or a proxy trap that
 * throws, is taken as one that may.
 */
function mayHaveWarningHook(component: BaseComponent): boolean {
  try {
    let current: object | null = component;
    for (
      let depth = 0;
      current !== null && depth < MAX_PROTOTYPE_DEPTH;
      depth++
    ) {
      const descriptor = Reflect.getOwnPropertyDescriptor(
        current,
        'onShutdownWarning',
      );
      if (descriptor !== undefined) {
        return 'value' in descriptor
          ? typeof descriptor.value === 'function'
          : true;
      }
      current = Reflect.getPrototypeOf(current);
    }
    return current !== null;
  } catch {
    return true;
  }
}
