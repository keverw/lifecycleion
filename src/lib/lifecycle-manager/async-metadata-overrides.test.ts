import { afterEach, beforeEach, expect, test } from 'bun:test';
import { Plain, setup } from './test-helpers';

// A component's metadata methods are synchronous: the manager never waits for one. An
// accidentally `async` override answers a promise, which the manager refuses or ignores
// - and observes, so its rejection is not left unhandled.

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

async function settle(): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, 5));
}

function rejected(): Promise<never> {
  return Promise.reject(new Error('metadata rejected'));
}

test.each([
  ['getDependencies', 'registerComponent'],
  ['getName', 'registerComponent'],
  ['_isRegisteredWithManager', 'registerComponent'],
  ['isOptional', 'startAllComponents'],
  ['onStartupAborted', 'registerComponent'],
] as const)(
  'a %s that answers a rejected promise leaves no unhandled rejection after %s',
  async (member, operation) => {
    const { logger, manager } = setup();
    const a = new Plain(logger, 'a');
    if (operation === 'startAllComponents') {
      // Optionality is read for a member whose start fails.
      a.start = (): Promise<void> => Promise.reject(new Error('start failed'));
      await manager.registerComponent(a);
    }
    if (member === 'onStartupAborted') {
      // A removed hook, read as a property: a getter answering a rejected promise.
      Object.defineProperty(a, member, { get: rejected, configurable: true });
    } else {
      Object.assign(a, { [member]: rejected });
    }

    try {
      await (operation === 'registerComponent'
        ? manager.registerComponent(a)
        : manager.startAllComponents());
      await settle();
      expect(unhandled).toEqual([]);
    } finally {
      await manager.stopAllComponents();
      await logger.close();
    }
  },
);
