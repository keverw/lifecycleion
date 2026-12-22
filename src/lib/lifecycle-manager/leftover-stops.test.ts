import { expect, test } from 'bun:test';
import { sleep } from '../sleep';
import { LifecycleManagerEvents } from './events';
import { claimReports, deferred, Plain, setup } from './test-helpers';

// What the manager left up though it means to stop it - a rollback's leftovers, and a
// start's automatic stop refused for an active dependent - is stopped once nothing
// depending on it is active, with no shutdown to do it.

async function waitFor(isDone: () => boolean): Promise<void> {
  for (let waited = 0; !isDone() && waited < 2000; waited += 10) {
    await sleep(10);
  }
}

function fail(): never {
  throw new Error('deliberate failure');
}

function setTimeoutOf(
  component: Plain,
  field: 'startupTimeoutMS' | 'shutdownGracefulTimeoutMS',
  value: number,
): void {
  Object.defineProperty(component, field, { value });
}

for (const ending of ['its start fails', 'it reports an unexpected stop']) {
  test(`a late start left up for a dependent is stopped once ${ending}`, async () => {
    const { logger, manager } = setup();
    const late = new Plain(logger, 'late');
    const dependent = new Plain(logger, 'dependent', ['late']);
    const lateStart = deferred();
    const dependentStart = deferred();
    dependentStart.promise.catch(() => {});
    late.start = () => lateStart.promise;
    dependent.start = () => dependentStart.promise;
    setTimeoutOf(late, 'startupTimeoutMS', 10);
    await manager.registerComponent(late);
    await manager.registerComponent(dependent);
    const { release } = claimReports();
    try {
      expect((await manager.startComponent('late')).code).toBe(
        'component_startup_timeout',
      );
      const starting = manager.startComponent('dependent', {
        allowNonRunningDependencies: true,
      });
      lateStart.resolve();
      await waitFor(() => manager.isComponentRunning('late'));
      // Its automatic stop was refused, and is not tried while the dependent is active.
      await sleep(30);
      expect(manager.isComponentRunning('late')).toBe(true);
      if (ending === 'its start fails') {
        dependentStart.reject(new Error('bad config'));
        expect((await starting).success).toBe(false);
      } else {
        dependentStart.resolve();
        expect((await starting).success).toBe(true);
        await sleep(30);
        expect(manager.isComponentRunning('late')).toBe(true);
        (
          dependent as unknown as { reportUnexpectedStop: () => void }
        ).reportUnexpectedStop();
      }
      await waitFor(() => !manager.isComponentRunning('late'));
      // As its cleanup leaves it when nothing holds it up.
      expect(manager.getComponentStatus('late')?.state).toBe(
        'starting-timed-out',
      );
    } finally {
      lateStart.resolve();
      dependentStart.resolve();
      await manager.stopAllComponents();
      release();
      await logger.close();
    }
  });
}

test('a late start that comes up after a failed startup is stopped once the dependent still starting settles', async () => {
  const { logger, manager } = setup();
  const late = new Plain(logger, 'late');
  const dependent = new Plain(logger, 'dependent');
  // Gained once the startup has fixed its order, so both starts are under way.
  let dependencies: string[] = [];
  dependent.getDependencies = () => dependencies;
  const lateStart = deferred();
  const dependentStart = deferred();
  dependentStart.promise.catch(() => {});
  late.start = () => lateStart.promise;
  dependent.start = () => dependentStart.promise;
  Object.defineProperty(late, 'optional', { value: true });
  setTimeoutOf(late, 'startupTimeoutMS', 10);
  setTimeoutOf(dependent, 'startupTimeoutMS', 10);
  await manager.registerComponent(late);
  await manager.registerComponent(dependent);
  const { release } = claimReports();
  try {
    expect((await manager.startAllComponents()).success).toBe(false);
    dependencies = ['late'];
    lateStart.resolve();
    await waitFor(() => manager.isComponentRunning('late'));
    await sleep(30);
    expect(manager.isComponentRunning('late')).toBe(true);
    dependentStart.reject(new Error('late failure'));
    await waitFor(() => !manager.isComponentRunning('late'));
    expect(manager.getRunningComponentNames()).toEqual([]);
  } finally {
    lateStart.resolve();
    dependentStart.resolve();
    await manager.stopAllComponents();
    release();
    await logger.close();
  }
});

