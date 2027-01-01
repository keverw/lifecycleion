import { expect, test } from 'bun:test';
import { testMS } from '../internal/time-test-utils';
import { Logger } from '../logger';
import { sleep } from '../sleep';
import { LifecycleManagerEvents } from './events';
import { LifecycleManager } from './lifecycle-manager';
import {
  claimReports,
  deferred,
  failStartupBeside,
  Plain,
  setup,
  Stalls,
} from './test-helpers';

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
  await manager.registerComponent(late);
  await manager.registerComponent(dependent);
  await failStartupBeside(logger, manager, ['dependent']);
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
    dependent,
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
  const { logger, manager, dependentStart, end } = await leaveLateStartUp();
  try {
    expect((await manager.stopAllComponents({ timeoutMS: 20 })).code).toBe(
      'shutdown_timeout',
    );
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
    expect(
      (await manager.stopAllComponents({ timeoutMS: testMS(60) })).code,
    ).toBe('shutdown_timeout');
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
    const starting = manager.startComponent('dependent', {
      allowNonRunningDependencies: true,
    });
    expect(
      (await manager.stopAllComponents({ timeoutMS: testMS(60) })).success,
    ).toBe(false);
    expect(manager.isComponentRunning('late')).toBe(true);
    slow.stop = () => Promise.resolve();
    expect((await manager.startComponent('slow')).success).toBe(true);
    dependentStart.reject(new Error('late failure'));
    await starting;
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

// `late` up after its timeout, held by a running `middle` that `top` depends on.
async function leaveLateStartUnderChain(top: Plain, middle: Plain) {
  const { logger, manager } = setup();
  const late = new Plain(logger, 'late');
  const lateStart = deferred();
  late.start = () => lateStart.promise;
  setTimeoutOf(late, 'startupTimeoutMS', 10);
  for (const component of [late, middle, top]) {
    await manager.registerComponent(component);
  }
  const { release } = claimReports();
  await manager.startComponent('late');
  await manager.startComponent('middle', { allowNonRunningDependencies: true });
  lateStart.resolve();
  await waitFor(() => manager.isComponentRunning('late'));
  await sleep(10);
  return {
    manager,
    end: async (): Promise<void> => {
      await manager.stopAllComponents();
      release();
      await logger.close();
    },
  };
}

function reportUnexpectedStop(component: Plain): void {
  (
    component as unknown as { reportUnexpectedStop: () => void }
  ).reportUnexpectedStop();
}

test('a leftover stays up for a running component that depends on it through one already down', async () => {
  const { logger } = setup();
  const middle = new Plain(logger, 'middle', ['late']);
  const top = new Plain(logger, 'top', ['middle']);
  const { manager, end } = await leaveLateStartUnderChain(top, middle);
  try {
    expect((await manager.startComponent('top')).success).toBe(true);
    reportUnexpectedStop(middle);
    await sleep(40);
    expect(manager.getRunningComponentNames().sort()).toEqual(['late', 'top']);
    expect((await manager.stopComponent('top')).success).toBe(true);
    await waitFor(() => !manager.isComponentRunning('late'));
    expect(manager.getRunningComponentNames()).toEqual([]);
  } finally {
    await end();
    await logger.close();
  }
});

test('a leftover stays up for a pending start that depends on it through one already down', async () => {
  const { logger } = setup();
  const middle = new Plain(logger, 'middle', ['late']);
  const top = new Plain(logger, 'top', ['middle']);
  const topStart = deferred();
  topStart.promise.catch(() => {});
  top.start = () => topStart.promise;
  const { manager, end } = await leaveLateStartUnderChain(top, middle);
  try {
    const starting = manager.startComponent('top');
    reportUnexpectedStop(middle);
    await sleep(40);
    expect(manager.getRunningComponentNames()).toEqual(['late']);
    topStart.reject(new Error('late failure'));
    await starting;
    await waitFor(() => !manager.isComponentRunning('late'));
    expect(manager.getRunningComponentNames()).toEqual([]);
  } finally {
    topStart.resolve();
    await end();
    await logger.close();
  }
});

for (const request of ['startComponent', 'startAllComponents'] as const) {
  test(`a late start kept by ${request}() is not stopped by a follow-up shutdown already pending`, async () => {
    const { manager, dependent, dependentStart, starting, end } =
      await leaveLateStartUp();
    const dependentStop = deferred();
    try {
      dependentStart.resolve();
      expect((await starting).success).toBe(true);
      dependent.stop = () => dependentStop.promise;
      Object.assign(dependent, { onShutdownForce: fail });
      setTimeoutOf(dependent, 'shutdownGracefulTimeoutMS', 20);
      expect((await manager.stopAllComponents()).code).toBe('partial_state');
      if (request === 'startComponent') {
        await manager.startComponent('late');
      } else {
        expect(
          (await manager.startAllComponents({ ignoreStalledComponents: true }))
            .success,
        ).toBe(true);
      }
      dependentStop.resolve();
      await waitFor(() => manager.getStalledComponentNames().length === 0);
      await sleep(40);
      expect(manager.getStalledComponentNames()).toEqual([]);
      expect(manager.isComponentRunning('late')).toBe(true);
    } finally {
      dependentStop.resolve();
      await end();
    }
  });
}

test('a leftover is stopped once the component already down between it and a running one is unregistered', async () => {
  const { logger } = setup();
  const middle = new Plain(logger, 'middle', ['late']);
  const top = new Plain(logger, 'top', ['middle']);
  const { manager, end } = await leaveLateStartUnderChain(top, middle);
  try {
    expect((await manager.startComponent('top')).success).toBe(true);
    reportUnexpectedStop(middle);
    await sleep(40);
    expect(manager.isComponentRunning('late')).toBe(true);
    expect((await manager.unregisterComponent('middle')).success).toBe(true);
    await waitFor(() => !manager.isComponentRunning('late'));
    expect(manager.getRunningComponentNames()).toEqual(['top']);
  } finally {
    await end();
    await logger.close();
  }
});

// `a` and `b` left up by a rollback for `worker`, whose start is still pending.
async function leaveRollbackUp() {
  const { logger, manager } = setup();
  const worker = new Plain(logger, 'worker', ['a', 'b']);
  const workerStart = deferred();
  workerStart.promise.catch(() => {});
  worker.start = () => workerStart.promise;
  for (const component of [
    new Plain(logger, 'a'),
    new Plain(logger, 'b'),
    worker,
  ]) {
    await manager.registerComponent(component);
  }
  await failStartupBeside(logger, manager, ['worker']);
  const { release } = claimReports();
  expect((await manager.startAllComponents()).success).toBe(false);
  return {
    manager,
    workerStart,
    end: async (): Promise<void> => {
      workerStart.resolve();
      await manager.stopAllComponents();
      release();
      await logger.close();
    },
  };
}

test('keeping one rollback leftover leaves the others to be stopped', async () => {
  const { manager, workerStart, end } = await leaveRollbackUp();
  try {
    expect((await manager.startComponent('a')).code).toBe(
      'component_already_running',
    );
    workerStart.reject(new Error('late failure'));
    await waitFor(() => !manager.isComponentRunning('b'));
    await sleep(20);
    expect(manager.getRunningComponentNames()).toEqual(['a']);
  } finally {
    await end();
  }
});

test('startComponent() on a rollback leftover a shutdown took over cancels its follow-up', async () => {
  const { manager, workerStart, end } = await leaveRollbackUp();
  try {
    expect((await manager.stopAllComponents({ timeoutMS: 20 })).code).toBe(
      'shutdown_timeout',
    );
    // At once, before the manager has dropped the mark the shutdown voided.
    await manager.startComponent('a');
    workerStart.reject(new Error('late failure'));
    await sleep(40);
    expect(manager.isComponentRunning('a')).toBe(true);
  } finally {
    await end();
  }
});

test('startComponent() on an ordinary running component cancels a pending follow-up shutdown', async () => {
  const { logger, manager } = setup();
  const base = new Plain(logger, 'base');
  const user = new Plain(logger, 'user', ['base']);
  const userStop = deferred();
  user.stop = () => userStop.promise;
  Object.assign(user, { onShutdownForce: fail });
  setTimeoutOf(user, 'shutdownGracefulTimeoutMS', 20);
  await manager.registerComponent(base);
  await manager.registerComponent(user);
  const { release } = claimReports();
  try {
    expect((await manager.startAllComponents()).success).toBe(true);
    expect((await manager.stopAllComponents()).code).toBe('partial_state');
    expect((await manager.startComponent('base')).code).toBe(
      'component_already_running',
    );
    userStop.resolve();
    await waitFor(() => manager.getStalledComponentNames().length === 0);
    await sleep(40);
    expect(manager.getRunningComponentNames()).toEqual(['base']);
  } finally {
    userStop.resolve();
    await manager.stopAllComponents();
    release();
    await logger.close();
  }
});

test('a startAllComponents() that finds everything running cancels a pending follow-up shutdown', async () => {
  const { logger, manager } = setup();
  const base = new Plain(logger, 'base');
  const user = new Plain(logger, 'user', ['base']);
  const userStop = deferred();
  user.stop = () => userStop.promise;
  Object.assign(user, { onShutdownForce: fail });
  setTimeoutOf(user, 'shutdownGracefulTimeoutMS', 20);
  await manager.registerComponent(base);
  await manager.registerComponent(user);
  const { release } = claimReports();
  try {
    expect((await manager.startAllComponents()).success).toBe(true);
    expect((await manager.stopAllComponents()).code).toBe('partial_state');
    expect(
      (await manager.startAllComponents({ ignoreStalledComponents: true }))
        .success,
    ).toBe(true);
    userStop.resolve();
    await waitFor(() => manager.getStalledComponentNames().length === 0);
    await sleep(40);
    expect(manager.getRunningComponentNames()).toEqual(['base']);
  } finally {
    userStop.resolve();
    await manager.stopAllComponents();
    release();
    await logger.close();
  }
});

test('a leftover stays up while its dependent is between the two phases of a restart', async () => {
  const { manager, dependentStart, starting, end } = await leaveLateStartUp();
  const startComponent = manager.startComponent.bind(manager);
  try {
    dependentStart.resolve();
    expect((await starting).success).toBe(true);
    // An override that awaits before it hands the restart's start on.
    manager.startComponent = async (name, options) => {
      await sleep(30);
      return await startComponent(name, options);
    };
    expect((await manager.restartComponent('dependent')).success).toBe(true);
    manager.startComponent = startComponent;
    expect(manager.getRunningComponentNames().sort()).toEqual([
      'dependent',
      'late',
    ]);
    await manager.stopComponent('dependent');
    await waitFor(() => !manager.isComponentRunning('late'));
    expect(manager.getRunningComponentNames()).toEqual([]);
  } finally {
    manager.startComponent = startComponent;
    await end();
  }
});

test('a leftover is stopped once a restart of its dependent ends without starting it', async () => {
  const { manager, dependentStart, starting, end } = await leaveLateStartUp();
  const startComponent = manager.startComponent.bind(manager);
  try {
    dependentStart.resolve();
    expect((await starting).success).toBe(true);
    manager.startComponent = async () => {
      await sleep(30);
      return { success: false, componentName: 'dependent', reason: 'refused' };
    };
    expect((await manager.restartComponent('dependent')).code).toBe(
      'restart_start_failed',
    );
    await waitFor(() => !manager.isComponentRunning('late'));
    expect(manager.getRunningComponentNames()).toEqual([]);
  } finally {
    manager.startComponent = startComponent;
    await end();
  }
});

for (const request of ['startComponent', 'startAllComponents'] as const) {
  for (const hasDependent of [false, true]) {
    test(`${request}() does not report a start interrupted by a shutdown as up before its automatic stop (dependent: ${hasDependent})`, async () => {
      const { logger, manager } = setup();
      const late = new Plain(logger, 'late');
      const dependent = new Plain(logger, 'dependent', ['late']);
      const lateStart = deferred();
      const cameUp = deferred();
      late.start = () => lateStart.promise;
      await manager.registerComponent(late);
      if (hasDependent) {
        await manager.registerComponent(dependent);
      }
      const { release } = claimReports();
      try {
        const starting = manager.startComponent('late');
        expect((await manager.stopAllComponents({ timeoutMS: 20 })).code).toBe(
          'shutdown_timeout',
        );
        if (hasDependent) {
          await manager.startComponent('dependent', {
            allowNonRunningDependencies: true,
          });
        }
        manager.on('component:started', () => cameUp.resolve());
        lateStart.resolve();
        await cameUp.promise;
        if (request === 'startComponent') {
          expect((await manager.startComponent('late')).code).toBe(
            'component_already_stopping',
          );
        } else {
          const result = await manager.startAllComponents();
          expect(result.code).toBe('partial_state');
          expect(result.reason).toBe('Components are still stopping: late');
          expect(result.startedComponents).not.toContain('late');
        }
        await starting;
        expect(manager.isComponentRunning('late')).toBe(hasDependent);
        if (hasDependent) {
          // Left up for its dependent, it can be asked for again, and is kept.
          expect((await manager.startAllComponents()).success).toBe(true);
          await manager.stopComponent('dependent');
          await sleep(40);
          expect(manager.isComponentRunning('late')).toBe(true);
        }
      } finally {
        lateStart.resolve();
        await manager.stopAllComponents();
        release();
        await logger.close();
      }
    });
  }
}

// A component up only until the manager stops it again: a start that finished after a
// shutdown gave up on it, or one whose signals could not be attached.
for (const cause of ['shutdown', 'signals'] as const) {
  for (const call of [
    'startComponent',
    'startAllComponents',
    'restartComponent',
    'sendMessageToComponent',
    'broadcastMessage',
    'getValue',
    'checkComponentHealth',
    'checkAllHealth',
  ] as const) {
    // For `signals`, the asynchronous calls check the component only once its stop has
    // begun, so there `getValue()`, the two starts and the restart are what test the time before it.
    test(`a started listener's ${call}() does not reach a component about to be stopped (${cause})`, async () => {
      const { logger, manager } = setup({
        attachSignalsOnStart: cause === 'signals',
      });
      const component = new Plain(logger, 'component');
      const start = deferred();
      let entries = 0;
      const enter = (): void => {
        entries++;
      };
      component.start = () => start.promise;
      Object.assign(component, {
        onMessage: enter,
        healthCheck: () => {
          enter();
          return true;
        },
        getValue: () => {
          enter();
          return { found: true, value: 1 };
        },
      });
      if (cause === 'signals') {
        manager.attachSignals = fail;
      }
      await manager.registerComponent(component);
      const { release } = claimReports();
      let answer: unknown;
      manager.on('component:started', () => {
        answer = {
          startComponent: () => manager.startComponent('component'),
          startAllComponents: () => manager.startAllComponents(),
          restartComponent: () => manager.restartComponent('component'),
          sendMessageToComponent: () =>
            manager.sendMessageToComponent('component', 'hello'),
          broadcastMessage: () => manager.broadcastMessage('hello'),
          getValue: () => manager.getValue('component', 'key'),
          checkComponentHealth: () => manager.checkComponentHealth('component'),
          checkAllHealth: () => manager.checkAllHealth(),
        }[call]();
      });
      try {
        const starting = manager.startComponent('component');
        if (cause === 'shutdown') {
          await manager.stopAllComponents({ timeoutMS: 20 });
        }
        start.resolve();
        expect((await starting).code).toBe(
          cause === 'signals' ? 'signal_attach_failed' : 'shutdown_in_progress',
        );
        const result = (await answer) as { code?: string } | undefined;
        expect(entries).toBe(0);
        const code = {
          startComponent: 'component_already_stopping',
          startAllComponents: 'partial_state',
          restartComponent: 'component_already_stopping',
          sendMessageToComponent: 'stopped',
          getValue: 'stopped',
          checkComponentHealth: 'stopped',
          broadcastMessage: undefined,
          checkAllHealth: undefined,
        }[call];
        if (code !== undefined) {
          expect(result?.code).toBe(code);
        }
        expect(manager.isComponentRunning('component')).toBe(false);
      } finally {
        start.resolve();
        await manager.stopAllComponents();
        release();
        await logger.close();
      }
    });
  }
}

for (const passes of [1, 2]) {
  test(`a late start left up keeps its timeout error however many shutdowns ask it to stop (${passes})`, async () => {
    const { logger, manager } = setup();
    const late = new Plain(logger, 'late');
    const user = new Plain(logger, 'user', ['late']);
    const lateStart = deferred();
    const userStart = deferred();
    const lateStop = deferred();
    let didStart = false;
    let stopCalls = 0;
    late.start = () => {
      if (didStart) {
        return lateStart.promise;
      }
      didStart = true;
      return Promise.resolve();
    };
    late.stop = () => {
      stopCalls++;
      return lateStop.promise;
    };
    user.start = () => userStart.promise;
    setTimeoutOf(late, 'startupTimeoutMS', 20);
    await manager.registerComponent(late);
    await manager.registerComponent(user);
    try {
      await manager.startComponent('late');
      const userStarting = manager.startComponent('user');
      (
        late as unknown as { reportUnexpectedStop: () => boolean }
      ).reportUnexpectedStop();
      expect((await manager.startComponent('late')).code).toBe(
        'component_startup_timeout',
      );
      lateStart.resolve();
      await waitFor(() => manager.isComponentRunning('late'));
      userStart.resolve();
      expect((await userStarting).success).toBe(true);
      for (let pass = 0; pass < passes; pass++) {
        expect(
          (await manager.stopAllComponents({ timeoutMS: testMS(30) })).code,
        ).toBe('shutdown_timeout');
      }
      lateStop.resolve();
      await waitFor(
        () => manager.getComponentStatus('late')?.state !== 'stopping',
      );
      const status = manager.getComponentStatus('late');
      expect(stopCalls).toBe(1);
      expect(status?.state).toBe('starting-timed-out');
      expect(status?.lastError?.name).toBe('ComponentStartTimeoutError');
    } finally {
      lateStart.resolve();
      userStart.resolve();
      lateStop.resolve();
      await manager.stopAllComponents();
      await logger.close();
    }
  });
}

for (const cause of ['shutdown', 'signals'] as const) {
  test(`a dependent does not start on a component about to be stopped (${cause})`, async () => {
    const { logger, manager } = setup({
      attachSignalsOnStart: cause === 'signals',
    });
    const base = new Plain(logger, 'base');
    const user = new Plain(logger, 'user', ['base']);
    const baseStart = deferred();
    let userStarts = 0;
    base.start = () => baseStart.promise;
    user.start = () => {
      userStarts++;
      return Promise.resolve();
    };
    if (cause === 'signals') {
      manager.attachSignals = fail;
    }
    await manager.registerComponent(base);
    await manager.registerComponent(user);
    const { release } = claimReports();
    let userStart: Promise<{ code?: string }> | undefined;
    manager.once('component:started', () => {
      userStart = manager.startComponent('user');
    });
    try {
      const starting = manager.startComponent('base');
      if (cause === 'shutdown') {
        await manager.stopAllComponents({ timeoutMS: 20 });
      }
      baseStart.resolve();
      await starting;
      expect((await userStart)?.code).toBe('dependency_not_running');
      expect(userStarts).toBe(0);
      expect(manager.getRunningComponentNames()).toEqual([]);
    } finally {
      baseStart.resolve();
      await manager.stopAllComponents();
      release();
      await logger.close();
    }
  });
}

test('a component left up after its signals failed to attach can be reached again', async () => {
  const { logger, manager } = setup({ attachSignalsOnStart: true });
  const base = new Plain(logger, 'base');
  const user = new Plain(logger, 'user', ['base']);
  Object.assign(base, { getValue: () => ({ found: true, value: 1 }) });
  let attaches = 0;
  manager.attachSignals = () => {
    if (attaches++ === 0) {
      fail();
    }
  };
  await manager.registerComponent(base);
  await manager.registerComponent(user);
  const { release } = claimReports();
  let userStart: Promise<unknown> | undefined;
  manager.once('component:started', () => {
    userStart = manager.startComponent('user', {
      allowNonRunningDependencies: true,
    });
  });
  try {
    expect((await manager.startComponent('base')).code).toBe(
      'signal_attach_failed',
    );
    await userStart;
    expect(manager.getRunningComponentNames().sort()).toEqual(['base', 'user']);
    expect(manager.getValue('base', 'key').code).toBe('found');
    expect((await manager.startAllComponents()).success).toBe(true);
  } finally {
    await manager.stopAllComponents();
    manager.detachSignals();
    release();
    await logger.close();
  }
});

for (const shutdownWarningTimeoutMS of [0, 50]) {
  test(`a component left up for a dependent as a shutdown begins is warned before it is stopped (timeout: ${shutdownWarningTimeoutMS})`, async () => {
    const { logger, manager } = setup({
      attachSignalsOnStart: true,
      shutdownWarningTimeoutMS,
    });
    const base = new Plain(logger, 'base');
    const user = new Plain(logger, 'user', ['base']);
    const calls: string[] = [];
    Object.assign(base, {
      onShutdownWarning: () => {
        calls.push('warned');
      },
    });
    base.stop = () => {
      calls.push('stopped');
      return Promise.resolve();
    };
    user.stop = () => {
      calls.push('user stopped');
      return Promise.resolve();
    };
    user.start = () => sleep(20);
    manager.attachSignals = fail;
    await manager.registerComponent(base);
    await manager.registerComponent(user);
    const { release } = claimReports();
    let userStart: Promise<unknown> | undefined;
    let shutdown: Promise<{ success: boolean }> | undefined;
    manager.once('component:started', () => {
      userStart = manager.startComponent('user', {
        allowNonRunningDependencies: true,
      });
      shutdown = manager.stopAllComponents();
    });
    try {
      expect((await manager.startComponent('base')).code).toBe(
        'signal_attach_failed',
      );
      await userStart;
      expect((await shutdown)?.success).toBe(true);
      expect(calls).toEqual(['user stopped', 'warned', 'stopped']);
      expect(manager.getRunningComponentNames()).toEqual([]);
    } finally {
      await manager.stopAllComponents();
      release();
      await logger.close();
    }
  });
}

test('signals are attached and announced before a started listener runs', async () => {
  const { logger, manager } = setup({ attachSignalsOnStart: true });
  const events: string[] = [];
  manager.on('component:started', () => {
    events.push(`started, attached: ${manager.getSignalStatus().isAttached}`);
  });
  manager.on('lifecycle-manager:signals-attached', () => {
    events.push('signals-attached');
  });
  await manager.registerComponent(new Plain(logger, 'component'));
  try {
    expect((await manager.startComponent('component')).success).toBe(true);
    expect(events).toEqual(['signals-attached', 'started, attached: true']);
  } finally {
    await manager.stopAllComponents();
    manager.detachSignals();
    await logger.close();
  }
});

test('a rollback leaves up a late start held by a stall from before the startup', async () => {
  const { logger, manager } = setup();
  const late = new Plain(logger, 'late');
  const stalled = new Plain(logger, 'stalled', ['late']);
  const broken = new Plain(logger, 'broken');
  const stalledStop = deferred();
  const lateStart = deferred();
  stalled.stop = () => stalledStop.promise;
  Object.assign(stalled, { onShutdownForce: fail });
  setTimeoutOf(stalled, 'shutdownGracefulTimeoutMS', 20);
  late.start = () => lateStart.promise;
  setTimeoutOf(late, 'startupTimeoutMS', 10);
  Object.defineProperty(late, 'optional', { value: true });
  broken.start = async (): Promise<void> => {
    lateStart.resolve();
    await waitFor(() => manager.isComponentRunning('late'));
    await sleep(10);
    fail();
  };
  const { release } = claimReports();
  try {
    for (const component of [late, stalled, broken]) {
      await manager.registerComponent(component);
    }
    await manager.startComponent('stalled', {
      allowNonRunningDependencies: true,
    });
    await manager.stopComponent('stalled');
    expect(
      (await manager.startAllComponents({ ignoreStalledComponents: true }))
        .code,
    ).toBe('required_component_failed');
    expect(manager.getStalledComponentNames()).toEqual(['stalled']);
    expect(manager.isComponentRunning('late')).toBe(true);
    stalledStop.resolve();
    await waitFor(() => !manager.isComponentRunning('late'));
    expect(manager.getRunningComponentNames()).toEqual([]);
  } finally {
    stalledStop.resolve();
    lateStart.resolve();
    await manager.stopAllComponents();
    release();
    await logger.close();
  }
});

test('a rollback stops a component whose signal attach failed despite a stall from before the startup', async () => {
  const { logger, manager } = setup({ attachSignalsOnStart: true });
  const base = new Plain(logger, 'base');
  const stalled = new Plain(logger, 'stalled', ['base']);
  const stalledStop = deferred();
  stalled.stop = () => stalledStop.promise;
  Object.assign(stalled, { onShutdownForce: fail });
  setTimeoutOf(stalled, 'shutdownGracefulTimeoutMS', 20);
  manager.attachSignals = () => {};
  await manager.registerComponent(base);
  await manager.registerComponent(stalled);
  const { release } = claimReports();
  try {
    await manager.startComponent('stalled', {
      allowNonRunningDependencies: true,
    });
    await manager.stopComponent('stalled');
    manager.attachSignals = fail;
    const result = await manager.startAllComponents({
      ignoreStalledComponents: true,
    });
    expect(result.code).toBe('signal_attach_failed');
    expect(result.startedComponents).toEqual([]);
    expect(manager.isComponentRunning('base')).toBe(false);
    expect(manager.getStalledComponentNames()).toEqual(['stalled']);
  } finally {
    stalledStop.resolve();
    await manager.stopAllComponents();
    release();
    await logger.close();
  }
});

test('a late start a rollback also left up still waits for a stall from before the startup', async () => {
  const { logger, manager } = setup();
  const late = new Plain(logger, 'late');
  const stalled = new Plain(logger, 'stalled', ['late']);
  const worker = new Plain(logger, 'worker');
  const stalledStop = deferred();
  const lateStart = deferred();
  const workerStart = deferred();
  workerStart.promise.catch(() => {});
  stalled.stop = () => stalledStop.promise;
  Object.assign(stalled, { onShutdownForce: fail });
  setTimeoutOf(stalled, 'shutdownGracefulTimeoutMS', 20);
  const { release } = claimReports();
  try {
    for (const component of [late, stalled]) {
      await manager.registerComponent(component);
      await manager.startComponent(component.getName());
    }
    await manager.stopComponent('stalled');
    expect(
      (
        await manager.stopComponent('late', {
          allowStopWithRunningDependents: true,
        })
      ).success,
    ).toBe(true);
    late.start = () => lateStart.promise;
    setTimeoutOf(late, 'startupTimeoutMS', 10);
    Object.defineProperty(late, 'optional', { value: true });
    // Gained once the startup has fixed its order, so it is not skipped.
    let dependencies: string[] = [];
    worker.getDependencies = () => dependencies;
    worker.start = () => {
      dependencies = ['late'];
      lateStart.resolve();
      return workerStart.promise;
    };
    setTimeoutOf(worker, 'startupTimeoutMS', 40);
    await manager.registerComponent(worker);
    expect(
      (await manager.startAllComponents({ ignoreStalledComponents: true }))
        .code,
    ).toBe('required_component_failed');
    expect(manager.isComponentRunning('late')).toBe(true);
    workerStart.reject(new Error('late failure'));
    await sleep(40);
    // `stalled` may still be using it: its stop is still running.
    expect(manager.isComponentRunning('late')).toBe(true);
    stalledStop.resolve();
    await waitFor(() => !manager.isComponentRunning('late'));
    expect(manager.getRunningComponentNames()).toEqual([]);
  } finally {
    stalledStop.resolve();
    lateStart.resolve();
    workerStart.resolve();
    await manager.stopAllComponents();
    release();
    await logger.close();
  }
});

test('a late start left up ends as its cleanup leaves it when a shutdown stops it', async () => {
  const { manager, dependentStart, starting, end } = await leaveLateStartUp();
  try {
    dependentStart.resolve();
    expect((await starting).success).toBe(true);
    expect((await manager.stopAllComponents()).success).toBe(true);
    const status = manager.getComponentStatus('late');
    expect(status?.state).toBe('starting-timed-out');
    expect(status?.lastError?.name).toBe('ComponentStartTimeoutError');
    expect(manager.getComponentStatus('dependent')?.state).toBe('stopped');
  } finally {
    await end();
  }
});

test('a late start left up ends as its cleanup leaves it when a rollback stops it', async () => {
  const { logger, manager } = setup();
  const late = new Plain(logger, 'late');
  const dependent = new Plain(logger, 'dependent');
  const broken = new Plain(logger, 'broken');
  const lateStart = deferred();
  late.start = () => lateStart.promise;
  setTimeoutOf(late, 'startupTimeoutMS', 10);
  Object.defineProperty(late, 'optional', { value: true });
  // Gained once the startup has fixed its order, so it is not skipped.
  let dependencies: string[] = [];
  dependent.getDependencies = () => dependencies;
  broken.start = async (): Promise<void> => {
    dependencies = ['late'];
    lateStart.resolve();
    await waitFor(() => manager.isComponentRunning('late'));
    await sleep(10);
    fail();
  };
  for (const component of [late, dependent, broken]) {
    await manager.registerComponent(component);
  }
  const { release } = claimReports();
  try {
    expect((await manager.startAllComponents()).code).toBe(
      'required_component_failed',
    );
    const status = manager.getComponentStatus('late');
    // As a failed optional start is recorded.
    expect(status?.state).toBe('failed');
    expect(status?.lastError?.name).toBe('ComponentStartTimeoutError');
    expect(manager.getRunningComponentNames()).toEqual([]);
  } finally {
    lateStart.resolve();
    await manager.stopAllComponents();
    release();
    await logger.close();
  }
});

test('a late start the caller keeps no longer reports the timeout it came up after', async () => {
  const { manager, end } = await leaveLateStartUp();
  try {
    expect(manager.getComponentStatus('late')?.lastError).not.toBeNull();
    await manager.startComponent('late');
    const status = manager.getComponentStatus('late');
    expect(status?.state).toBe('running');
    expect(status?.lastError).toBeNull();
  } finally {
    await end();
  }
});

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
  app.stop = () => appStop.promise;
  side.stop = () => {
    sideStopEntered.resolve();
    return sideStop.promise;
  };
  for (const component of [side, db, app, worker]) {
    await manager.registerComponent(component);
  }
  await failStartupBeside(logger, manager, ['worker']);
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
  const workerStart = deferred();
  workerStart.promise.catch(() => {});
  worker.stop = fail;
  Object.assign(worker, { onShutdownForce: fail });
  const { release } = claimReports();
  try {
    for (const component of [db, worker]) {
      await manager.registerComponent(component);
      await manager.startComponent(component.getName());
    }
    await manager.stopComponent('worker');
    worker.start = () => workerStart.promise;
    expect(
      (
        await manager.stopComponent('db', {
          allowStopWithRunningDependents: true,
        })
      ).success,
    ).toBe(true);
    await failStartupBeside(logger, manager, ['worker'], {
      forceStalled: true,
    });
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
    await manager.stopAllComponents({ keepStuckDependencies: false });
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
  }
  for (const component of [db, worker, idle]) {
    await manager.registerComponent(component);
  }
  await failStartupBeside(logger, manager, ['worker', 'idle']);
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

test('what a rollback kept up for a stall by the shutdown setting stays up after it', async () => {
  const { logger, manager } = setup({
    startupOptions: { keepStuckDependencies: false },
  });
  const bad = new Plain(logger, 'bad', ['app']);
  bad.start = () => Promise.reject(new Error('bad config'));
  await manager.registerComponent(new Plain(logger, 'db'));
  await manager.registerComponent(new Stalls(logger, 'app', ['db']));
  await manager.registerComponent(bad);
  try {
    expect((await manager.startAllComponents()).success).toBe(false);
    expect(manager.getComponentStatus('app')?.state).toBe('stalled');
    await sleep(30);
    expect(manager.getRunningComponentNames()).toEqual(['db']);
  } finally {
    await manager.stopAllComponents({ keepStuckDependencies: false });
    await logger.close();
  }
});

test('a rollback leaves up a late start held by an older stall whatever the setting of its startup', async () => {
  const { logger, manager } = setup({
    shutdownOptions: { keepStuckDependencies: false },
  });
  const opening = deferred();
  const db = new Plain(logger, 'db');
  db.isOptional = () => true;
  db.start = () => opening.promise;
  setTimeoutOf(db, 'startupTimeoutMS', 20);
  const bad = new Plain(logger, 'bad');
  bad.start = async () => {
    opening.resolve();
    await waitFor(() => manager.isComponentRunning('db'));
    await sleep(10);
    fail();
  };
  await manager.registerComponent(db);
  await manager.registerComponent(new Stalls(logger, 'app', ['db']));
  await manager.registerComponent(bad);
  try {
    await manager.startComponent('app', { allowNonRunningDependencies: true });
    await manager.stopAllComponents({ keepStuckDependencies: true });
    expect(manager.getStalledComponentNames()).toEqual(['app']);
    const startup = await manager.startAllComponents({
      ignoreStalledComponents: true,
      keepStuckDependencies: false,
    });
    expect(startup.code).toBe('required_component_failed');
    await sleep(30);
    expect(manager.getRunningComponentNames()).toEqual(['db']);
  } finally {
    await manager.stopAllComponents({ keepStuckDependencies: false });
    await logger.close();
  }
});

test('a rollback leftover does not keep an unrelated stall, or the error it failed with, in memory', async () => {
  // `setup()`'s sink keeps every log line, with the errors in it.
  const logger = new Logger({
    sinks: [{ write: () => {} }],
    callProcessExit: false,
  });
  const manager = new LifecycleManager({ logger });
  let stopError: WeakRef<Error> | undefined;
  // Apart, so no frame of this test holds the component or its error.
  const failStartupBesideStall = async (): Promise<void> => {
    const old = new Stalls(logger, 'old');
    old.onShutdownForce = () => {
      const error = new Error('force failed');
      stopError = new WeakRef(error);
      throw error;
    };
    await manager.registerComponent(old);
    await manager.startComponent('old');
    await manager.stopComponent('old');
    expect(manager.getStalledComponentNames()).toEqual(['old']);
    const bad = new Plain(logger, 'bad', ['app']);
    bad.start = () => Promise.reject(new Error('bad config'));
    await manager.registerComponent(new Plain(logger, 'db'));
    await manager.registerComponent(new Stalls(logger, 'app', ['db']));
    await manager.registerComponent(bad);
    await manager.startAllComponents({ ignoreStalledComponents: true });
    const removed = await manager.unregisterComponent('old', {
      stopIfRunning: false,
    });
    expect(removed.success).toBe(true);
  };
  try {
    await failStartupBesideStall();
    expect(manager.getRunningComponentNames()).toEqual(['db']);
    for (
      let tries = 0;
      stopError?.deref() !== undefined && tries < 50;
      tries++
    ) {
      await sleep(10);
      Bun.gc(true);
    }
    expect(stopError).toBeDefined();
    expect(stopError?.deref() === undefined).toBe(true);
    expect(manager.getRunningComponentNames()).toEqual(['db']);
  } finally {
    await manager.stopAllComponents({ keepStuckDependencies: false });
    await logger.close();
  }
});

test('a stall does not hold a rollback leftover when the shutdown setting is to stop such dependencies', async () => {
  const { logger, manager } = setup({
    shutdownOptions: { keepStuckDependencies: false },
  });
  const gate = deferred();
  const pending = new Plain(logger, 'pending', ['db']);
  pending.start = () => gate.promise;
  const bad = new Plain(logger, 'bad', ['app']);
  bad.start = () => {
    void manager.startComponent('pending', { allowDuringBulkStartup: true });
    return Promise.reject(new Error('bad config'));
  };
  await manager.registerComponent(new Plain(logger, 'db'));
  await manager.registerComponent(new Stalls(logger, 'app', ['db']));
  await manager.registerComponent(bad);
  await manager.registerComponent(pending);
  try {
    expect((await manager.startAllComponents()).success).toBe(false);
    expect(manager.getComponentStatus('app')?.state).toBe('stalled');
    // Held by the pending start, not by the stall.
    expect(manager.isComponentRunning('db')).toBe(true);
    gate.reject(new Error('gave up'));
    await waitFor(() => !manager.isComponentRunning('db'));
    expect(manager.isComponentRunning('db')).toBe(false);
  } finally {
    await manager.stopAllComponents();
    await logger.close();
  }
});

for (const hasRejectedBefore of [true, false]) {
  test(`a component stalled before a failed startup keeps to the shutdown setting (its forced start ended before: ${hasRejectedBefore})`, async () => {
    const { logger, manager } = setup();
    const retry = deferred();
    retry.promise.catch(() => {});
    const opening = deferred();
    const bad = new Plain(logger, 'bad');
    bad.start = () => Promise.reject(new Error('bad config'));
    const db = new Plain(logger, 'db');
    db.isOptional = () => true;
    db.start = () => opening.promise;
    setTimeoutOf(db, 'startupTimeoutMS', 20);
    const app = new Stalls(logger, 'app', ['db']);
    let starts = 0;
    app.start = () => (++starts > 1 ? retry.promise : Promise.resolve());
    setTimeoutOf(app, 'startupTimeoutMS', 20);
    await manager.registerComponent(bad);
    await manager.registerComponent(db);
    await manager.registerComponent(app);
    try {
      expect((await manager.startComponent('app')).success).toBe(true);
      expect((await manager.stopComponent('app')).success).toBe(false);
      await manager.startComponent('app', { forceStalled: true });
      const rejectRetry = async (): Promise<void> => {
        retry.reject(new Error('forced start failed'));
        await sleep(10);
      };
      if (hasRejectedBefore) {
        await rejectRetry();
      }
      const startup = await manager.startAllComponents({
        ignoreStalledComponents: true,
        keepStuckDependencies: false,
      });
      expect(startup.code).toBe('required_component_failed');
      if (!hasRejectedBefore) {
        await rejectRetry();
      }
      expect(manager.getStalledComponentNames()).toEqual(['app']);
      expect((await manager.startComponent('db')).success).toBe(false);
      opening.resolve();
      await sleep(40);
      expect(manager.getRunningComponentNames()).toEqual(['db']);
    } finally {
      await manager.stopAllComponents({ keepStuckDependencies: false });
      await logger.close();
    }
  });
}

test('what a rollback kept up for the hung forced start of an older stall stays up until that start ends', async () => {
  const { logger, manager } = setup({
    startupOptions: { keepStuckDependencies: true },
    shutdownOptions: { keepStuckDependencies: false },
  });
  const retry = deferred();
  retry.promise.catch(() => {});
  const bad = new Plain(logger, 'bad', ['db']);
  bad.start = () => Promise.reject(new Error('bad config'));
  const app = new Stalls(logger, 'app', ['db']);
  let starts = 0;
  app.start = () => (++starts > 1 ? retry.promise : Promise.resolve());
  setTimeoutOf(app, 'startupTimeoutMS', 20);
  await manager.registerComponent(new Plain(logger, 'db'));
  await manager.registerComponent(app);
  await manager.registerComponent(bad);
  try {
    await manager.startComponent('app', { allowNonRunningDependencies: true });
    expect((await manager.stopComponent('app')).success).toBe(false);
    await manager.startComponent('app', {
      allowNonRunningDependencies: true,
      forceStalled: true,
    });
    const startup = await manager.startAllComponents({
      ignoreStalledComponents: true,
    });
    expect(startup.code).toBe('required_component_failed');
    expect(startup.startedComponents).toEqual(['db']);
    await sleep(40);
    expect(manager.getRunningComponentNames()).toEqual(['db']);

    // Only the older stall is left then, and it does not hold the rollback's leftovers.
    retry.reject(new Error('forced start failed'));
    await waitFor(() => !manager.isComponentRunning('db'));
    expect(manager.isComponentRunning('db')).toBe(false);
  } finally {
    await manager.stopAllComponents();
    await logger.close();
  }
});

for (const source of ['shutdown', 'shutdown it stalled after'] as const) {
  test(`a stall keeps the setting of the ${source} when a forced start of it fails`, async () => {
    const { logger, manager } = setup({
      shutdownOptions: { keepStuckDependencies: false },
    });
    const opening = deferred();
    const db = new Plain(logger, 'db');
    db.isOptional = () => true;
    let dbStarts = 0;
    db.start = () => (++dbStarts > 1 ? opening.promise : Promise.resolve());
    setTimeoutOf(db, 'startupTimeoutMS', 20);
    const app = new Stalls(logger, 'app', ['db']);
    const stopping = deferred();
    stopping.promise.catch(() => {});
    const isLate = source === 'shutdown it stalled after';
    if (isLate) {
      app.stop = () => stopping.promise;
    }
    let hasFollowUpCompleted = false;
    manager.on('lifecycle-manager:shutdown-completed', (data: unknown) => {
      hasFollowUpCompleted ||= (data as { isFollowUp: boolean }).isFollowUp;
    });
    await manager.registerComponent(db);
    await manager.registerComponent(app);
    try {
      expect((await manager.startAllComponents()).success).toBe(true);
      const result = await manager.stopAllComponents({
        keepStuckDependencies: true,
        ...(isLate ? { timeoutMS: testMS(20) } : {}),
      });
      expect(result.success).toBe(false);
      stopping.reject(new Error('stop failed'));
      await waitFor(() => manager.getStalledComponentNames().length > 0);
      if (isLate) {
        // The late stall sets off a follow-up shutdown, which refuses starts until it ends.
        await waitFor(() => hasFollowUpCompleted);
        expect(hasFollowUpCompleted).toBe(true);
      }
      expect(manager.getStalledComponentNames()).toEqual(['app']);
      await manager.stopComponent('db', {
        allowStopWithRunningDependents: true,
      });
      app.start = () => Promise.reject(new Error('still broken'));
      const forced = await manager.startComponent('app', {
        forceStalled: true,
        allowNonRunningDependencies: true,
      });
      expect(forced.code).toBe('error');
      expect(manager.getStalledComponentNames()).toEqual(['app']);
      await manager.startComponent('db');
      opening.resolve();
      await sleep(40);
      expect(dbStarts).toBe(2);
      expect(manager.getRunningComponentNames()).toEqual(['db']);
    } finally {
      await manager.stopAllComponents({ keepStuckDependencies: false });
      await logger.close();
    }
  });
}

for (const turns of [0, 1, 2, 3, 5, 10]) {
  test(`an optional component left up for a stalled dependent ends as failed when its start() settles ${turns} turns after its timeout`, async () => {
    const { logger, manager } = setup();
    const late = new Plain(logger, 'late');
    Object.defineProperty(late, 'optional', { value: true });
    setTimeoutOf(late, 'startupTimeoutMS', 10);
    late.start = (signal: AbortSignal) =>
      new Promise<void>((resolve) => {
        signal.addEventListener('abort', () => {
          let left = turns;
          const step = (): void => {
            if (left-- === 0) {
              resolve();
            } else {
              queueMicrotask(step);
            }
          };
          step();
        });
      });
    const dependent = new Plain(logger, 'dependent', ['late']);
    let isBroken = true;
    const stop = () =>
      isBroken ? Promise.reject(new Error('stop failed')) : Promise.resolve();
    dependent.stop = stop;
    Object.assign(dependent, { onShutdownForce: stop });
    await manager.registerComponent(late);
    await manager.registerComponent(dependent);
    try {
      await manager.startComponent('dependent', {
        allowNonRunningDependencies: true,
      });
      await manager.stopComponent('dependent');
      const startup = await manager.startAllComponents({
        ignoreStalledComponents: true,
      });
      expect(startup.failedOptionalComponents.map(({ name }) => name)).toEqual([
        'late',
      ]);
      await waitFor(() => manager.isComponentRunning('late'));
      expect(manager.isComponentRunning('late')).toBe(true);
      const stoppedStates: unknown[] = [];
      manager.on('component:stopped', (event) => {
        const { name, status } = event as {
          name: string;
          status?: { state: string };
        };
        if (name === 'late') {
          stoppedStates.push(status?.state);
        }
      });
      isBroken = false;
      expect((await manager.stopAllComponents()).success).toBe(true);
      expect(stoppedStates).toEqual(['failed']);
      const status = manager.getComponentStatus('late');
      expect(status?.state).toBe('failed');
      expect(status?.lastError).toBe(startup.failedOptionalComponents[0].error);
      expect(manager.getStartTimedOutComponentNames()).toEqual([]);
    } finally {
      isBroken = false;
      await manager.stopAllComponents();
      await logger.close();
    }
  });
}
