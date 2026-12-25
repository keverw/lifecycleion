import { describe, expect, spyOn, test } from 'bun:test';
import { sleep } from '../sleep';
import { Logger } from '../logger';
import { ArraySink } from '../logger/sinks/array';
import type { LoggerExitRequest, LogSink } from '../logger/types';
import { LifecycleManager } from './lifecycle-manager';
import { LIFECYCLE_MANAGER_MESSAGE_PROCESS_EXITING } from './constants';
import { coreOf, deferred, Plain, sendSignal } from './test-helpers';

// A sink whose close is held open, so the window between a logger exit proceeding and
// `process.exit()` - the logger closes its sinks in between - stays open for the test.
function gatedSink(): { sink: LogSink; release: () => void } {
  const gate = deferred();

  return {
    sink: {
      write: (): void => {},
      close: (): Promise<void> => gate.promise,
    },
    release: () => gate.resolve(),
  };
}

async function poll(condition: () => boolean): Promise<boolean> {
  for (let i = 0; i < 200 && !condition(); i++) {
    await sleep(5);
  }

  return condition();
}

async function waitFor(condition: () => boolean): Promise<void> {
  expect(await poll(condition)).toBe(true);
}

// Runs `body` with `process.exit` stubbed. The stub stays in place until the logger's
// exit has called it, even when an assertion fails first: restoring it while that exit
// is still on its way would hand it the real `process.exit` and end the test runner.
async function withStubbedExit(
  body: (exits: unknown[], release: () => void, sink: LogSink) => Promise<void>,
): Promise<void> {
  const exits: unknown[] = [];
  const exitSpy = spyOn(process, 'exit').mockImplementation(((
    code?: number,
  ) => {
    exits.push(code);
  }) as typeof process.exit);
  const { sink, release } = gatedSink();

  try {
    await body(exits, release, sink);
  } finally {
    release();
    await poll(() => exits.length > 0);
    exitSpy.mockRestore();
  }
}

// A component whose stop fails and says so the documented way: a log line carrying an
// exit code.
class FailsOnStop extends Plain {
  constructor(
    logger: Logger,
    name: string,
    private readonly beforeFailing: Promise<void> = Promise.resolve(),
  ) {
    super(logger, name);
  }

  public override async stop(): Promise<void> {
    await this.beforeFailing;
    this.logger.error('Could not flush pending writes', { exitCode: 1 });
  }
}

function recordExitProcess(logger: Logger): number[] {
  const processed: number[] = [];
  logger.on<{ eventType: string; code: number }>(
    'logger',
    ({ eventType, code }) => {
      if (eventType === 'exit-process') {
        processed.push(code);
      }
    },
  );

  return processed;
}

// The codes of the logger's `exit-completed` events: an exit's sink cleanup has settled.
function recordExitCompleted(logger: Logger): number[] {
  const completed: number[] = [];
  logger.on<{ eventType: string; code: number }>(
    'logger',
    ({ eventType, code }) => {
      if (eventType === 'exit-completed') {
        completed.push(code);
      }
    },
  );

  return completed;
}

function simulatedExitManager(sinks: LogSink[] = [new ArraySink()]): {
  logger: Logger;
  manager: LifecycleManager;
} {
  const logger = new Logger({ sinks, callProcessExit: false });

  return {
    logger,
    manager: new LifecycleManager({
      logger,
      enableLoggerExitHook: true,
      shutdownWarningTimeoutMS: -1,
    }),
  };
}

function realExitManager(sink: LogSink): {
  logger: Logger;
  manager: LifecycleManager;
} {
  const logger = new Logger({
    sinks: [new ArraySink(), sink],
    callProcessExit: true,
  });

  return {
    logger,
    manager: new LifecycleManager({
      logger,
      enableLoggerExitHook: true,
      shutdownWarningTimeoutMS: -1,
    }),
  };
}