test('a late start left up during a bulk startup is stopped only once that startup ends', async () => {
  const { logger, manager } = setup();
  const late = new Plain(logger, 'late');
  const dependent = new Plain(logger, 'dependent');
  const slow = new Plain(logger, 'slow');
  // Gained once the startup has fixed its order, so the dependent is not skipped.
  let dependencies: string[] = [];
  dependent.getDependencies = () => dependencies;
  const lateStart = deferred();
  const dependentStart = deferred();
  const slowStart = deferred();
  late.start = () => lateStart.promise;
  dependent.start = async (): Promise<void> => {
    dependencies = ['late'];
    lateStart.resolve();
    await dependentStart.promise;
    throw new Error('bad config');
  };
  slow.start = () => slowStart.promise;
  setTimeoutOf(late, 'startupTimeoutMS', 10);
  for (const component of [late, dependent, slow]) {
    if (component !== slow) {
      Object.defineProperty(component, 'optional', { value: true });
    }
    await manager.registerComponent(component);
  }
  const { release } = claimReports();
  try {
    const starting = manager.startAllComponents();
    await waitFor(() => manager.isComponentRunning('late'));
    dependentStart.resolve();
    await waitFor(
      () => manager.getComponentStatus('slow')?.state === 'starting',
    );
    await sleep(30);
    expect(manager.isComponentRunning('late')).toBe(true);
    slowStart.resolve();
    expect((await starting).success).toBe(true);
    await waitFor(() => !manager.isComponentRunning('late'));
    expect(manager.getRunningComponentNames()).toEqual(['slow']);
  } finally {
    lateStart.resolve();
    dependentStart.resolve();
    slowStart.resolve();
    await manager.stopAllComponents();
    release();
    await logger.close();
  }
});

// `late` up after its timeout, held by `dependent`, whose own start is still pending.
async function leaveLateStartUp() {
  const { logger, manager } = setup();
  const late = new Plain(logger, 'late');
  const dependent = new Plain(logger, 'dependent', ['late']);
  const lateStart = deferred();
  const dependentStart = deferred();
  dependentStart.promise.catch(() => {});
  late.start = () => lateStart.promise;
  dependent.start = () => dependentStart.promise;
  setTimeoutOf(late, 'startupTimeoutMS', 10);
  setTimeoutOf(dependent, 'startupTimeoutMS', 60);
  await manager.registerComponent(late);
  await manager.registerComponent(dependent);
  const { release } = claimReports();
  await manager.startComponent('late');
  const starting = manager.startComponent('dependent', {
    allowNonRunningDependencies: true,
  });
  lateStart.resolve();
  await waitFor(() => manager.isComponentRunning('late'));
  await sleep(10);
  return {
    logger,
    manager,
    dependentStart,
    starting,
    end: async (): Promise<void> => {
      dependentStart.resolve();
      await manager.stopAllComponents();
      release();
      await logger.close();
    },
  };
}

test('a late start a shutdown could not reach is still stopped after an unrelated start', async () => {
  const { logger, manager, dependentStart, starting, end } =
    await leaveLateStartUp();
  try {
    expect((await starting).code).toBe('component_startup_timeout');
    expect((await manager.stopAllComponents()).code).toBe('cleanup_incomplete');
    expect(manager.isComponentRunning('late')).toBe(true);
    await manager.registerComponent(new Plain(logger, 'unrelated'));
    expect((await manager.startComponent('unrelated')).success).toBe(true);
    dependentStart.reject(new Error('late failure'));
    await waitFor(() => !manager.isComponentRunning('late'));
    expect(manager.getRunningComponentNames()).toEqual(['unrelated']);
  } finally {
    await end();
  }
});

