import { expect, test } from 'bun:test';
import { sleep } from '../sleep';
import { Logger } from '../logger';
import { ArraySink } from '../logger/sinks/array';
import { LifecycleManager } from './lifecycle-manager';
import type { ShutdownResult } from './types';
import {
  coreOf,
  deferred,
  Plain,
  sendSignal,
  setup,
  Stalls,
} from './test-helpers';

// `x` depends on `db`. A hook of `x` logs an exit in its synchronous part, the way a
// fatal config check at the top of `start()` does. The shutdown the logger exit hook
// begins was not requested by `x` - nothing can await an exit - so it waits for that
// hook, still running a moment after the log line, and stops `db` before the exit
// commits.
for (const hook of ['start', 'stop', 'onShutdownForce'] as const) {
  test(`an exit logged synchronously from ${hook}() stops the hook's dependencies before it commits`, async () => {
    const logger = new Logger({
      sinks: [new ArraySink()],
      callProcessExit: false,
    });
    const manager = new LifecycleManager({
      logger,
      enableLoggerExitHook: true,
      shutdownWarningTimeoutMS: -1,
    });
    const db = new Plain(logger, 'db');
    const x = new Plain(logger, 'x', ['db']);
    let dbStateAtExit: string | undefined;
    logger.on<{ eventType: string }>('logger', ({ eventType }) => {
      if (eventType === 'exit-process' && dbStateAtExit === undefined) {
        dbStateAtExit = manager.getComponentStatus('db')?.state;
      }
    });
    const logExit = (): void => {
      logger.error('bad config', { exitCode: 1 });
    };
    if (hook === 'start') {
      x.start = (): Promise<void> => {
        logExit();
        return sleep(20);
      };
    } else if (hook === 'stop') {
      x.stop = (): Promise<void> => {
        logExit();
        return sleep(20);
      };
    } else {
      x.stop = () => Promise.reject(new Error('stop failed'));
      Object.defineProperty(x, 'onShutdownForce', {
        value: (): Promise<void> => {
          logExit();
          return sleep(20);
        },
        writable: true,
      });
    }
    await manager.registerComponent(db);
    await manager.registerComponent(x);
    if (hook === 'start') {
      await manager.startComponent('db');
      await manager.startComponent('x');
    } else {
      await manager.startAllComponents();
      await manager.stopComponent('x');
    }
    for (let i = 0; i < 200 && dbStateAtExit === undefined; i++) {
      await sleep(5);
    }
    expect(logger.didExit).toBe(true);
    expect(dbStateAtExit).toBe('stopped');
    await logger.close();
  });
}

// The logger's mark belongs to the call the exit hook makes, not to a shutdown that
// caller code begins from inside it: here a component's own handle request, made from an
// escalation callback that the logger's call reaches, keeps its requester.
test("a handle request made from inside the logger's shutdown call keeps its requester", async () => {
  const shutdownRequests: Promise<ShutdownResult>[] = [];
  let nestedRequesters: ReadonlySet<unknown> | undefined;
  const { logger, manager } = setup({
    enableLoggerExitHook: true,
    shutdownOptions: { timeoutMS: 200 },
    repeatedShutdownRequestPolicy: {
      forceAfterCount: 1,
      withinMS: 10_000,
      countManualRetriesTowardEscalation: true,
      onForceShutdown: () => {
        shutdownRequests.push(
          (
            app as unknown as { lifecycle: LifecycleManager }
          ).lifecycle.stopAllComponents(),
        );
        nestedRequesters =
          coreOf(manager).state.activeShutdownPass?.requestingComponents;
      },
    },
  });
  const stalls = new Stalls(logger, 'stalls');
  const app = new Plain(logger, 'app');
  const startGate = deferred();
  await manager.registerComponent(stalls);
  await manager.startAllComponents();
  // A failed pass arms the escalation window.
  const firstPass = new Promise<void>((resolve) => {
    manager.once('lifecycle-manager:shutdown-completed', () => resolve());
  });
  sendSignal(manager, 'SIGINT');
  await firstPass;
  await manager.registerComponent(app);
  app.start = () => startGate.promise;
  const starting = manager.startComponent('app');
  try {
    // The exit hook's own `stopAllComponents()` is a manual retry while the window is
    // armed, so it reaches `onForceShutdown`.
    logger.exit(1);
    for (let i = 0; i < 200 && shutdownRequests.length === 0; i++) {
      await sleep(5);
    }
    expect(shutdownRequests).toHaveLength(1);
    // The handle request's pass counts `app` as its requester.
    expect(nestedRequesters?.has(app)).toBe(true);
    await shutdownRequests[0];
    // The exit hook waits for that pass, then the exit commits.
    for (let i = 0; i < 200 && !logger.didExit; i++) {
      await sleep(5);
    }
    expect(logger.didExit).toBe(true);
  } finally {
    startGate.resolve();
    await starting;
    await manager.stopAllComponents({ retryStalled: true });
    await logger.close();
  }
});

// `x` depends on `db` and asks for a shutdown itself. That pass does not wait for the
// hook that asked, and keeps `db` up for it. A logger exit that waits behind it runs a
// shutdown of its own once it ends, which waits for the hook and stops `db`, before the
// exit commits.
for (const pattern of [
  'start() awaits its handle request, and a shutdown-completed listener exits',
  'start() makes a handle request, then logs an exit',
  "start() calls the manager's stopAllComponents(), then logs an exit",
  'stop() makes a handle request, then logs an exit',
] as const) {
  test(`an exit behind a component's own shutdown request stops its dependencies before it commits: ${pattern}`, async () => {
    const logger = new Logger({
      sinks: [new ArraySink()],
      callProcessExit: false,
    });
    const manager = new LifecycleManager({
      logger,
      enableLoggerExitHook: true,
      shutdownWarningTimeoutMS: -1,
    });
    const db = new Plain(logger, 'db');
    const x = new Plain(logger, 'x', ['db']);
    const handle = (): LifecycleManager =>
      (x as unknown as { lifecycle: LifecycleManager }).lifecycle;
    let dbStateAtExit: string | undefined;
    logger.on<{ eventType: string }>('logger', ({ eventType }) => {
      if (eventType === 'exit-process' && dbStateAtExit === undefined) {
        dbStateAtExit = manager.getComponentStatus('db')?.state;
      }
    });
    const logExit = (): void => {
      logger.error('fatal', { exitCode: 1 });
    };
    if (pattern.startsWith('start() awaits')) {
      manager.once('lifecycle-manager:shutdown-completed', () => {
        logger.exit(0);
      });
      x.start = async (): Promise<void> => {
        await handle().stopAllComponents();
        await sleep(20);
      };
    } else if (pattern.startsWith('start() makes')) {
      x.start = (): Promise<void> => {
        void handle().stopAllComponents();
        logExit();
        return sleep(20);
      };
    } else if (pattern.startsWith('start() calls')) {
      x.start = (): Promise<void> => {
        void manager.stopAllComponents();
        logExit();
        return sleep(20);
      };
    } else {
      x.stop = (): Promise<void> => {
        void handle().stopAllComponents();
        logExit();
        return sleep(20);
      };
    }
    await manager.registerComponent(db);
    await manager.registerComponent(x);
    await manager.startComponent('db');
    if (pattern.startsWith('stop()')) {
      await manager.startComponent('x');
      await manager.stopComponent('x');
    } else {
      await manager.startComponent('x');
    }
    for (let i = 0; i < 200 && dbStateAtExit === undefined; i++) {
      await sleep(5);
    }
    expect(logger.didExit).toBe(true);
    expect(dbStateAtExit).toBe('stopped');
    await logger.close();
  });
}
