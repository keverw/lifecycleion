import { expect, test } from 'bun:test';
import { sleep } from '../sleep';
import { Logger } from '../logger';
import { ArraySink } from '../logger/sinks/array';
import { LifecycleManager } from './lifecycle-manager';
import { Plain } from './test-helpers';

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