test('a late start whose dependent settled during a shutdown that timed out is stopped once it ends', async () => {
  const { logger, manager, dependentStart, starting, end } =
    await leaveLateStartUp();
  const blocker = new Plain(logger, 'blocker');
  const blockerStop = deferred();
  // Holds the shutdown until its deadline, and is still stopping after it.
  setTimeoutOf(blocker, 'shutdownGracefulTimeoutMS', 0);
  blocker.stop = () => {
    dependentStart.reject(new Error('bad config'));
    return blockerStop.promise;
  };
  try {
    await manager.registerComponent(blocker);
    await manager.startComponent('blocker');
    expect((await manager.stopAllComponents({ timeoutMS: 60 })).code).toBe(
      'shutdown_timeout',
    );
    await starting;
    await waitFor(() => !manager.isComponentRunning('late'));
    expect(manager.isComponentRunning('late')).toBe(false);
    expect(manager.getComponentStatus('blocker')?.state).toBe('stopping');
  } finally {
    blockerStop.resolve();
    await end();
  }
});

test('a late start that comes up during a shutdown that cannot reach it is still stopped after an unrelated start', async () => {
  const { logger, manager } = setup();
  const late = new Plain(logger, 'late');
  const dependent = new Plain(logger, 'dependent', ['late']);
  const slow = new Plain(logger, 'slow');
  const lateStart = deferred();
  const dependentStart = deferred();
  dependentStart.promise.catch(() => {});
  late.start = () => lateStart.promise;
  dependent.start = () => dependentStart.promise;
  setTimeoutOf(late, 'startupTimeoutMS', 10);
  setTimeoutOf(dependent, 'startupTimeoutMS', 10);
  slow.stop = async (): Promise<void> => {
    lateStart.resolve();
    await sleep(20);
  };
  for (const component of [late, dependent, slow]) {
    await manager.registerComponent(component);
  }
  const { release } = claimReports();
  try {
    await manager.startComponent('slow');
    await manager.startComponent('late');
    await manager.startComponent('dependent', {
      allowNonRunningDependencies: true,
    });
    expect((await manager.stopAllComponents()).success).toBe(false);
    expect(manager.isComponentRunning('late')).toBe(true);
    slow.stop = () => Promise.resolve();
    expect((await manager.startComponent('slow')).success).toBe(true);
    dependentStart.reject(new Error('late failure'));
    await waitFor(() => !manager.isComponentRunning('late'));
    expect(manager.getRunningComponentNames()).toEqual(['slow']);
  } finally {
    lateStart.resolve();
    dependentStart.resolve();
    await manager.stopAllComponents();
    release();
    await logger.close();
  }
});

for (const request of ['startComponent', 'startAllComponents'] as const) {
  test(`a late start left up is kept once ${request}() asks for it`, async () => {
    const { manager, dependentStart, starting, end } = await leaveLateStartUp();
    try {
      dependentStart.resolve();
      expect((await starting).success).toBe(true);
      if (request === 'startComponent') {
        expect((await manager.startComponent('late')).code).toBe(
          'component_already_running',
        );
      } else {
        expect((await manager.startAllComponents()).success).toBe(true);
      }
      expect((await manager.stopComponent('dependent')).success).toBe(true);
      await sleep(40);
      expect(manager.isComponentRunning('late')).toBe(true);
    } finally {
      await end();
    }
  });
}

test('looking at a leftover again logs no refusal', async () => {
  const { logger, manager, starting, dependentStart, end } =
    await leaveLateStartUp();
  let refusals = 0;
  logger.on('logger', (payload: unknown) => {
    if (
      JSON.stringify(payload).includes(
        'Cannot stop component with active dependents',
      )
    ) {
      refusals++;
    }
  });
  try {
    dependentStart.resolve();
    await starting;
    await manager.registerComponent(new Plain(logger, 'unrelated'));
    await manager.startComponent('unrelated');
    await sleep(20);
    await manager.stopComponent('unrelated');
    await sleep(20);
    expect(refusals).toBe(0);
    // Proves the count sees one a caller's own stop logs.
    await manager.stopComponent('late');
    expect(refusals).toBe(1);
  } finally {
    await end();
  }
});

