import { afterEach, beforeEach, expect, test } from 'bun:test';
import { Logger } from '../logger';
import { LifecycleManager } from './lifecycle-manager';
import {
  claimReports,
  fakeAttachedSignals,
  Plain,
  setup,
} from './test-helpers';

// TypeScript accepts an `async` override of a `void` hook. The manager does not wait for
// one, but its rejection is reported on the global 'error' channel rather than left
// unhandled, and the operation's result is the one its synchronous part produced.

const unhandled: unknown[] = [];
const onUnhandled = (reason: unknown): void => {
  unhandled.push(reason);
};

beforeEach(() => {
  unhandled.length = 0;
  process.on('unhandledRejection', onUnhandled);
});

afterEach(() => {
  process.off('unhandledRejection', onUnhandled);
});

// The report names the hook; the rejection itself travels on `cause`.
function hasReport(reports: unknown[], text: string): boolean {
  return reports.some(
    (report) =>
      ((report as Error).cause as Error | undefined)?.message === text,
  );
}

async function settleReports(): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, 5));
}

function rejectAfter(run: () => void, message: string): () => Promise<void> {
  // eslint-disable-next-line @typescript-eslint/require-await
  return async (): Promise<void> => {
    run();
    throw new Error(message);
  };
}

test.each([
  ['_markRegistered', 'registerComponent'],
  ['_setUnexpectedStopHandler', 'startComponent'],
  ['_clearUnexpectedStopHandler', 'stopComponent'],
  ['_markUnregistered', 'unregisterComponent'],
] as const)(
  'an async %s that rejects is reported and %s still succeeds',
  async (hook, operation) => {
    const { logger, manager } = setup();
    const a = new Plain(logger, 'a');
    const original = (a[hook] as (...args: unknown[]) => void).bind(a);
    Object.assign(a, {
      [hook]: (...args: unknown[]): Promise<void> =>
        rejectAfter(() => original(...args), `${hook} rejected`)(),
    });

    const { reports, release } = claimReports();
    let isSuccess: boolean;

    try {
      if (operation !== 'registerComponent') {
        await manager.registerComponent(a);
      }
      if (operation === 'stopComponent') {
        await manager.startComponent('a');
      }
      const result =
        operation === 'registerComponent'
          ? await manager.registerComponent(a)
          : await manager[operation]('a');
      isSuccess = result.success;
      await settleReports();
    } finally {
      release();
      await manager.stopAllComponents();
      await logger.close();
    }

    expect(isSuccess).toBe(true);
    expect(hasReport(reports, `${hook} rejected`)).toBe(true);
    expect(unhandled).toEqual([]);
  },
);

test('an async attachSignals that rejects under attachSignalsOnStart is reported', async () => {
  const { logger, manager } = setup({ attachSignalsOnStart: true });
  await manager.registerComponent(new Plain(logger, 'a'));
  // eslint-disable-next-line @typescript-eslint/no-misused-promises -- the async override under test
  manager.attachSignals = rejectAfter(() => {}, 'attach rejected');

  const { reports, release } = claimReports();
  let isSuccess: boolean;

  try {
    isSuccess = (await manager.startAllComponents()).success;
    await settleReports();
  } finally {
    release();
    await manager.stopAllComponents();
    await logger.close();
  }

  expect(isSuccess).toBe(true);
  expect(hasReport(reports, 'attach rejected')).toBe(true);
  expect(unhandled).toEqual([]);
});

test('an async detachSignals that rejects after the last stop is reported', async () => {
  const { logger, manager } = setup({ detachSignalsOnStop: true });
  await manager.registerComponent(new Plain(logger, 'a'));
  await manager.startComponent('a');
  fakeAttachedSignals(manager);
  // eslint-disable-next-line @typescript-eslint/no-misused-promises -- the async override under test
  manager.detachSignals = rejectAfter(() => {}, 'detach rejected');

  const { reports, release } = claimReports();
  let isSuccess: boolean;

  try {
    isSuccess = (await manager.stopComponent('a')).success;
    await settleReports();
  } finally {
    release();
    await logger.close();
  }

  expect(isSuccess).toBe(true);
  expect(hasReport(reports, 'detach rejected')).toBe(true);
  expect(unhandled).toEqual([]);
});

test.each(['attachSignals', 'detachSignals'] as const)(
  'an async %s that rejects when a component calls it through its handle is reported',
  async (method) => {
    const { logger, manager } = setup();
    const a = new Plain(logger, 'a');
    await manager.registerComponent(a);
    // eslint-disable-next-line @typescript-eslint/no-misused-promises -- the async override under test
    manager[method] = rejectAfter(() => {}, `${method} rejected`);

    const { reports, release } = claimReports();

    try {
      (
        a as unknown as { lifecycle: Record<typeof method, () => void> }
      ).lifecycle[method]();
      await settleReports();
    } finally {
      release();
      await logger.close();
    }

    expect(hasReport(reports, `${method} rejected`)).toBe(true);
    expect(unhandled).toEqual([]);
  },
);

test('an async enableLoggerExitHook that rejects in the constructor is reported', async () => {
  class AsyncHookManager extends LifecycleManager {
    // eslint-disable-next-line @typescript-eslint/require-await, @typescript-eslint/no-misused-promises -- the async override under test
    public override async enableLoggerExitHook(): Promise<void> {
      throw new Error('exit hook rejected');
    }
  }
  const { logger } = setup();
  const { reports, release } = claimReports();

  try {
    new AsyncHookManager({ logger, enableLoggerExitHook: true });
    await settleReports();
  } finally {
    release();
    await logger.close();
  }

  expect(hasReport(reports, 'exit hook rejected')).toBe(true);
  expect(unhandled).toEqual([]);
});

test('an async setBeforeExitCallback of the logger that rejects is reported', async () => {
  class AsyncSetterLogger extends Logger {
    // eslint-disable-next-line @typescript-eslint/require-await, @typescript-eslint/no-misused-promises -- the async override under test
    public override async setBeforeExitCallback(): Promise<void> {
      throw new Error('setter rejected');
    }
  }
  const logger = new AsyncSetterLogger({ callProcessExit: false });
  const { reports, release } = claimReports();

  try {
    new LifecycleManager({ logger, enableLoggerExitHook: true });
    await settleReports();
  } finally {
    release();
    await logger.close();
  }

  expect(hasReport(reports, 'setter rejected')).toBe(true);
  expect(unhandled).toEqual([]);
});
