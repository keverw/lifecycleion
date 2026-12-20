import { expect, test } from 'bun:test';
import { sleep } from '../sleep';
import { deferred, Plain, setup } from './test-helpers';

// `app` depends on `db`. Its `start()` asks for a shutdown through its own handle and
// still uses `db` once that returns, so the pass keeps `db` up.
for (const timing of ['synchronously', 'after an await'] as const) {
  test(`a dependency a requesting start keeps up is not sent the shutdown warning (${timing})`, async () => {
    const { logger, manager } = setup({ shutdownWarningTimeoutMS: 100 });
    const db = new Plain(logger, 'db');
    const unrelated = new Plain(logger, 'unrelated');
    const app = new Plain(logger, 'app', ['db']);
    const warned: string[] = [];
    for (const component of [db, unrelated]) {
      component.onShutdownWarning = () => {
        warned.push(component.getName());
      };
    }
    let dbStateInCleanup: string | undefined;
    // What the requested pass warned: the follow-up shutdown after `app` settles
    // stops `db`, and warns it first.
    let warnedByRequestedPass: string[] | undefined;
    manager.once('lifecycle-manager:shutdown-completed', () => {
      warnedByRequestedPass = [...warned];
    });
    app.start = async function (this: Plain): Promise<void> {
      if (timing === 'after an await') {
        await sleep(1);
      }
      await this.lifecycle.stopAllComponents();
      dbStateInCleanup = manager.getComponentStatus('db')?.state;
      throw new Error('bad config');
    };
    await manager.registerComponent(db);
    await manager.registerComponent(unrelated);
    await manager.registerComponent(app);
    try {
      const result = await manager.startAllComponents();
      expect(result.success).toBe(false);
      expect(dbStateInCleanup).toBe('running');
      expect(warnedByRequestedPass).toEqual(['unrelated']);
      await sleep(20);
      expect(manager.getComponentStatus('db')?.state).toBe('stopped');
      expect(warned).toEqual(['unrelated', 'db']);
    } finally {
      await manager.stopAllComponents();
      await logger.close();
    }
  });
}

// The pass stops `db` all the same in these, so it is warned first.
for (const mode of [
  'allowStopWithPendingStarts',
  'a start that rejects at once',
] as const) {
  test(`a requesting start's dependency the pass stops is warned first (${mode})`, async () => {
    const { logger, manager } = setup({ shutdownWarningTimeoutMS: 100 });
    const db = new Plain(logger, 'db');
    const app = new Plain(logger, 'app', ['db']);
    const events: string[] = [];
    db.onShutdownWarning = () => {
      events.push('warn');
    };
    db.stop = (): Promise<void> => {
      events.push('stop');
      return Promise.resolve();
    };
    let request: Promise<unknown> | undefined;
    app.start = function (this: Plain): Promise<void> {
      if (mode === 'allowStopWithPendingStarts') {
        request = this.lifecycle.stopAllComponents({
          allowStopWithPendingStarts: true,
        });
        return request.then(() => undefined);
      }
      request = this.lifecycle.stopAllComponents();
      return Promise.reject(new Error('bad config'));
    };
    await manager.registerComponent(db);
    await manager.registerComponent(app);
    try {
      await manager.startAllComponents();
      await request;
      expect(events).toEqual(['warn', 'stop']);
    } finally {
      await manager.stopAllComponents();
      await logger.close();
    }
  });
}

test('a dependency a requesting stop keeps up is not sent the shutdown warning', async () => {
  const { logger, manager } = setup({ shutdownWarningTimeoutMS: 100 });
  const db = new Plain(logger, 'db');
  const unrelated = new Plain(logger, 'unrelated');
  const app = new Plain(logger, 'app', ['db']);
  const warned: string[] = [];
  for (const component of [db, unrelated]) {
    component.onShutdownWarning = () => {
      warned.push(component.getName());
    };
  }
  let dbStateInCleanup: string | undefined;
  app.stop = async function (this: Plain): Promise<void> {
    await this.lifecycle.stopAllComponents();
    dbStateInCleanup = manager.getComponentStatus('db')?.state;
  };
  await manager.registerComponent(db);
  await manager.registerComponent(unrelated);
  await manager.registerComponent(app);
  await manager.startAllComponents();
  try {
    await manager.stopComponent('app');
    expect(dbStateInCleanup).toBe('running');
    expect(warned).toEqual(['unrelated']);
  } finally {
    await manager.stopAllComponents();
    await logger.close();
  }
});

