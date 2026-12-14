import { expect, test } from 'bun:test';
import { deferred, fakeSignals, Plain, setup } from './test-helpers';

// `optional` times out on its own startup timeout; `dependent` (which needs it) starts
// anyway, and `optional`'s late start completes while `dependent` is still starting, so
// its cleanup leaves it running for that dependent.
async function lateOptionalUnderDependent(options: {
  dependentFails: boolean;
  attachSignalsOnStart?: boolean;
}) {
  const { logger, manager } = setup(
    options.attachSignalsOnStart ? { attachSignalsOnStart: true } : {},
  );
  const signals = fakeSignals(manager);
  const optional = new Plain(logger, 'optional');
  Object.defineProperty(optional, 'optional', { value: true });
  Object.assign(optional, { startupTimeoutMS: 20 });
  const optionalGate = deferred();
  optional.start = () => optionalGate.promise;
  const dependent = new Plain(logger, 'dependent', ['optional']);
  const dependentEntered = deferred();
  const dependentGate = deferred();
  dependent.start = () => {
    dependentEntered.resolve();
    return dependentGate.promise;
  };
  await manager.registerComponent(optional);
  await manager.registerComponent(dependent);

  const startup = manager.startAllComponents();
  await dependentEntered.promise;
  optionalGate.resolve();
  await new Promise((resolve) => setTimeout(resolve, 20));
  if (options.dependentFails) {
    dependentGate.reject(new Error('dependent failed'));
  } else {
    dependentGate.resolve();
  }
  const result = await startup;
  await new Promise((resolve) => setTimeout(resolve, 20));
  return { logger, manager, signals, result };
}

test('a startup rolled back for a required failure stops a late optional start it kept up for that dependent', async () => {
  const { logger, manager, result } = await lateOptionalUnderDependent({
    dependentFails: true,
  });
  try {
    expect(result.code).toBe('required_component_failed');
    expect(manager.isComponentRunning('optional')).toBe(false);
    expect((await manager.startAllComponents()).code).not.toBe('partial_state');
  } finally {
    await manager.stopAllComponents();
    await logger.close();
  }
});

test('a late optional start kept up for its dependent leaves signals attached under attachSignalsOnStart', async () => {
  const { logger, manager, signals, result } = await lateOptionalUnderDependent(
    {
      dependentFails: false,
      attachSignalsOnStart: true,
    },
  );
  try {
    expect(result.success).toBe(true);
    expect(manager.isComponentRunning('dependent')).toBe(true);
    expect(signals.isAttached()).toBe(true);
  } finally {
    await manager.stopAllComponents();
    await logger.close();
  }
});