describe('LifecycleManager - logger exit commits the process to ending', () => {
  test('starts are refused while the logger closes before process.exit()', async () => {
    await withStubbedExit(async (exits, release, sink) => {
      const { logger, manager } = realExitManager(sink);
      await manager.registerComponent(new Plain(logger, 'a'));
      await manager.startAllComponents();

      logger.exit(0);
      await waitFor(() => logger.didExit);

      // The exit proceeded and the logger is closing its sinks; process.exit() has not
      // run yet. Nothing may start underneath it.
      expect(exits).toEqual([]);
      expect(manager.isComponentRunning('a')).toBe(false);

      const bulk = await manager.startAllComponents();
      expect(bulk.success).toBe(false);
      expect(bulk.code).toBe('shutdown_in_progress');
      expect(bulk.reason).toBe(LIFECYCLE_MANAGER_MESSAGE_PROCESS_EXITING);

      const single = await manager.startComponent('a');
      expect(single.success).toBe(false);
      expect(single.code).toBe('shutdown_in_progress');
      expect(single.reason).toBe(LIFECYCLE_MANAGER_MESSAGE_PROCESS_EXITING);

      const restart = await manager.restartAllComponents();
      expect(restart.startupResult.success).toBe(false);
      expect(restart.startupResult.reason).toBe(
        LIFECYCLE_MANAGER_MESSAGE_PROCESS_EXITING,
      );
      expect(manager.isComponentRunning('a')).toBe(false);

      release();
      await waitFor(() => exits.length > 0);
      expect(exits).toEqual([0]);
    });
  });

  for (const [label, override] of [
    [
      'throws',
      (): never => {
        throw new Error('override exploded');
      },
    ],
    ['rejects', (): Promise<never> => Promise.reject(new Error('rejected'))],
    [
      'answers with no result',
      (): Promise<undefined> => Promise.resolve(undefined),
    ],
  ] as const) {
    test(`an exit still commits when a stopAllComponents() override ${label}`, async () => {
      await withStubbedExit(async (exits, release, sink) => {
        const { logger, manager } = realExitManager(sink);
        await manager.registerComponent(new Plain(logger, 'a'));
        Object.assign(manager, { stopAllComponents: override });

        logger.exit(0);
        await waitFor(() => logger.didExit);
        release();
        await waitFor(() => exits.length > 0);
        expect(exits).toEqual([0]);

        // The logger has finished, so only the commit keeps the start refused: the
        // exit proceeded through the hook rather than past a rejected callback.
        const start = await manager.startComponent('a');
        expect(start.success).toBe(false);
        expect(start.code).toBe('shutdown_in_progress');
        expect(start.reason).toBe(LIFECYCLE_MANAGER_MESSAGE_PROCESS_EXITING);
      });
    });
  }

  test("an exit contains a stopAllComponents() override's code that is a rejecting promise", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      await withStubbedExit(async (exits, release, sink) => {
        const { logger, manager } = realExitManager(sink);
        await manager.registerComponent(new Plain(logger, 'a'));
        Object.assign(manager, {
          stopAllComponents: () => ({
            get code() {
              return Promise.reject(new Error('code rejected'));
            },
          }),
        });

        logger.exit(0);
        await waitFor(() => logger.didExit);
        release();
        await waitFor(() => exits.length > 0);
        expect(exits).toEqual([0]);
      });
      await new Promise<void>((resolve) => setTimeout(resolve, 5));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  test('an exit that starts its own shutdown commits as that pass ends', async () => {
    await withStubbedExit(async (exits, release, sink) => {
      const { logger, manager } = realExitManager(sink);
      await manager.registerComponent(new Plain(logger, 'a'));
      await manager.startAllComponents();

      // A start deferred out of `shutdown-completed`, as the docs suggest for listeners:
      // it runs once the pass has released its latch, before the exit resumes.
      let queuedStart:
        Promise<{ success: boolean; reason?: string }> | undefined;
      manager.on('lifecycle-manager:shutdown-completed', () => {
        queueMicrotask(() => {
          queuedStart = manager.startAllComponents();
        });
      });

      logger.exit(0);
      await waitFor(() => logger.didExit);

      const queued = await queuedStart;
      expect(queued?.success).toBe(false);
      expect(queued?.reason).toBe(LIFECYCLE_MANAGER_MESSAGE_PROCESS_EXITING);
      expect(manager.isComponentRunning('a')).toBe(false);

      release();
      await waitFor(() => exits.length > 0);
      expect(exits).toEqual([0]);
    });
  });

  test('an exit deferred behind a running shutdown commits as that pass ends', async () => {
    const stopGate = deferred();

    await withStubbedExit(async (exits, release, sink) => {
      // Release the stop inside the stubbed scope: the deferred exit commits only
      // once this pass ends, and the helper waits for it before restoring the stub.
      try {
        const { logger, manager } = realExitManager(sink);
        const a = new Plain(logger, 'a');
        a.stop = (): Promise<void> => stopGate.promise;
        await manager.registerComponent(a);
        await manager.startAllComponents();

        const stopping = manager.stopAllComponents();
        logger.exit(3);
        await sleep(5);
        expect(logger.didExit).toBe(false);

        let queuedStart:
          Promise<{ success: boolean; reason?: string }> | undefined;
        manager.on('lifecycle-manager:shutdown-completed', () => {
          queueMicrotask(() => {
            queuedStart = manager.startAllComponents();
          });
        });

        stopGate.resolve();
        await stopping;
        await waitFor(() => logger.didExit);

        const queued = await queuedStart;
        expect(queued?.success).toBe(false);
        expect(queued?.reason).toBe(LIFECYCLE_MANAGER_MESSAGE_PROCESS_EXITING);
        expect(manager.isComponentRunning('a')).toBe(false);

        release();
        await waitFor(() => exits.length > 0);
        expect(exits).toEqual([3]);
      } finally {
        stopGate.resolve();
      }
    });
  });

  test('an exit a sink makes from close() after the commit is ignored', async () => {
    // The logger reports the ignored failure exit on the console once; asserted below
    // rather than left in the test output.
    const output = spyOn(console, 'error').mockImplementation(() => {});
    try {
      await withStubbedExit(async (exits, release, gated) => {
        const exitingOnClose: LogSink = {
          write: (): void => {},
          close: (): void => {
            logger.exit(5);
          },
        };
        const logger = new Logger({
          sinks: [new ArraySink(), gated, exitingOnClose],
          callProcessExit: true,
        });
        const manager = new LifecycleManager({
          logger,
          enableLoggerExitHook: true,
          shutdownWarningTimeoutMS: -1,
        });
        let passes = 0;
        manager.on('lifecycle-manager:shutdown-initiated', () => {
          passes++;
        });
        await manager.registerComponent(new Plain(logger, 'a'));
        await manager.startAllComponents();

        logger.exit(0);
        await waitFor(() => logger.didExit);
        release();
        await waitFor(() => exits.length > 0);
        await sleep(20);

        // No second shutdown pass, and the first exit's code is the one used.
        expect(passes).toBe(1);
        expect(exits).toEqual([0]);
      });
      expect(
        output.mock.calls
          .map((call) => String(call[0]))
          .filter((line) => line.includes('Logger exit(5) ignored')),
      ).toHaveLength(1);
    } finally {
      output.mockRestore();
    }
  });

  test('a component failing while a success exit stops it makes the process exit non-zero', async () => {
    // The manager answers 'wait' for the failure's exit, since the success exit is
    // already stopping components; the logger keeps its code for the pending exit.
    const output = spyOn(console, 'error').mockImplementation(() => {});
    try {
      await withStubbedExit(async (exits, release, sink) => {
        const { logger, manager } = realExitManager(sink);
        const processed = recordExitProcess(logger);
        await manager.registerComponent(new FailsOnStop(logger, 'a'));
        await manager.startAllComponents();

        logger.exit(0);
        await waitFor(() => logger.didExit);
        release();
        await waitFor(() => exits.length > 0);

        expect(manager.isComponentRunning('a')).toBe(false);
        expect(processed).toEqual([1]);
        expect(logger.exitCode).toBe(1);
        expect(exits).toEqual([1]);
      });
      expect(output.mock.calls.map((call) => String(call[0]))).toEqual([
        'Logger exit(1) replaces the pending exit code 0',
      ]);
    } finally {
      output.mockRestore();
    }
  });

  test('a component failing during a SIGTERM shutdown a success exit waits for makes the process exit non-zero', async () => {
    const stopGate = deferred();
    const output = spyOn(console, 'error').mockImplementation(() => {});

    try {
      await withStubbedExit(async (exits, release, sink) => {
        // Released inside the stubbed scope: the exit proceeds only once this pass ends.
        try {
          const { logger, manager } = realExitManager(sink);
          const processed = recordExitProcess(logger);
          await manager.registerComponent(
            new FailsOnStop(logger, 'a', stopGate.promise),
          );
          await manager.startAllComponents();

          // SIGTERM starts the shutdown; the application's handler exits 0 behind it.
          sendSignal(manager, 'SIGTERM');
          logger.exit(0);
          await sleep(5);
          expect(logger.didExit).toBe(false);

          stopGate.resolve();
          await waitFor(() => logger.didExit);
          release();
          await waitFor(() => exits.length > 0);

          expect(processed).toEqual([1]);
          expect(logger.exitCode).toBe(1);
          expect(exits).toEqual([1]);
        } finally {
          stopGate.resolve();
        }
      });
      expect(output.mock.calls.map((call) => String(call[0]))).toEqual([
        'Logger exit(1) replaces the pending exit code 0',
      ]);
    } finally {
      output.mockRestore();
    }
  });

  test('a sink exiting from the forced exit line does not recurse', async () => {
    const stopGate = deferred();
    let isArmed = false;
    let writes = 0;
    const exitingOnWrite: LogSink = {
      write: (): void => {
        if (isArmed) {
          writes++;
          logger.exit(1);
        }
      },
    };
    const logger = new Logger({
      sinks: [new ArraySink(), exitingOnWrite],
      callProcessExit: false,
    });
    const manager = new LifecycleManager({
      logger,
      enableLoggerExitHook: true,
      shutdownWarningTimeoutMS: -1,
      repeatedShutdownRequestPolicy: {
        forceAfterCount: 1,
        onForceShutdown: (): void => {
          isArmed = true;
          logger.exit(1);
        },
      },
    });
    const a = new Plain(logger, 'a');
    a.stop = (): Promise<void> => stopGate.promise;
    await manager.registerComponent(a);
    await manager.startAllComponents();

    try {
      sendSignal(manager, 'SIGINT');
      await sleep(5);
      sendSignal(manager, 'SIGINT');
      await waitFor(() => logger.didExit);

      // The forced exit's log line re-entered once and was told to wait.
      expect(writes).toBe(1);
    } finally {
      isArmed = false;
      stopGate.resolve();
      await sleep(10);
    }
  });

  test('a component failing during a SIGTERM shutdown gives a simulated exit the same non-zero code', async () => {
    // How a test checks shutdown: `callProcessExit: false`. It exited 0 here while the
    // real exit exited 1, so the test passed where production failed.
    const stopGate = deferred();
    const output = spyOn(console, 'error').mockImplementation(() => {});

    try {
      const logger = new Logger({
        sinks: [new ArraySink()],
        callProcessExit: false,
      });
      const manager = new LifecycleManager({
        logger,
        enableLoggerExitHook: true,
        shutdownWarningTimeoutMS: -1,
      });
      const processed = recordExitProcess(logger);
      await manager.registerComponent(
        new FailsOnStop(logger, 'a', stopGate.promise),
      );
      await manager.startAllComponents();

      sendSignal(manager, 'SIGTERM');
      logger.exit(0);
      await sleep(5);
      expect(logger.didExit).toBe(false);

      stopGate.resolve();
      await waitFor(() => logger.didExit);

      expect(processed).toEqual([1]);
      expect(logger.exitCode).toBe(1);
      expect(output.mock.calls.map((call) => String(call[0]))).toEqual([
        'Logger exit(1) replaces the pending exit code 0',
      ]);
    } finally {
      stopGate.resolve();
      output.mockRestore();
    }
  });

  test('a simulated exit after an earlier one completed settles its own code', async () => {
    const output = spyOn(console, 'error').mockImplementation(() => {});

    try {
      const logger = new Logger({
        sinks: [new ArraySink()],
        callProcessExit: false,
      });
      const manager = new LifecycleManager({
        logger,
        enableLoggerExitHook: true,
        shutdownWarningTimeoutMS: -1,
      });
      const processed = recordExitProcess(logger);
      const completed = recordExitCompleted(logger);
      let shouldFail = true;
      const a = new Plain(logger, 'a');
      a.stop = (): Promise<void> => {
        if (shouldFail) {
          logger.error('Could not flush pending writes', { exitCode: 1 });
        }
        return Promise.resolve();
      };
      await manager.registerComponent(a);
      await manager.startAllComponents();

      logger.exit(0);
      await waitFor(() => completed.length === 1);
      expect(logger.exitCode).toBe(1);

      // The process kept running, so the next exit stops the components again and
      // starts from its own code rather than the failure the last one settled on.
      shouldFail = false;
      expect((await manager.startAllComponents()).success).toBe(true);
      logger.exit(0);
      await waitFor(() => processed.length === 2);

      expect(manager.isComponentRunning('a')).toBe(false);
      expect(processed).toEqual([1, 0]);
      expect(logger.exitCode).toBe(0);
      expect(output.mock.calls.map((call) => String(call[0]))).toEqual([
        'Logger exit(1) replaces the pending exit code 0',
      ]);
    } finally {
      output.mockRestore();
    }
  });

  test('a manager without the exit hook refuses starts while its logger closes its sinks for an exit', async () => {
    const { sink, release } = gatedSink();
    try {
      const logger = new Logger({ sinks: [sink], callProcessExit: false });
      const manager = new LifecycleManager({ logger });
      await manager.registerComponent(new Plain(logger, 'a'));

      logger.exit(0);
      await waitFor(() => logger.isFinishingExit);
      const bulk = await manager.startAllComponents();
      expect(bulk.code).toBe('shutdown_in_progress');
      expect(bulk.reason).toBe(LIFECYCLE_MANAGER_MESSAGE_PROCESS_EXITING);
      expect((await manager.startComponent('a')).code).toBe(
        'shutdown_in_progress',
      );

      release();
      await waitFor(() => !logger.isFinishingExit);
      expect((await manager.startAllComponents()).success).toBe(true);
      await manager.stopAllComponents();
    } finally {
      release();
    }
  });

  test('a simulated exit refuses starts until its sink cleanup settles, then allows them', async () => {
    const { sink, release } = gatedSink();

    try {
      const { logger, manager } = simulatedExitManager([new ArraySink(), sink]);
      const completed = recordExitCompleted(logger);
      await manager.registerComponent(new Plain(logger, 'a'));
      await manager.startAllComponents();

      logger.exit(0);
      await waitFor(() => logger.didExit);
      expect(manager.isComponentRunning('a')).toBe(false);

      // `exit-process` has fired and the logger is closing its sinks.
      expect(logger.isFinishingExit).toBe(true);
      expect(completed).toEqual([]);

      const bulk = await manager.startAllComponents();
      expect(bulk.success).toBe(false);
      expect(bulk.code).toBe('shutdown_in_progress');
      expect(bulk.reason).toBe(LIFECYCLE_MANAGER_MESSAGE_PROCESS_EXITING);

      const single = await manager.startComponent('a');
      expect(single.success).toBe(false);
      expect(single.code).toBe('shutdown_in_progress');
      expect(single.reason).toBe(LIFECYCLE_MANAGER_MESSAGE_PROCESS_EXITING);
      expect(manager.isComponentRunning('a')).toBe(false);

      release();
      await waitFor(() => completed.length === 1);
      expect(logger.isFinishingExit).toBe(false);

      // The process kept running, so the app may start again.
      const result = await manager.startAllComponents();
      expect(result.success).toBe(true);
      expect(manager.isComponentRunning('a')).toBe(true);

      await manager.stopAllComponents();
    } finally {
      release();
    }
  });

  test('a simulated exit refuses a start made after it is told to proceed, before exit-process', async () => {
    const { logger, manager } = simulatedExitManager();
    const completed = recordExitCompleted(logger);
    await manager.registerComponent(new Plain(logger, 'a'));
    await manager.startAllComponents();

    // Queued out of `shutdown-completed`: the pass has released its latch and told the
    // exit to proceed, but the logger has not yet published `exit-process`.
    let queuedStart:
      Promise<{ success: boolean; code?: string; reason?: string }> | undefined;
    let didExitAtStart: boolean | undefined;
    manager.on('lifecycle-manager:shutdown-completed', () => {
      queueMicrotask(() => {
        didExitAtStart = logger.didExit;
        queuedStart = manager.startAllComponents();
      });
    });

    logger.exit(0);
    await waitFor(() => completed.length === 1);

    expect(didExitAtStart).toBe(false);
    const queued = await queuedStart;
    expect(queued?.success).toBe(false);
    expect(queued?.code).toBe('shutdown_in_progress');
    expect(queued?.reason).toBe(LIFECYCLE_MANAGER_MESSAGE_PROCESS_EXITING);
    expect(manager.isComponentRunning('a')).toBe(false);

    // Allowed again once the exit has finished.
    expect((await manager.startAllComponents()).success).toBe(true);
    await manager.stopAllComponents();
  });

  test('a finished simulated exit does not refuse a start while a later exit is pending', async () => {
    const { logger, manager } = simulatedExitManager();
    const completed = recordExitCompleted(logger);
    await manager.registerComponent(new Plain(logger, 'a'));
    await manager.startAllComponents();

    // Told to proceed, then finished, with no start checked in between.
    logger.exit(0);
    await waitFor(() => completed.length === 1);

    // A later exit, held pending by a callback of the app's own that has not answered.
    const gate = deferred();
    logger.setBeforeExitCallback(async () => {
      await gate.promise;
      return { action: 'proceed' };
    });
    logger.exit(0);
    expect(logger.isPendingExit).toBe(true);

    try {
      const result = await manager.startComponent('a');
      expect(result.success).toBe(true);
    } finally {
      gate.resolve();
      await waitFor(() => completed.length === 2);
    }
  });

  test('a request made after a real exit is told to proceed, before the logger commits it, waits', async () => {
    await withStubbedExit(async (exits, release, sink) => {
      const answers: Array<{ code: number; action: string }> = [];

      // Records what the manager's callback answers each request.
      class RecordingLogger extends Logger {
        public override setBeforeExitCallback(
          callback: Parameters<Logger['setBeforeExitCallback']>[0],
        ): void {
          if (callback === undefined) {
            super.setBeforeExitCallback(undefined);
            return;
          }
          super.setBeforeExitCallback(async (request) => {
            const answer = await callback(request);
            answers.push({
              code: request.requestedCode,
              action: answer.action,
            });
            return answer;
          });
        }
      }

      const logger = new RecordingLogger({
        sinks: [new ArraySink(), sink],
        callProcessExit: true,
      });
      const manager = new LifecycleManager({
        logger,
        enableLoggerExitHook: true,
        shutdownWarningTimeoutMS: -1,
      });
      await manager.registerComponent(new Plain(logger, 'a'));
      await manager.startAllComponents();
      // Queued, so it runs once the pass has ended and the exit was told to proceed,
      // before the logger commits it.
      manager.on('lifecycle-manager:shutdown-completed', () => {
        queueMicrotask(() => {
          logger.exit(2);
        });
      });

      logger.exit(0);
      await waitFor(() => answers.length === 2);
      expect(answers).toContainEqual({ code: 2, action: 'wait' });
      release();
      await waitFor(() => exits.length > 0);
      await sleep(20);
      expect(exits).toEqual([2]);

      const single = await manager.startComponent('a');
      expect(single.success).toBe(false);
      expect(single.reason).toBe(LIFECYCLE_MANAGER_MESSAGE_PROCESS_EXITING);
    });
  });

  test('an exit made after a real exit whose process.exit() returned completes with its own code', async () => {
    await withStubbedExit(async (exits, release, sink) => {
      release();
      const { logger, manager } = realExitManager(sink);
      await manager.registerComponent(new Plain(logger, 'a'));
      await manager.startAllComponents();

      logger.exit(0);
      await waitFor(() => exits.length === 1 && !logger.isFinishingExit);

      logger.exit(3);
      await waitFor(() => exits.length === 2);
      await waitFor(() => !logger.isPendingExit && !logger.isFinishingExit);
      expect(exits).toEqual([0, 3]);
      expect(logger.exitCode).toBe(3);

      // The process was asked to end, so starts stay refused.
      const single = await manager.startComponent('a');
      expect(single.success).toBe(false);
      expect(single.reason).toBe(LIFECYCLE_MANAGER_MESSAGE_PROCESS_EXITING);
    });
  });

  test('a repeat of a simulated exit made from shutdown-completed runs no second shutdown', async () => {
    const { logger, manager } = simulatedExitManager();
    await manager.registerComponent(new Plain(logger, 'a'));
    await manager.startAllComponents();
    let shutdowns = 0;
    manager.on('lifecycle-manager:shutdown-completed', () => {
      shutdowns++;
      if (shutdowns === 1) {
        queueMicrotask(() => {
          logger.exit(5);
        });
      }
    });
    const completed = recordExitCompleted(logger);

    logger.exit(0);
    await waitFor(() => completed.length === 1);
    await sleep(20);
    expect(shutdowns).toBe(1);
    expect(completed).toEqual([5]);
    expect(logger.isPendingExit).toBe(false);
  });
});

/**
 * A logger whose callback wrapper rebuilds the request with only its code and
 * `isFirstExit`, dropping `exitState`: the manager still stops the components and
 * proceeds, but cannot tell one exit from another.
 */
class StatelessRequestLogger extends Logger {
  public override setBeforeExitCallback(
    callback: Parameters<Logger['setBeforeExitCallback']>[0],
  ): void {
    if (callback === undefined) {
      super.setBeforeExitCallback(undefined);
      return;
    }
    super.setBeforeExitCallback(({ requestedCode, isFirstExit }) =>
      callback({ requestedCode, isFirstExit } as LoggerExitRequest),
    );
  }
}

describe('LifecycleManager - logger exit with a wrapped beforeExitCallback', () => {
  test('a request that carries no exitState still stops the components and completes the exit', async () => {
    const logger = new StatelessRequestLogger({
      sinks: [new ArraySink()],
      callProcessExit: false,
    });
    const manager = new LifecycleManager({
      logger,
      enableLoggerExitHook: true,
      shutdownWarningTimeoutMS: -1,
    });
    await manager.registerComponent(new Plain(logger, 'a'));
    await manager.startAllComponents();
    const completed = recordExitCompleted(logger);

    logger.exit(3);
    await waitFor(() => completed.length === 1);
    expect(completed).toEqual([3]);
    expect(manager.isComponentRunning('a')).toBe(false);
  });

  test('a request a wrapper passes on while its exit closes the sinks runs no second shutdown', async () => {
    const gate = deferred();
    const { sink, release } = gatedSink();
    let heldRequests = 0;

    // Holds back the first request it is given, and passes it on unchanged once released.
    class DelayingLogger extends Logger {
      public override setBeforeExitCallback(
        callback: Parameters<Logger['setBeforeExitCallback']>[0],
      ): void {
        if (callback === undefined) {
          super.setBeforeExitCallback(undefined);
          return;
        }
        super.setBeforeExitCallback(async (request) => {
          if (heldRequests++ === 0) {
            await gate.promise;
          }
          return await callback(request);
        });
      }
    }

    const logger = new DelayingLogger({
      sinks: [sink],
      callProcessExit: false,
    });
    const manager = new LifecycleManager({
      logger,
      enableLoggerExitHook: true,
      shutdownWarningTimeoutMS: -1,
    });
    await manager.registerComponent(new Plain(logger, 'a'));
    await manager.startAllComponents();
    let shutdowns = 0;
    manager.on('lifecycle-manager:shutdown-initiated', () => {
      shutdowns++;
    });

    logger.exit(0);
    logger.exit(1);
    await waitFor(() => logger.isFinishingExit);
    gate.resolve();
    await sleep(20);
    expect(shutdowns).toBe(1);
    release();
    await waitFor(() => !logger.isFinishingExit);
  });

  test('a request a wrapper passes on after its exit completed stops nothing started since', async () => {
    const gate = deferred();
    let heldRequests = 0;

    // Holds back the first request it is given, and passes it on unchanged once released.
    class DelayingLogger extends Logger {
      public override setBeforeExitCallback(
        callback: Parameters<Logger['setBeforeExitCallback']>[0],
      ): void {
        if (callback === undefined) {
          super.setBeforeExitCallback(undefined);
          return;
        }
        super.setBeforeExitCallback(async (request) => {
          if (heldRequests++ === 0) {
            await gate.promise;
          }
          return await callback(request);
        });
      }
    }

    const logger = new DelayingLogger({
      sinks: [new ArraySink()],
      callProcessExit: false,
    });
    const manager = new LifecycleManager({
      logger,
      enableLoggerExitHook: true,
      shutdownWarningTimeoutMS: -1,
    });
    await manager.registerComponent(new Plain(logger, 'a'));
    await manager.startAllComponents();
    const completed = recordExitCompleted(logger);

    logger.exit(0);
    logger.exit(1);
    await waitFor(() => completed.length === 1);
    expect(manager.isComponentRunning('a')).toBe(false);
    expect((await manager.startComponent('a')).success).toBe(true);

    gate.resolve();
    await sleep(20);
    expect(manager.isComponentRunning('a')).toBe(true);
    expect(manager.getSystemState()).not.toBe('shutting-down');
    await manager.stopAllComponents();
  });
});

test('the logger exit hook hands a stopAllComponents() override a copy of shutdownOptions', async () => {
  const seen: unknown[] = [];

  class Overriding extends LifecycleManager {
    public override stopAllComponents(
      ...args: Parameters<LifecycleManager['stopAllComponents']>
    ): ReturnType<LifecycleManager['stopAllComponents']> {
      seen.push(args[0]);
      return super.stopAllComponents(...args);
    }
  }

  const logger = new Logger({
    sinks: [new ArraySink()],
    callProcessExit: false,
  });
  const manager = new Overriding({
    logger,
    enableLoggerExitHook: true,
    shutdownWarningTimeoutMS: -1,
    shutdownOptions: { timeoutMS: 1234, keepStuckDependencies: false },
  });
  await manager.registerComponent(new Plain(logger, 'a'));
  await manager.startAllComponents();
  const completed = recordExitCompleted(logger);

  logger.exit(0);
  await waitFor(() => completed.length === 1);

  expect(seen).toHaveLength(1);
  expect(seen[0]).toMatchObject({
    timeoutMS: 1234,
    keepStuckDependencies: false,
  });
  // A copy: an override may change it, where the manager's own options are frozen.
  expect(seen[0]).not.toBe(coreOf(manager).config.shutdownOptions);
  expect(Object.isFrozen(seen[0])).toBe(false);
});

test('an endsProcessOnExit getter that exits while the hook reads it does not re-enter the hook', async () => {
  const exits: unknown[] = [];
  const exitSpy = spyOn(process, 'exit').mockImplementation(((
    code?: number,
  ) => {
    exits.push(code);
  }) as typeof process.exit);

  try {
    let isArmed = false;
    let getterRequests = 0;

    class RequestingLogger extends Logger {
      public override get endsProcessOnExit(): boolean {
        // Requests on every read, up to a cap that keeps a regression finite.
        if (isArmed && getterRequests < 50) {
          getterRequests++;
          this.exit(19);
        }
        return true;
      }
    }

    const logger = new RequestingLogger({
      sinks: [new ArraySink()],
      callProcessExit: true,
    });
    const manager = new LifecycleManager({
      logger,
      enableLoggerExitHook: true,
      shutdownWarningTimeoutMS: -1,
    });
    await manager.registerComponent(new Plain(logger, 'a'));
    await manager.startAllComponents();

    logger.exit(0);
    await waitFor(() => exits.length === 1 && !logger.isFinishingExit);

    // A later exit, after the stubbed process.exit() returned.
    const called: unknown[] = [];
    logger.on<{ eventType: string; code: number }>('logger', (event) => {
      if (event.eventType === 'exit-called') {
        called.push(event.code);
      }
    });
    isArmed = true;
    logger.exit(0);
    await waitFor(() => exits.length === 2);

    expect(called.length).toBeLessThanOrEqual(3);
    expect(exits).toEqual([0, 19]);
  } finally {
    exitSpy.mockRestore();
  }
});