// The requester settles while another component's warning hook runs, after the warning
// list was chosen: the pass then stops `db`, and warns it first.
for (const requester of ['start', 'stop'] as const) {
  test(`a dependency released during the warning phase is warned before its stop (requesting ${requester})`, async () => {
    const { logger, manager } = setup({ shutdownWarningTimeoutMS: 500 });
    const db = new Plain(logger, 'db');
    const app = new Plain(logger, 'app', ['db']);
    const other = new Plain(logger, 'other');
    const events: string[] = [];
    db.onShutdownWarning = () => {
      events.push('db warn');
    };
    db.stop = (): Promise<void> => {
      events.push('db stop');
      return Promise.resolve();
    };
    const release = deferred();
    other.onShutdownWarning = async () => {
      release.resolve();
      await sleep(20);
    };
    let request: Promise<unknown> | undefined;
    const ask = function (this: Plain): Promise<void> {
      request = this.lifecycle.stopAllComponents();
      return release.promise.then(() => {
        if (requester === 'start') {
          throw new Error('bad config');
        }
      });
    };
    // `other` first, so it is running - and warned - while `app` starts.
    await manager.registerComponent(other);
    await manager.registerComponent(db);
    await manager.registerComponent(app);
    try {
      if (requester === 'start') {
        app.start = ask;
        await manager.startAllComponents();
      } else {
        await manager.startAllComponents();
        app.stop = ask;
        await manager.stopComponent('app');
      }
      await request;
      expect(events).toEqual(['db warn', 'db stop']);
    } finally {
      await manager.stopAllComponents();
      await logger.close();
    }
  });
}

// `app.stop()` asks for the shutdown and settles during `other`'s warning hook, which
// releases `db` to be stopped - and warned - late.
async function setupLateWarning(
  options: Parameters<typeof setup>[0],
  dbWarning: () => void | Promise<void>,
): Promise<
  ReturnType<typeof setup> & {
    db: Plain;
    other: Plain;
    events: string[];
    stopApp: (stopAllOptions?: object) => Promise<unknown>;
  }
> {
  const context = setup(options);
  const { logger, manager } = context;
  const db = new Plain(logger, 'db');
  const app = new Plain(logger, 'app', ['db']);
  const other = new Plain(logger, 'other');
  const events: string[] = [];
  db.onShutdownWarning = () => {
    events.push('db warn');
    return dbWarning();
  };
  const release = deferred();
  other.onShutdownWarning = async () => {
    release.resolve();
    await sleep(10);
  };
  await manager.registerComponent(other);
  await manager.registerComponent(db);
  await manager.registerComponent(app);
  await manager.startAllComponents();
  return {
    ...context,
    db,
    other,
    events,
    stopApp: async (stopAllOptions?: object) => {
      let request: Promise<unknown> | undefined;
      app.stop = function (this: Plain): Promise<void> {
        request = this.lifecycle.stopAllComponents(stopAllOptions);
        return release.promise;
      };
      await manager.stopComponent('app');
      return await request;
    },
  };
}