test('a component started again is no longer a leftover', async () => {
  const { logger, manager } = setup();
  const late = new Plain(logger, 'late');
  const dependent = new Plain(logger, 'dependent', ['late']);
  const lateStart = deferred();
  late.start = () => lateStart.promise;
  setTimeoutOf(late, 'startupTimeoutMS', 10);
  await manager.registerComponent(late);
  await manager.registerComponent(dependent);
  const { release } = claimReports();
  try {
    await manager.startComponent('late');
    await manager.startComponent('dependent', {
      allowNonRunningDependencies: true,
    });
    lateStart.resolve();
    await waitFor(() => manager.isComponentRunning('late'));
    expect(
      (
        await manager.restartComponent('late', {
          stopOptions: { allowStopWithRunningDependents: true },
        })
      ).success,
    ).toBe(true);
    expect((await manager.stopComponent('dependent')).success).toBe(true);
    await sleep(40);
    expect(manager.isComponentRunning('late')).toBe(true);
  } finally {
    lateStart.resolve();
    await manager.stopAllComponents();
    release();
    await logger.close();
  }
});

test('a stall that begins and clears while leftovers are being stopped releases its dependency', async () => {
  const { logger, manager } = setup();
  const other = new Plain(logger, 'other');
  const db = new Plain(logger, 'db');
  const worker = new Plain(logger, 'worker', ['db']);
  const pending = new Plain(logger, 'pending', ['worker', 'other']);
  const pendingStart = deferred();
  pendingStart.promise.catch(() => {});
  const workerStop = deferred();
  const stallCleared = deferred();
  pending.start = () => pendingStart.promise;
  setTimeoutOf(pending, 'startupTimeoutMS', 25);
  worker.stop = () => workerStop.promise;
  Object.assign(worker, { onShutdownForce: fail });
  setTimeoutOf(worker, 'shutdownGracefulTimeoutMS', 20);
  // Stopped after `worker` stalled: the stall clears while this stop is awaited.
  other.stop = async (): Promise<void> => {
    workerStop.resolve();
    await stallCleared.promise;
  };
  manager.on('component:stalled-resolved', () => stallCleared.resolve());
  for (const component of [other, db, worker, pending]) {
    await manager.registerComponent(component);
  }
  const { release } = claimReports();
  try {
    expect((await manager.startAllComponents()).code).toBe(
      'required_component_failed',
    );
    pendingStart.reject(new Error('late failure'));
    await waitFor(() => manager.getRunningComponentNames().length === 0);
    expect(manager.getRunningComponentNames()).toEqual([]);
    expect(manager.getStalledComponentNames()).toEqual([]);
  } finally {
    pendingStart.resolve();
    workerStop.resolve();
    stallCleared.resolve();
    await manager.stopAllComponents();
    release();
    await logger.close();
  }
});

test('a dependent another caller stops while leftovers are being stopped releases its dependency', async () => {
  const { logger, manager } = setup();
  const side = new Plain(logger, 'side');
  const db = new Plain(logger, 'db');
  const app = new Plain(logger, 'app', ['db']);
  const worker = new Plain(logger, 'worker', ['app', 'side']);
  const workerStart = deferred();
  workerStart.promise.catch(() => {});
  const appStop = deferred();
  const sideStop = deferred();
  const sideStopEntered = deferred();
  worker.start = () => workerStart.promise;
  setTimeoutOf(worker, 'startupTimeoutMS', 20);
  app.stop = () => appStop.promise;
  side.stop = () => {
    sideStopEntered.resolve();
    return sideStop.promise;
  };
  for (const component of [side, db, app, worker]) {
    await manager.registerComponent(component);
  }
  const { release } = claimReports();
  try {
    expect((await manager.startAllComponents()).code).toBe(
      'required_component_failed',
    );
    workerStart.reject(new Error('late failure'));
    // Lets the rejection settle, ahead of the look's timer turn.
    for (let turn = 0; turn < 20; turn++) {
      await Promise.resolve();
    }
    const stopping = manager.stopComponent('app');
    await sideStopEntered.promise;
    expect(manager.getComponentStatus('app')?.state).toBe('stopping');
    expect(manager.isComponentRunning('db')).toBe(true);
    appStop.resolve();
    expect((await stopping).success).toBe(true);
    sideStop.resolve();
    await waitFor(() => manager.getRunningComponentNames().length === 0);
    expect(manager.getRunningComponentNames()).toEqual([]);
  } finally {
    workerStart.resolve();
    appStop.resolve();
    sideStop.resolve();
    await manager.stopAllComponents();
    release();
    await logger.close();
  }
});

