import { spyOn } from 'bun:test';
import { Logger } from '../logger';
import { ArraySink } from '../logger/sinks/array';
import { sleep } from '../sleep';
import { BaseComponent } from './base-component';
import { LifecycleManager } from './lifecycle-manager';
import type { ManagerCore } from './internal/manager-core';
import * as readStatus from './internal/read-status';
import type { LifecycleManagerOptions } from './types';

// Shared by the lifecycle-manager test files. Not a test file itself, so `bun test`
// never runs it on its own.

export function setup(options: Partial<LifecycleManagerOptions> = {}): {
  logger: Logger;
  manager: LifecycleManager;
} {
  const logger = new Logger({
    sinks: [new ArraySink()],
    callProcessExit: false,
  });

  return {
    logger,
    manager: new LifecycleManager({
      logger,
      shutdownWarningTimeoutMS: -1,
      ...options,
    }),
  };
}

/**
 * The manager's private core, for a test that reaches into a subsystem - to call a
 * step directly, or to patch one. Its subsystems' private members still need a cast.
 */
export function coreOf(manager: LifecycleManager): ManagerCore {
  return (manager as unknown as { core: ManagerCore }).core;
}

/**
 * Seed `manager` with `components` as a committed registry, every one running unless
 * `states` and `running` say otherwise - for deep graphs, where registering them one by
 * one would sort the growing graph on each registration. Writes every field
 * `publishRegistry()` and registration maintain for a committed component: the entries,
 * the published snapshot, its by-name index, each instance's recorded name, and the
 * state and running membership. Registration generations are left unset, as for a
 * component no operation has read yet. Keep this in step with `manager-state.ts`.
 */
export function seedRegistry(
  manager: LifecycleManager,
  components: BaseComponent[],
  options: {
    states?: Map<string, string>;
    running?: Set<string>;
  } = {},
): void {
  const names = new Map(
    components.map((component) => [component.getName(), component]),
  );
  const state = (
    manager as unknown as { state: { componentStates: Map<string, string> } }
  ).state;
  Object.assign(state, {
    componentEntries: components,
    components,
    componentsByName: names,
    registeredNames: new WeakMap(
      components.map((component) => [component, component.getName()]),
    ),
    runningComponents: options.running ?? new Set(names.keys()),
  });
  // Refilled rather than replaced: the manager's own map reports each change to an
  // active shutdown pass.
  state.componentStates.clear();
  for (const [name, componentState] of options.states ??
    [...names.keys()].map((name) => [name, 'running'] as const)) {
    state.componentStates.set(name, componentState);
  }
}

export function deferred<T = void>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });

  return { promise, resolve, reject };
}

/**
 * Waits up to `ms` for the component to reach `expected`, and answers the state it is in
 * then: for a state that has to be reached before a deadline further off than `ms`.
 *
 * The limit is one timer rather than a clock read on each poll. After a pause, overdue
 * timers run in the order they were due, so this one still answers before that deadline's
 * own timer can change the state.
 *
 * What this shows is that the shutdown went to the component before its deadline, not how
 * fast the component then stopped. If one long pause holds up the stop and both timers here,
 * a stop that ends after the deadline still counts, and should: the shutdown had already
 * gone to the component, and the deadline's own timer has not run yet. Comparing the stop's
 * time with the deadline would fail correct code there.
 *
 * Check the shutdown's own `stoppedComponents` as well: a pause that uses up its deadline
 * before this is called leaves the stop to a follow-up shutdown, which this cannot tell
 * apart.
 *
 * A state read that throws rejects the promise, so the caller's cleanup runs. Thrown from
 * the timer instead, it would leave the poll running into the tests that follow.
 */
export function stateWithin(
  manager: LifecycleManager,
  name: string,
  expected: string,
  ms: number,
): Promise<string | undefined> {
  return new Promise((resolve, reject) => {
    const check = (isLast: boolean): void => {
      try {
        const state = manager.getComponentStatus(name)?.state;
        if (!isLast && state !== expected) {
          return;
        }
        resolve(state);
      } catch (error) {
        // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
        reject(error);
      }
      clearTimeout(limit);
      clearInterval(poll);
    };
    const limit = setTimeout(() => check(true), ms);
    const poll = setInterval(() => check(false), 5);
  });
}

/**
 * Polls until `isDone()` holds, for work that ends on its own a little later. Throws when it
 * gives up, so a wait that never ends cannot pass unnoticed.
 *
 * The limit counts the sleeps, not the clock, so a pause does not use it up. It is several
 * times the longest wait here. One that runs out still ends within the 5 seconds Bun gives
 * a test by default, and two in a row within the 10 the package scripts give it: a check
 * that fails is then reported as itself, not as a timed-out test.
 */
export async function waitFor(isDone: () => boolean): Promise<void> {
  for (let waited = 0; !isDone(); waited += 10) {
    if (waited >= 2000) {
      throw new Error(`Still not done after the wait: ${isDone.toString()}`);
    }
    await sleep(10);
  }
}