test('a late warning that outlives the shutdown budget is published before the shutdown completes', async () => {
  const { logger, manager, events, stopApp } = await setupLateWarning(
    { shutdownWarningTimeoutMS: 1_000 },
    () => new Promise(() => {}),
  );
  manager.on('component:shutdown-warning-timeout', () => {
    events.push('warning timeout');
  });
  manager.on('lifecycle-manager:shutdown-completed', () => {
    events.push('completed');
  });
  try {
    await stopApp({ timeoutMS: 60 });
    expect(events).toEqual(['db warn', 'warning timeout', 'completed']);
  } finally {
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a stop that stalls during a late warning halts the pass under haltOnStall', async () => {
  let failOtherStop: (error: Error) => void = () => {};
  const { logger, manager, db, events, stopApp } = await setupLateWarning(
    { shutdownWarningTimeoutMS: 500 },
    () => {
      failOtherStop(new Error('stop failed'));
      return sleep(10);
    },
  );
  const unrelated = new Plain(logger, 'unrelated');
  const unrelatedStop = deferred();
  unrelated.stop = () => unrelatedStop.promise;
  Object.defineProperty(unrelated, 'onShutdownForce', {
    value: undefined,
    writable: true,
  });
  failOtherStop = unrelatedStop.reject;
  await manager.registerComponent(unrelated);
  await manager.startComponent('unrelated');
  db.stop = (): Promise<void> => {
    events.push('db stop');
    return Promise.resolve();
  };
  // Another caller's stop, in flight as the pass runs.
  const stopping = manager.stopComponent('unrelated');
  try {
    await stopApp({ haltOnStall: true, retryStalled: false });
    await stopping;
    expect(manager.getComponentStatus('unrelated')?.state).toBe('stalled');
    expect(events).toEqual(['db warn']);
  } finally {
    await manager.unregisterComponent('unrelated', { forceStop: true });
    await manager.stopAllComponents();
    await logger.close();
  }
});

// `db` stalled before the pass, so the pass warns it before its force retry, as it
// would in the first phase had it not been kept up for `app`.
test('a kept-up stall released during the pass is warned before its force retry', async () => {
  const { logger, manager } = setup({ shutdownWarningTimeoutMS: 500 });
  const db = new Plain(logger, 'db');
  const app = new Plain(logger, 'app', ['db']);
  const other = new Plain(logger, 'other');
  const events: string[] = [];
  db.onShutdownWarning = () => {
    events.push('db warn');
  };
  db.stop = () => Promise.reject(new Error('stop failed'));
  db.onShutdownForce = (): void => {
    events.push('db force');
  };
  let shouldFailForce = true;
  const originalForce = db.onShutdownForce.bind(db);
  db.onShutdownForce = (): void => {
    if (shouldFailForce) {
      shouldFailForce = false;
      throw new Error('force failed');
    }
    originalForce();
  };
  const release = deferred();
  other.onShutdownWarning = async () => {
    release.resolve();
    await sleep(10);
  };
  await manager.registerComponent(other);
  await manager.registerComponent(db);
  await manager.registerComponent(app);
  await manager.startAllComponents();
  await manager.stopComponent('db', { allowStopWithRunningDependents: true });
  expect(manager.getComponentStatus('db')?.state).toBe('stalled');
  let request: Promise<unknown> | undefined;
  app.stop = function (this: Plain): Promise<void> {
    request = this.lifecycle.stopAllComponents({ retryStalled: true });
    return release.promise;
  };
  try {
    await manager.stopComponent('app', {
      allowStopWithRunningDependents: true,
    });
    await request;
    expect(events).toEqual(['db warn', 'db force']);
  } finally {
    await manager.unregisterComponent('db', { forceStop: true });
    await manager.stopAllComponents();
    await logger.close();
  }
});

test("a kept-up dependency another caller's stop stalls is retried without a late warning", async () => {
  const { logger, manager } = setup({ shutdownWarningTimeoutMS: 500 });
  const db = new Plain(logger, 'db');
  const app = new Plain(logger, 'app', ['db']);
  const other = new Plain(logger, 'other');
  const events: string[] = [];
  db.onShutdownWarning = () => {
    events.push('db warn');
  };
  const dbStop = deferred();
  db.stop = () => dbStop.promise;
  let forceCalls = 0;
  db.onShutdownForce = (): void => {
    forceCalls++;
    events.push('db force');
    if (forceCalls === 1) {
      throw new Error('force failed');
    }
  };
  const release = deferred();
  other.onShutdownWarning = async () => {
    release.resolve();
    await sleep(10);
  };
  await manager.registerComponent(other);
  await manager.registerComponent(db);
  await manager.registerComponent(app);
  await manager.startAllComponents();
  // Another caller's stop of `db`, still in flight when the pass first reaches it.
  const independent = manager.stopComponent('db', {
    allowStopWithRunningDependents: true,
  });
  let request: Promise<unknown> | undefined;
  app.stop = function (this: Plain): Promise<void> {
    request = this.lifecycle.stopAllComponents({
      retryStalled: true,
      haltOnStall: false,
    });
    return release.promise.then(() => {
      // Fails once the pass has passed `db` by, so the pass retries the stall.
      setTimeout(() => dbStop.reject(new Error('stop failed')), 30);
    });
  };
  try {
    await manager.stopComponent('app', {
      allowStopWithRunningDependents: true,
    });
    await request;
    await independent;
    expect(events).toEqual(['db force', 'db force']);
  } finally {
    await manager.unregisterComponent('db', { forceStop: true });
    await manager.stopAllComponents();
    await logger.close();
  }
});

for (const shouldRetryStalled of [true, false]) {
  test(`a stall that arises while the pass yields for a requesting start is not warned (retryStalled: ${shouldRetryStalled})`, async () => {
    const { logger, manager } = setup({ shutdownWarningTimeoutMS: 500 });
    const db = new Plain(logger, 'db');
    const app = new Plain(logger, 'app', ['db']);
    const events: string[] = [];
    db.onShutdownWarning = () => {
      events.push('db warn');
    };
    let shouldFailForce = true;
    db.stop = () => Promise.reject(new Error('stop failed'));
    db.onShutdownForce = (): void => {
      events.push('db force');
      if (shouldFailForce) {
        shouldFailForce = false;
        throw new Error('force failed');
      }
    };
    await manager.registerComponent(db);
    await manager.startComponent('db');
    await manager.registerComponent(app);
    let request: Promise<unknown> | undefined;
    let independent: Promise<unknown> | undefined;
    app.start = function (this: Plain): Promise<void> {
      // Another caller's stop of `db`: it stalls while the pass yields.
      independent = manager.stopComponent('db', {
        allowStopWithRunningDependents: true,
      });
      request = this.lifecycle.stopAllComponents({
        retryStalled: shouldRetryStalled,
        haltOnStall: false,
      });
      return Promise.reject(new Error('bad config'));
    };
    try {
      await manager.startComponent('app');
      await independent;
      await request;
      expect(events).toEqual(
        shouldRetryStalled ? ['db force', 'db force'] : ['db force'],
      );
    } finally {
      await manager.unregisterComponent('db', { forceStop: true });
      await manager.stopAllComponents();
      await logger.close();
    }
  });
}

test('a stall with no force handler to retry is not warned when the pass does not halt on stalls', async () => {
  const { logger, manager } = setup({ shutdownWarningTimeoutMS: 500 });
  const db = new Plain(logger, 'db');
  const events: string[] = [];
  db.onShutdownWarning = () => {
    events.push('db warn');
  };
  db.stop = () => Promise.reject(new Error('stop failed'));
  Object.defineProperty(db, 'onShutdownForce', {
    value: undefined,
    writable: true,
  });
  await manager.registerComponent(db);
  await manager.startComponent('db');
  await manager.stopComponent('db');
  expect(manager.getComponentStatus('db')?.state).toBe('stalled');
  try {
    await manager.stopAllComponents({ retryStalled: true, haltOnStall: false });
    expect(events).toEqual([]);
  } finally {
    await manager.unregisterComponent('db', { forceStop: true });
    await logger.close();
  }
});

test('a stall that replaces an earlier one while the pass yields for a requesting start is not warned', async () => {
  const { logger, manager } = setup({ shutdownWarningTimeoutMS: 500 });
  const db = new Plain(logger, 'db');
  const app = new Plain(logger, 'app');
  const events: string[] = [];
  db.onShutdownWarning = () => {
    events.push('db warn');
  };
  db.stop = () => Promise.reject(new Error('stop failed'));
  const lateForce = deferred();
  let forceCalls = 0;
  Object.defineProperty(db, 'onShutdownForce', {
    value: (): Promise<void> => {
      forceCalls++;
      events.push('db force');
      if (forceCalls === 1) {
        return Promise.reject(new Error('force failed'));
      }
      if (forceCalls === 2) {
        return lateForce.promise;
      }
      return Promise.resolve();
    },
    writable: true,
  });
  await manager.registerComponent(db);
  await manager.startComponent('db');
  await manager.stopComponent('db');
  expect(manager.getComponentStatus('db')?.state).toBe('stalled');
  // A retry that outlives this pass's deadline, still running as the next pass begins.
  await manager.stopAllComponents({ retryStalled: true, timeoutMS: 20 });
  expect(manager.getComponentStatus('db')?.state).toBe('force-stopping');
  events.length = 0;
  await manager.registerComponent(app);
  let request: Promise<unknown> | undefined;
  app.start = function (this: Plain): Promise<void> {
    request = this.lifecycle.stopAllComponents({
      retryStalled: true,
      haltOnStall: false,
    });
    // The earlier retry fails while the pass yields, recording a new stall.
    lateForce.reject(new Error('late force failed'));
    return Promise.reject(new Error('bad config'));
  };
  try {
    await manager.startComponent('app');
    await request;
    expect(events).toEqual(['db force']);
  } finally {
    await manager.unregisterComponent('db', { forceStop: true });
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a stall is not asked for its force handler early when warnings are off and the pass does not halt on stalls', async () => {
  const { logger, manager } = setup({ shutdownWarningTimeoutMS: -1 });
  const db = new Plain(logger, 'db');
  db.stop = () => Promise.reject(new Error('stop failed'));
  let shouldFailForce = true;
  let handlerReads = 0;
  Object.defineProperty(db, 'onShutdownForce', {
    get() {
      handlerReads++;
      return (): void => {
        if (shouldFailForce) {
          shouldFailForce = false;
          throw new Error('force failed');
        }
      };
    },
  });
  await manager.registerComponent(db);
  await manager.startComponent('db');
  await manager.stopComponent('db');
  expect(manager.getComponentStatus('db')?.state).toBe('stalled');
  handlerReads = 0;
  try {
    const result = await manager.stopAllComponents({
      retryStalled: true,
      haltOnStall: false,
    });
    expect(result.success).toBe(true);
    expect(handlerReads).toBe(1);
  } finally {
    await logger.close();
  }
});

// `app` depends on `db`, and both stalled in an earlier pass. `app` has no force handler,
// so the pass holds it and keeps `db` up for it, off the warning list. `app`'s stop
// finishes during the warning phase, releasing `db`, which the pass retries: warned
// first, as a retried stall in the first phase is.
test('a retried stall released from a held stall during the warning phase is warned before its force retry', async () => {
  const { logger, manager } = setup({ shutdownWarningTimeoutMS: 200 });
  const events: string[] = [];
  let isSecondPass = false;
  const db = new Plain(logger, 'db');
  db.stop = () => Promise.reject(new Error('stop failed'));
  db.onShutdownForce = () => {
    events.push('db force');
    if (!isSecondPass) {
      throw new Error('force failed');
    }
  };
  Object.defineProperty(db, 'onShutdownWarning', {
    value: () => {
      events.push('db warning');
    },
  });
  const app = new Plain(logger, 'app', ['db']);
  Object.assign(app, { shutdownGracefulTimeoutMS: 20 });
  const appStop = deferred();
  app.stop = () => appStop.promise;
  Object.defineProperty(app, 'onShutdownForce', { value: undefined });
  const other = new Plain(logger, 'other');
  Object.defineProperty(other, 'onShutdownWarning', {
    value: async () => {
      if (isSecondPass) {
        appStop.resolve();
        await sleep(10);
      }
    },
  });
  await manager.registerComponent(db);
  await manager.registerComponent(app);
  await manager.registerComponent(other);
  await manager.startAllComponents();

  try {
    await manager.stopAllComponents({ haltOnStall: false });
    expect(
      manager
        .getStalledComponents()
        .map((stall) => stall.name)
        .sort(),
    ).toEqual(['app', 'db']);
    await manager.startComponent('other');
    isSecondPass = true;
    events.length = 0;
    const result = await manager.stopAllComponents({ retryStalled: true });
    expect(result.success).toBe(true);
    expect(events).toEqual(['db warning', 'db force']);
  } finally {
    appStop.resolve();
    await logger.close();
  }
});