test('a rollback leftover held by the pending start of a component stalled before the startup is stopped once it settles', async () => {
  const { logger, manager } = setup();
  const db = new Plain(logger, 'db');
  const worker = new Plain(logger, 'worker', ['db']);
  const bad = new Plain(logger, 'bad', ['db']);
  const workerStart = deferred();
  workerStart.promise.catch(() => {});
  worker.stop = fail;
  Object.assign(worker, { onShutdownForce: fail });
  bad.start = fail;
  const { release } = claimReports();
  try {
    for (const component of [db, worker]) {
      await manager.registerComponent(component);
      await manager.startComponent(component.getName());
    }
    await manager.stopComponent('worker');
    worker.start = () => workerStart.promise;
    setTimeoutOf(worker, 'startupTimeoutMS', 20);
    expect(
      (await manager.startComponent('worker', { forceStalled: true })).code,
    ).toBe('component_startup_timeout');
    expect(
      (
        await manager.stopComponent('db', {
          allowStopWithRunningDependents: true,
        })
      ).success,
    ).toBe(true);
    await manager.registerComponent(bad);
    expect(
      (await manager.startAllComponents({ ignoreStalledComponents: true }))
        .code,
    ).toBe('required_component_failed');
    expect(manager.isComponentRunning('db')).toBe(true);
    workerStart.reject(new Error('late rejection'));
    await waitFor(() => !manager.isComponentRunning('db'));
    expect(manager.getStalledComponentNames()).toEqual(['worker']);
    expect(manager.getRunningComponentNames()).toEqual([]);
  } finally {
    workerStart.resolve();
    await manager.stopAllComponents({ haltOnStall: false });
    release();
    await logger.close();
  }
});

test('unrelated work ending does not stop a leftover its dependent still holds', async () => {
  const { logger, manager } = setup();
  const db = new Plain(logger, 'db');
  const worker = new Plain(logger, 'worker', ['db']);
  const idle = new Plain(logger, 'idle');
  const starts = [deferred(), deferred()];
  for (const [index, component] of [worker, idle].entries()) {
    starts[index].promise.catch(() => {});
    component.start = () => starts[index].promise;
    setTimeoutOf(component, 'startupTimeoutMS', 10);
  }
  Object.defineProperty(idle, 'optional', { value: true });
  for (const component of [idle, db, worker]) {
    await manager.registerComponent(component);
  }
  const { release } = claimReports();
  try {
    expect((await manager.startAllComponents()).success).toBe(false);
    starts[1].reject(new Error('late failure'));
    await sleep(40);
    expect(manager.isComponentRunning('db')).toBe(true);
    starts[0].reject(new Error('late failure'));
    await waitFor(() => !manager.isComponentRunning('db'));
    expect(manager.getRunningComponentNames()).toEqual([]);
  } finally {
    for (const start of starts) {
      start.resolve();
    }
    await manager.stopAllComponents();
    release();
    await logger.close();
  }
});

test('the shutdown event helpers report isFollowUp false when it is left out', () => {
  const payloads: unknown[] = [];
  const events = new LifecycleManagerEvents((_event, payload) => {
    payloads.push((payload as { isFollowUp?: boolean }).isFollowUp);
  });
  events.lifecycleManagerShutdownInitiated('manual', false);
  events.lifecycleManagerShutdownCompleted({
    success: true,
    method: 'manual',
    duringStartup: false,
    stoppedComponents: [],
    stalledComponents: [],
    durationMS: 1,
  });
  expect(payloads).toEqual([false, false]);
});
