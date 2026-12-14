import { expect, test } from 'bun:test';
import { DependencyCycleError } from './errors';
import { claimReports, deferred, Plain, setup } from './test-helpers';
import type { LifecycleManagerEventMap } from './events';
import type { RegisterComponentResult } from './types';

type RegisteredPayload = LifecycleManagerEventMap['component:registered'];
type RejectedPayload =
  LifecycleManagerEventMap['component:registration-rejected'];

function expectRegistrationShape(result: RegisterComponentResult): void {
  expect(result.action).toBe('register');
  for (const key of [
    'requestedPosition',
    'actualPosition',
    'manualPositionRespected',
    'targetFound',
  ]) {
    expect(Object.keys(result)).not.toContain(key);
  }
  if (result.autoStartDeferred !== true) {
    expect(Object.keys(result)).not.toContain('autoStartDeferred');
  }
}

test('successful registration omits insertion metadata', async () => {
  const { logger, manager } = setup();
  const result = await manager.registerComponent(new Plain(logger, 'a'));
  expect(result).toMatchObject({
    success: true,
    registered: true,
    componentName: 'a',
    registrationIndexBefore: null,
    registrationIndexAfter: 0,
    startupOrder: ['a'],
  });
  expectRegistrationShape(result);
});

test('refused registration omits insertion metadata and preserves the refusal', async () => {
  const { logger, manager } = setup();
  const component = new Plain(logger, 'a');
  await manager.registerComponent(component);
  const result = await manager.registerComponent(component);
  expect(result).toMatchObject({
    success: false,
    registered: false,
    componentName: 'a',
    code: 'duplicate_instance',
  });
  expectRegistrationShape(result);
});

test('crashed registration omits insertion metadata and preserves its error', async () => {
  const { logger, manager } = setup();
  const component = new Plain(logger, 'a');
  const error = new Error('getName failed');
  component.getName = (): string => {
    throw error;
  };
  const { release } = claimReports();
  try {
    const result = await manager.registerComponent(component);
    expect(result).toMatchObject({
      success: false,
      registered: false,
      code: 'operation_crashed',
    });
    expect(result.error).toBe(error);
    expectRegistrationShape(result);
  } finally {
    release();
  }
});

test('registration preserves deferred auto-start without insertion metadata', async () => {
  const { logger, manager } = setup();
  const component = new Plain(logger, 'a');
  const entered = deferred();
  const gate = deferred();
  component.start = (): Promise<void> => {
    entered.resolve();
    return gate.promise;
  };
  await manager.registerComponent(component);
  const startup = manager.startAllComponents();
  await entered.promise;
  try {
    const result = await manager.registerComponent(new Plain(logger, 'b'), {
      autoStart: true,
    });
    expect(result).toMatchObject({
      success: true,
      registered: true,
      autoStartDeferred: true,
      autoStartAttempted: false,
    });
    expectRegistrationShape(result);
  } finally {
    gate.resolve();
    await startup;
    await manager.stopAllComponents();
  }
});

test('insertion still returns its position metadata', async () => {
  const { logger, manager } = setup();
  const result = await manager.insertComponentAt(new Plain(logger, 'a'), 'end');
  expect(result).toMatchObject({
    action: 'insert',
    success: true,
    requestedPosition: { position: 'end' },
    actualPosition: { index: 0 },
    manualPositionRespected: true,
  });
});

test('a component:registered listener that edits its payload does not change the result', async () => {
  const { logger, manager } = setup();
  await manager.registerComponent(new Plain(logger, 'a'));
  manager.on('component:registered', (event: RegisteredPayload) => {
    event.startupOrder?.push('evil');
    if (event.actualPosition) {
      event.actualPosition.index = 999;
    }
  });

  try {
    const result = await manager.insertComponentAt(
      new Plain(logger, 'b'),
      'end',
    );
    expect(result.startupOrder).toEqual(['a', 'b']);
    expect(result.actualPosition?.index).toBe(1);
  } finally {
    await logger.close();
  }
});

test('a component:registration-rejected listener that edits its payload does not change the result', async () => {
  const { logger, manager } = setup();
  await manager.registerComponent(new Plain(logger, 'a', ['b']));
  manager.on('component:registration-rejected', (event: RejectedPayload) => {
    event.startupOrder?.push('evil');
    event.cycle?.push('evil');
  });

  try {
    const result = await manager.registerComponent(
      new Plain(logger, 'b', ['a']),
    );
    expect(result.code).toBe('dependency_cycle');
    expect(result.startupOrder).toEqual(['a']);
    expect(result.error).toBeInstanceOf(DependencyCycleError);
    expect(
      (result.error as DependencyCycleError).additionalInfo.cycle,
    ).not.toContain('evil');
  } finally {
    await logger.close();
  }
});

test('an insert position whose toString throws is refused as invalid_position', async () => {
  const { logger, manager } = setup();
  const position = {
    toString(): string {
      throw new Error('toString exploded');
    },
  };

  try {
    const result = await manager.insertComponentAt(
      new Plain(logger, 'a'),
      position as unknown as 'end',
    );
    expect(result.code).toBe('invalid_position');
    expect(result.reason).toContain('Invalid insert position: object');
  } finally {
    await logger.close();
  }
});

test('an insertion whose component a listener unregisters and inserts again does not report the new position', async () => {
  const { logger, manager } = setup();
  await manager.registerComponent(new Plain(logger, 'b'));
  const a = new Plain(logger, 'a');
  a.start = () => Promise.reject(new Error('a failed'));
  let reinserted: Promise<unknown> | undefined;
  manager.on('component:start-failed', ({ name }: { name: string }) => {
    if (name === 'a' && reinserted === undefined) {
      void manager.unregisterComponent('a');
      reinserted = manager.insertComponentAt(a, 'end');
    }
  });

  try {
    const result = await manager.insertComponentAt(a, 'start', undefined, {
      autoStart: true,
    });
    await reinserted;
    expect(manager.getComponentNames()).toEqual(['b', 'a']);
    expect(result.registrationIndexAfter).toBeNull();
    expect(result.actualPosition).toBeUndefined();
  } finally {
    await logger.close();
  }
});