/** Waits until nothing is running, for a follow-up shutdown to stop what is left. */
export async function waitUntilNothingRuns(
  manager: LifecycleManager,
): Promise<void> {
  await waitFor(() => manager.getRunningComponentNames().length === 0);
}

/**
 * Makes `component`'s next stop wait until the returned function is called, for a test
 * that has to act while the component is still stopping, however slow the runner is. The
 * component's own graceful limit is off, so it cannot give the stop up first.
 */
export function holdStop(component: BaseComponent): () => void {
  const gate = deferred();
  component.stop = () => gate.promise;
  Object.defineProperty(component, 'shutdownGracefulTimeoutMS', { value: 0 });
  return gate.resolve;
}

/**
 * Makes the manager's status read for a result or an event throw `failure` once, the
 * first time `when(name)` holds: a way to crash an operation at that exact point, since
 * a throwing `getComponentStatus()` override is contained. Returns the restore.
 */
export function failStatusReadOnce(
  failure: unknown,
  when: (name: string) => boolean = () => true,
): () => void {
  const read = readStatus.readComponentStatus;
  let hasThrown = false;
  const spy = spyOn(readStatus, 'readComponentStatus').mockImplementation(
    (core, name, context) => {
      if (!hasThrown && when(name)) {
        hasThrown = true;
        throw failure;
      }
      return read(core, name, context);
    },
  );
  return () => spy.mockRestore();
}

// Claims every report on the global `'error'` channel until `release()`: asserts they
// were made, and keeps the `console.error` fall-through out of the test output.
export function claimReports(): { reports: unknown[]; release: () => void } {
  const reports: unknown[] = [];
  const onError = (event: Event): void => {
    reports.push((event as ErrorEvent).error);
    event.preventDefault();
  };

  globalThis.addEventListener('error', onError);

  return {
    reports,
    release: () => {
      globalThis.removeEventListener('error', onError);
    },
  };
}

export function hasReport(reports: unknown[], text: string): boolean {
  return reports.some((report) => (report as Error).message.includes(text));
}

// Stands in for an attached `ProcessSignalManager`, so the auto-detach paths run without
// touching the real process's signal handlers.
export function fakeAttachedSignals(manager: LifecycleManager): void {
  (
    manager as unknown as {
      state: {
        processSignalManager: { getStatus: () => { isAttached: boolean } };
      };
    }
  ).state.processSignalManager = { getStatus: () => ({ isAttached: true }) };
}

// Replaces `attachSignals()` / `detachSignals()` with fakes that track whether handlers
// are attached, so a test can assert on it without installing process-wide handlers.
export function fakeSignals(manager: LifecycleManager): {
  isAttached: () => boolean;
  attachCalls: () => number;
  detachCalls: () => number;
} {
  let isAttached = false;
  let attachCalls = 0;
  let detachCalls = 0;

  manager.attachSignals = (): void => {
    attachCalls++;
    isAttached = true;
    fakeAttachedSignals(manager);
  };
  manager.detachSignals = (): void => {
    detachCalls++;
    isAttached = false;
    (
      manager as unknown as { state: { processSignalManager: unknown } }
    ).state.processSignalManager = undefined;
  };

  return {
    isAttached: () => isAttached,
    attachCalls: () => attachCalls,
    detachCalls: () => detachCalls,
  };
}

export class Plain extends BaseComponent {
  public forceCalls = 0;

  constructor(logger: Logger, name: string, dependencies: string[] = []) {
    super(logger, { name, dependencies });
  }

  // The signals are accepted so tests can replace these with versions that use them.
  public async start(_signal?: AbortSignal): Promise<void> {}
  public async stop(_signal?: AbortSignal): Promise<void> {}
  public onShutdownForce(_signal?: AbortSignal): void {
    this.forceCalls++;
  }
}

// Sends a signal down the same private entry point the OS handlers use.
export function sendSignal(manager: LifecycleManager, method: string): void {
  (
    coreOf(manager).shutdownEscalation as unknown as {
      handleShutdownRequest: (method: string) => void;
    }
  ).handleShutdownRequest(method);
}

// A component whose stop fails and whose force handler fails too, so every stop of it
// ends stalled.
export class Stalls extends Plain {
  public override stop(): Promise<void> {
    return Promise.reject(new Error('stop failed'));
  }

  public override onShutdownForce(): void {
    this.forceCalls++;
    throw new Error('force failed');
  }
}

/**
 * Makes the next `startAllComponents()` fail with starts of `names` still running, each
 * within its own timeout, so the rollback keeps up what they depend on. A required
 * component placed ahead of them starts them on their own, then fails.
 */
export async function failStartupBeside(
  logger: Logger,
  manager: LifecycleManager,
  names: string[],
  options: { forceStalled?: boolean } = {},
): Promise<void> {
  const failing = new Plain(logger, 'failing-starter');
  failing.start = () => {
    for (const name of names) {
      void manager.startComponent(name, {
        ...options,
        allowDuringBulkStartup: true,
      });
    }
    return Promise.reject(new Error('bad config'));
  };
  await manager.insertComponentAt(failing, 'before', names[0]);
}
