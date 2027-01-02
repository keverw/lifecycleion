import { describe, expect, test, beforeEach, mock, spyOn } from 'bun:test';
import { Logger } from '../logger';
import { ArraySink } from '../logger/sinks/array';
import { BaseComponent } from './base-component';
import { LifecycleManager } from './lifecycle-manager';
import {
  InvalidComponentNameError,
  ComponentRegistrationError,
  DependencyCycleError,
  MissingDependencyError,
  ComponentStartupError,
  ComponentStartTimeoutError,
  ComponentStartObservationError,
  ComponentStopTimeoutError,
  ComponentForceTimeoutError,
  ForceShutdownSupersededError,
  StartupInterruptedByShutdownError,
  StartupTimeoutError,
  ComponentNotFoundError,
  lifecycleManagerErrPrefix,
  lifecycleManagerErrTypes,
  lifecycleManagerErrCodes,
} from './errors';
import type { LifecycleManagerEventMap } from './events';
import { testMS } from '../internal/time-test-utils';
import { sleep } from '../sleep';
import { coreOf, deferred, holdStop } from './test-helpers';
import {
  TestComponent,
  SlowStartComponent,
  SlowStopComponent,
  FailingStartComponent,
  FailingStopComponent,
  HealthyComponent,
  UnhealthyComponent,
  waitFor,
} from './test-components';

// cspell:ignore Renamable Reloadable Unregistration unregistration

const requireDefined = <T>(value: T | null | undefined, label: string): T => {
  expect(value).toBeDefined();
  expect(value).not.toBeNull();
  if (value === null || value === undefined) {
    throw new Error(`${label} should be defined`);
  }
  return value;
};

test.each(['restart', 'replace'] as const)(
  'a bulk startup timeout permits a replacement, not a restart, while the abandoned start remains unresolved (%s)',
  async (operation) => {
    const logger = new Logger({ sinks: [], callProcessExit: false });
    // Long enough that the bulk start reaches the component's start() before its
    // deadline even on a slow runner: the deadline is set before the start loop, and one
    // that passes first starts nothing.
    const manager = new LifecycleManager({ logger, startupTimeoutMS: 200 });
    const first = Promise.withResolvers<void>();
    class Recoverable extends BaseComponent {
      public calls = 0;
      public stops = 0;
      /** Set for the bulk start only, so no later start can be handed the held one. */
      public isHeld = false;
      public start() {
        this.calls++;
        if (this.isHeld) {
          this.isHeld = false;
          return first.promise;
        }
        return Promise.resolve();
      }
      public stop() {
        this.stops++;
      }
    }
    const component = new Recoverable(logger, {
      name: 'recoverable',
      startupTimeoutMS: 0,
      ownsLateStartCleanup: true,
    });
    await manager.registerComponent(component);
    component.isHeld = true;
    expect((await manager.startAllComponents()).timedOut).toBe(true);
    component.isHeld = false;
    // The bulk start reached start(), so an abandoned start is what the rest exercises.
    expect(component.calls).toBe(1);
    await sleep(30);
    if (operation === 'restart') {
      // One `start()` at a time: the same instance waits for its abandoned start.
      expect((await manager.startComponent('recoverable')).code).toBe(
        'component_already_starting',
      );
    } else {
      expect((await manager.unregisterComponent('recoverable')).success).toBe(
        true,
      );
      const replacement = new Recoverable(logger, {
        name: 'recoverable',
        ownsLateStartCleanup: true,
      });
      replacement.calls = 1;
      await manager.registerComponent(replacement);
      expect((await manager.startComponent('recoverable')).success).toBe(true);
    }
    first.resolve();
    await sleep(10);
    // The replacement is up; the restart was refused, and the component owns the late
    // start's cleanup, so nothing is up for the original.
    expect(manager.isComponentRunning('recoverable')).toBe(
      operation === 'replace',
    );
    expect(component.stops).toBe(0);
    await manager.stopAllComponents();
  },
);

describe('LifecycleManager - BaseComponent', () => {
  test('late startup cleanup refuses a stopped-listener restart or replacement until recovery ends', async () => {
    const logger = new Logger({ sinks: [], callProcessExit: false });
    const manager = new LifecycleManager({
      logger,
      startupTimeoutMS: testMS(20),
    });
    const startup = Promise.withResolvers<void>();
    const stopped = Promise.withResolvers<void>();
    class LateComponent extends BaseComponent {
      public start() {
        return startup.promise;
      }
      public stop() {}
    }
    const component = new LateComponent(logger, {
      name: 'late',
      startupTimeoutMS: 0,
    });
    let restart:
      Promise<Awaited<ReturnType<typeof manager.startComponent>>> | undefined;
    let unregister:
      | Promise<Awaited<ReturnType<typeof manager.unregisterComponent>>>
      | undefined;
    manager.on<LifecycleManagerEventMap['component:stopped']>(
      'component:stopped',
      ({ name }) => {
        if (name === 'late') {
          restart = manager.startComponent(name);
          unregister = manager.unregisterComponent(name);
          stopped.resolve();
        }
      },
    );
    await manager.registerComponent(component);
    expect((await manager.startAllComponents()).timedOut).toBe(true);
    startup.resolve();
    await stopped.promise;
    expect((await requireDefined(restart, 'restart refusal')).code).toBe(
      'component_already_stopping',
    );
    expect((await requireDefined(unregister, 'unregister refusal')).code).toBe(
      'bulk_operation_in_progress',
    );
    await sleep(10);
    expect(manager.getComponentStatus('late')?.state).toBe(
      'starting-timed-out',
    );
    expect((await manager.unregisterComponent('late')).success).toBe(true);
    await logger.close();
  });

  test('late startup cleanup blocks recovery only until its stop finishes', async () => {
    const logger = new Logger({ sinks: [], callProcessExit: false });
    const manager = new LifecycleManager({
      logger,
      startupTimeoutMS: testMS(20),
    });
    const startup = Promise.withResolvers<void>();
    const cleanup = Promise.withResolvers<void>();
    const stopping = Promise.withResolvers<void>();
    class LateComponent extends BaseComponent {
      public start() {
        return startup.promise;
      }
      public stop() {
        stopping.resolve();
        return cleanup.promise;
      }
    }
    await manager.registerComponent(
      new LateComponent(logger, { name: 'late', startupTimeoutMS: 0 }),
    );
    expect((await manager.startAllComponents()).timedOut).toBe(true);
    await sleep(30);
    startup.resolve();
    await stopping.promise;
    expect((await manager.startComponent('late')).success).toBe(false);
    expect((await manager.unregisterComponent('late')).success).toBe(false);
    cleanup.resolve();
    await sleep(10);
    expect((await manager.unregisterComponent('late')).success).toBe(true);
  });
  let logger: Logger;
  let arraySink: ArraySink;

  beforeEach(() => {
    arraySink = new ArraySink();
    logger = new Logger({
      sinks: [arraySink],
      callProcessExit: false,
    });
  });

  test.each([false, true])(
    'component-scoped getValue forwards availability options (stalled=%p)',
    async (isStalled) => {
      const manager = new LifecycleManager({ logger });
      class Provider extends BaseComponent {
        public async start() {}
        public async stop() {
          if (isStalled) {
            await new Promise(() => {});
          }
        }
        public getValue<T>(_key: string, from: string | null) {
          return { found: true, value: from as T };
        }
      }
      class Reader extends BaseComponent {
        public async start() {}
        public async stop() {}
        public read(allow: boolean) {
          return this.lifecycle.getValue('provider', 'status', {
            includeStopped: allow && !isStalled,
            includeStalled: allow && isStalled,
          });
        }
      }
      const reader = new Reader(logger, { name: 'reader', dependencies: [] });
      await manager.registerComponent(
        new Provider(logger, {
          name: 'provider',
          dependencies: [],
          shutdownGracefulTimeoutMS: 10,
          shutdownForceTimeoutMS: 10,
        }),
      );
      await manager.registerComponent(reader);
      await manager.startAllComponents();
      await manager.stopComponent('provider');
      expect(reader.read(false).found).toBe(false);
      expect(reader.read(true)).toMatchObject({
        found: true,
        componentRunning: false,
        handlerImplemented: true,
        value: 'reader',
        code: 'found',
      });
      await manager.stopComponent('reader');
    },
  );

  test('running siblings remain messageable until their own teardown during bulk shutdown', async () => {
    const manager = new LifecycleManager({ logger });
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    class Provider extends BaseComponent {
      public async start() {}
      public async stop() {}
      public onMessage<TData = unknown>() {
        return 'ok' as TData;
      }
      public getValue<T>() {
        return { found: true, value: 'ok' as T };
      }
    }
    class Dependent extends BaseComponent {
      public async start() {}
      public async stop() {
        entered.resolve();
        await release.promise;
      }
      public onMessage<TData = unknown>() {
        return 'unexpected' as TData;
      }
    }
    await manager.registerComponent(
      new Provider(logger, { name: 'provider', dependencies: [] }),
    );
    await manager.registerComponent(
      new Dependent(logger, { name: 'dependent', dependencies: ['provider'] }),
    );
    await manager.startAllComponents();
    const stopping = manager.stopAllComponents();
    await entered.promise;
    try {
      expect(manager.getValue('provider', 'status').found).toBe(true);
      expect(
        await manager.sendMessageToComponent('provider', {}),
      ).toMatchObject({
        code: 'sent',
        componentRunning: true,
        handlerImplemented: true,
        data: 'ok',
      });
      expect(
        await manager.sendMessageToComponent(
          'dependent',
          {},
          { includeStopped: true },
        ),
      ).toMatchObject({ code: 'stopped', componentRunning: false });
      const results = await manager.broadcastMessage(
        {},
        { includeStopped: true },
      );
      expect(results.some((r) => r.code === 'sent' && r.running)).toBe(true);
      expect(results.some((r) => r.code === 'stopped' && !r.running)).toBe(
        true,
      );
    } finally {
      release.resolve();
      await stopping;
    }
  });

  describe('BaseComponent - Name Validation', () => {
    test('should accept valid kebab-case names', () => {
      const validNames = [
        'database',
        'web-server',
        'api-gateway',
        'cache-redis',
        'api-gateway-v2',
        'service123',
        'my-service-1',
      ];

      for (const name of validNames) {
        expect(() => {
          new TestComponent(logger, { name });
        }).not.toThrow();
      }
    });

    test('should reject invalid component names', () => {
      const invalidNames = [
        'Database', // uppercase
        'web_server', // underscore
        'WebServer', // camelCase
        'MY-SERVICE', // uppercase
        '', // empty
        'my server', // space
        '-service', // starts with hyphen
        'service-', // ends with hyphen
        '123service', // starts with number
        'my--service', // double hyphen
      ];

      for (const name of invalidNames) {
        expect(() => {
          new TestComponent(logger, { name });
        }).toThrow(InvalidComponentNameError);
      }
    });

    test('should include name in error message', () => {
      try {
        new TestComponent(logger, { name: 'InvalidName' });
        expect(true).toBe(false); // Should not reach here
      } catch (error) {
        expect(error).toBeInstanceOf(InvalidComponentNameError);
        expect((error as InvalidComponentNameError).message).toContain(
          'InvalidName',
        );
        expect((error as InvalidComponentNameError).additionalInfo).toEqual({
          name: 'InvalidName',
        });
      }
    });
  });

  describe('BaseComponent - Default Timeout Values', () => {
    test('should apply default timeout values', () => {
      const component = new TestComponent(logger, { name: 'test' });

      expect(component.startupTimeoutMS).toBe(30000);
      expect(component.shutdownGracefulTimeoutMS).toBe(5000);
      expect(component.shutdownForceTimeoutMS).toBe(2000);
      expect(component.healthCheckTimeoutMS).toBe(5000);
      expect(component.signalTimeoutMS).toBe(5000);
    });

    test('should use custom timeout values when provided', () => {
      const component = new TestComponent(logger, {
        name: 'test',
        startupTimeoutMS: 10000,
        shutdownGracefulTimeoutMS: 8000,
        shutdownForceTimeoutMS: 3000,
        healthCheckTimeoutMS: 3000,
        signalTimeoutMS: 4000,
      });

      expect(component.startupTimeoutMS).toBe(10000);
      expect(component.shutdownGracefulTimeoutMS).toBe(8000);
      expect(component.shutdownForceTimeoutMS).toBe(3000);
      expect(component.healthCheckTimeoutMS).toBe(3000);
      expect(component.signalTimeoutMS).toBe(4000);
    });

    test('should allow disabling startup timeout with 0', () => {
      const component = new TestComponent(logger, {
        name: 'test',
        startupTimeoutMS: 0,
      });

      expect(component.startupTimeoutMS).toBe(0);
    });
  });

  describe('BaseComponent - Timeout Minimums', () => {
    test('should enforce minimum graceful timeout of 1000ms', () => {
      const component1 = new TestComponent(logger, {
        name: 'test1',
        shutdownGracefulTimeoutMS: 500,
      });
      expect(component1.shutdownGracefulTimeoutMS).toBe(1000);

      const component2 = new TestComponent(logger, {
        name: 'test2',
        shutdownGracefulTimeoutMS: 0,
      });
      expect(component2.shutdownGracefulTimeoutMS).toBe(1000);

      const component3 = new TestComponent(logger, {
        name: 'test3',
        shutdownGracefulTimeoutMS: 2000,
      });
      expect(component3.shutdownGracefulTimeoutMS).toBe(2000);
    });

    test('should enforce minimum force timeout of 500ms', () => {
      const component1 = new TestComponent(logger, {
        name: 'test1',
        shutdownForceTimeoutMS: 100,
      });
      expect(component1.shutdownForceTimeoutMS).toBe(500);

      const component2 = new TestComponent(logger, {
        name: 'test2',
        shutdownForceTimeoutMS: 0,
      });
      expect(component2.shutdownForceTimeoutMS).toBe(500);

      const component3 = new TestComponent(logger, {
        name: 'test3',
        shutdownForceTimeoutMS: 1000,
      });
      expect(component3.shutdownForceTimeoutMS).toBe(1000);
    });

    test('should clamp Infinity for graceful timeout', () => {
      const componentInf = new TestComponent(logger, {
        name: 'test-inf',
        shutdownGracefulTimeoutMS: Infinity,
      });
      expect(componentInf.shutdownGracefulTimeoutMS).toBe(2_147_483_647);
    });

    test('should clamp Infinity for force timeout', () => {
      const componentInf = new TestComponent(logger, {
        name: 'test-inf',
        shutdownForceTimeoutMS: Infinity,
      });
      expect(componentInf.shutdownForceTimeoutMS).toBe(2_147_483_647);
    });
  });

  describe('BaseComponent - Logger Creation', () => {
    test('should create scoped logger with component name', () => {
      const component = new TestComponent(logger, { name: 'database' });

      // Access the protected logger field through a type assertion
      const componentLogger = (component as any).logger;

      // Log a message and verify it has the service name
      componentLogger.info('Test message');

      expect(arraySink.logs.length).toBe(1);
      expect(arraySink.logs[0].serviceName).toBe('database');
      expect(arraySink.logs[0].message).toBe('Test message');
    });

    test('should create separate logger scopes for different components', () => {
      const component1 = new TestComponent(logger, { name: 'database' });
      const component2 = new TestComponent(logger, { name: 'web-server' });

      (component1 as any).logger.info('Database message');
      (component2 as any).logger.info('Web server message');

      expect(arraySink.logs.length).toBe(2);
      expect(arraySink.logs[0].serviceName).toBe('database');
      expect(arraySink.logs[1].serviceName).toBe('web-server');
    });
  });

  describe('BaseComponent - Dependencies', () => {
    test('should store dependencies', () => {
      const component = new TestComponent(logger, {
        name: 'api',
        dependencies: ['database', 'cache'],
      });

      expect(component.getDependencies()).toEqual(['database', 'cache']);
    });

    test('should default to empty dependencies array', () => {
      const component = new TestComponent(logger, { name: 'test' });

      expect(component.getDependencies()).toEqual([]);
    });

    test('should preserve dependency order', () => {
      const deps = ['service-a', 'service-b', 'service-c'];
      const component = new TestComponent(logger, {
        name: 'test',
        dependencies: deps,
      });

      expect(component.getDependencies()).toEqual(deps);
    });
  });

  describe('BaseComponent - Optional Flag', () => {
    test('should default to required (optional: false)', () => {
      const component = new TestComponent(logger, { name: 'test' });

      expect(component.isOptional()).toBe(false);
    });

    test('should respect optional: true', () => {
      const component = new TestComponent(logger, {
        name: 'test',
        optional: true,
      });

      expect(component.isOptional()).toBe(true);
    });

    test('should respect optional: false explicitly', () => {
      const component = new TestComponent(logger, {
        name: 'test',
        optional: false,
      });

      expect(component.isOptional()).toBe(false);
    });
  });

  describe('BaseComponent - Getters', () => {
    test('getName() should return component name', () => {
      const component = new TestComponent(logger, { name: 'my-service' });

      expect(component.getName()).toBe('my-service');
    });

    test('getDependencies() should return dependencies array', () => {
      const component = new TestComponent(logger, {
        name: 'test',
        dependencies: ['dep1', 'dep2'],
      });

      expect(component.getDependencies()).toEqual(['dep1', 'dep2']);
    });

    test('isOptional() should return optional flag', () => {
      const required = new TestComponent(logger, { name: 'required' });
      const optional = new TestComponent(logger, {
        name: 'optional',
        optional: true,
      });

      expect(required.isOptional()).toBe(false);
      expect(optional.isOptional()).toBe(true);
    });
  });

  describe('Error Classes', () => {
    test('InvalidComponentNameError should have correct properties', () => {
      const error = new InvalidComponentNameError({ name: 'Bad-Name' });

      expect(error).toBeInstanceOf(Error);
      expect(error.name).toBe('InvalidComponentNameError');
      expect(error.errPrefix).toBe('LifecycleManagerErr');
      expect(error.errType).toBe('Component');
      expect(error.errCode).toBe('InvalidName');
      expect(error.additionalInfo).toEqual({ name: 'Bad-Name' });
      expect(error.message).toContain('Bad-Name');
      expect(error.message).toContain('kebab-case');
    });

    test('ComponentRegistrationError should have correct properties', () => {
      const error = new ComponentRegistrationError('Duplicate name', {
        name: 'database',
      });

      expect(error).toBeInstanceOf(Error);
      expect(error.name).toBe('ComponentRegistrationError');
      expect(error.errPrefix).toBe('LifecycleManagerErr');
      expect(error.errType).toBe('Component');
      expect(error.errCode).toBe('RegistrationFailed');
      expect(error.message).toBe('Duplicate name');
      expect(error.additionalInfo).toEqual({ name: 'database' });
    });

    test('DependencyCycleError should have correct properties', () => {
      const cycle = ['a', 'b', 'c'];
      const error = new DependencyCycleError({ cycle });

      expect(error).toBeInstanceOf(Error);
      expect(error.name).toBe('DependencyCycleError');
      expect(error.errPrefix).toBe('LifecycleManagerErr');
      expect(error.errType).toBe('Dependency');
      expect(error.errCode).toBe('CyclicDependency');
      expect(error.additionalInfo).toEqual({ cycle });
      expect(error.message).toContain('a -> b -> c -> a');
    });

    test('MissingDependencyError should have correct properties', () => {
      const error = new MissingDependencyError({
        componentName: 'api',
        missingDependency: 'database',
      });

      expect(error).toBeInstanceOf(Error);
      expect(error.name).toBe('MissingDependencyError');
      expect(error.errPrefix).toBe('LifecycleManagerErr');
      expect(error.errType).toBe('Dependency');
      expect(error.errCode).toBe('NotFound');
      expect(error.message).toContain('api');
      expect(error.message).toContain('database');
    });

    test('ComponentStartupError should have correct properties', () => {
      const cause = new Error('Connection failed');
      const error = new ComponentStartupError(
        { componentName: 'database' },
        cause,
      );

      expect(error).toBeInstanceOf(Error);
      expect(error.name).toBe('ComponentStartupError');
      expect(error.errPrefix).toBe('LifecycleManagerErr');
      expect(error.errType).toBe('Component');
      expect(error.errCode).toBe('StartupFailed');
      expect(error.cause).toBe(cause);
      expect(error.message).toContain('database');
      expect(error.message).toContain('Connection failed');
    });

    test('StartupTimeoutError should have correct properties', () => {
      const error = new StartupTimeoutError({
        timeoutMS: 30000,
        startedCount: 3,
      });

      expect(error).toBeInstanceOf(Error);
      expect(error.name).toBe('StartupTimeoutError');
      expect(error.errPrefix).toBe('LifecycleManagerErr');
      expect(error.errType).toBe('Lifecycle');
      expect(error.errCode).toBe('StartupTimeout');
      expect(error.message).toContain('30000ms');
      expect(error.message).toContain('3 components');
    });

    test('ComponentNotFoundError should have correct properties', () => {
      const error = new ComponentNotFoundError({ componentName: 'cache' });

      expect(error).toBeInstanceOf(Error);
      expect(error.name).toBe('ComponentNotFoundError');
      expect(error.errPrefix).toBe('LifecycleManagerErr');
      expect(error.errType).toBe('Component');
      expect(error.errCode).toBe('NotFound');
      expect(error.message).toContain('cache');
    });

    // Every reason an abort signal the manager hands a hook can carry: each one an
    // `Error` subclass with its own `errCode`, so a listener can switch on it.
    test.each([
      [
        'ComponentStartTimeoutError',
        new ComponentStartTimeoutError({ componentName: 'db', timeoutMS: 10 }),
        'StartTimeout',
        { componentName: 'db', timeoutMS: 10 },
        'Component "db" start timed out after 10ms',
      ],
      [
        'StartupInterruptedByShutdownError',
        new StartupInterruptedByShutdownError({
          componentName: 'db',
          method: 'manual',
        }),
        'StartupInterrupted',
        { componentName: 'db', method: 'manual' },
        'Component "db" startup interrupted by shutdown (manual)',
      ],
      [
        'ComponentStartObservationError',
        new ComponentStartObservationError(
          { componentName: 'db' },
          new Error('boom'),
        ),
        'StartObservationFailed',
        { componentName: 'db' },
        'Component "db" start() returned a promise that could not be observed',
      ],
      [
        'ComponentStopTimeoutError',
        new ComponentStopTimeoutError({ componentName: 'db', timeoutMS: 20 }),
        'StopTimeout',
        { componentName: 'db', timeoutMS: 20 },
        'Component "db" stop timed out after 20ms',
      ],
      [
        'ComponentForceTimeoutError',
        new ComponentForceTimeoutError({ componentName: 'db', timeoutMS: 30 }),
        'ForceTimeout',
        { componentName: 'db', timeoutMS: 30 },
        'Force shutdown timed out',
      ],
      [
        'ForceShutdownSupersededError',
        new ForceShutdownSupersededError({ componentName: 'db' }),
        'ForceSuperseded',
        { componentName: 'db' },
        'Force shutdown superseded: component already stopped',
      ],
    ] as const)(
      '%s should have correct properties',
      (name, error, errCode, additionalInfo, message) => {
        expect(error).toBeInstanceOf(Error);
        expect(error.name).toBe(name);
        expect(error.errPrefix).toBe('LifecycleManagerErr');
        expect(error.errType).toBe('Component');
        expect(error.errCode).toBe(errCode);
        expect(lifecycleManagerErrCodes[errCode]).toBe(errCode);
        expect(error.additionalInfo).toEqual(additionalInfo);
        expect(error.message).toBe(message);
      },
    );

    test('error constants should be defined', () => {
      expect(lifecycleManagerErrPrefix).toBe('LifecycleManagerErr');

      expect(lifecycleManagerErrTypes.Component).toBe('Component');
      expect(lifecycleManagerErrTypes.Dependency).toBe('Dependency');
      expect(lifecycleManagerErrTypes.Lifecycle).toBe('Lifecycle');

      expect(lifecycleManagerErrCodes.InvalidName).toBe('InvalidName');
      expect(lifecycleManagerErrCodes.RegistrationFailed).toBe(
        'RegistrationFailed',
      );
      expect(lifecycleManagerErrCodes.CyclicDependency).toBe(
        'CyclicDependency',
      );
      expect(lifecycleManagerErrCodes.NotFound).toBe('NotFound');
      expect(lifecycleManagerErrCodes.StartupFailed).toBe('StartupFailed');
      expect(lifecycleManagerErrCodes.StartupTimeout).toBe('StartupTimeout');
    });
  });

  describe('LifecycleManager - Registration Results', () => {
    test('registerComponent() should return rich success result with startupOrder', async () => {
      const lifecycle = new LifecycleManager({ logger });
      const component = new TestComponent(logger, { name: 'database' });

      const result = await lifecycle.registerComponent(component);
      expect(result.success).toBe(true);
      expect(result.registered).toBe(true);
      expect(result.componentName).toBe('database');
      expect(result.action).toBe('register');
      expect(result.startupOrder).toEqual(['database']);
      expect(result.registrationIndexBefore).toBe(null);
      expect(result.registrationIndexAfter).toBe(0);
    });

    test('registerComponent() should return duplicate_name failure result', async () => {
      const lifecycle = new LifecycleManager({ logger });
      const component1 = new TestComponent(logger, { name: 'database' });
      const component2 = new TestComponent(logger, { name: 'database' });
      let rejectedPayload: any;

      lifecycle.on('component:registration-rejected', (data) => {
        rejectedPayload = data;
      });

      const result1 = await lifecycle.registerComponent(component1);
      expect(result1.success).toBe(true);

      const result2 = await lifecycle.registerComponent(component2);
      expect(result2.success).toBe(false);
      expect(result2.registered).toBe(false);
      expect(result2.code).toBe('duplicate_name');
      expect(result2.componentName).toBe('database');
      expect(result2.registrationIndexBefore).toBe(0);
      expect(result2.registrationIndexAfter).toBe(0);
      expect(result2.startupOrder).toEqual(['database']);
      expect(rejectedPayload?.name).toBe('database');
      expect(rejectedPayload?.reason).toBe('duplicate_name');
      expect(rejectedPayload?.message).toContain('already registered');
      expect(rejectedPayload?.registrationIndexBefore).toBe(0);
      expect(rejectedPayload?.registrationIndexAfter).toBe(0);
    });

    test('registerComponent() should reject duplicate instance even if renamed', async () => {
      class RenamableComponent extends TestComponent {
        public rename(newName: string): void {
          this.name = newName;
        }
      }

      const lifecycle = new LifecycleManager({ logger });
      const component = new RenamableComponent(logger, { name: 'database' });

      const result1 = await lifecycle.registerComponent(component);
      expect(result1.success).toBe(true);

      component.rename('database-copy');

      const result2 = await lifecycle.registerComponent(component);
      expect(result2.success).toBe(false);
      expect(result2.registered).toBe(false);
      expect(result2.code).toBe('duplicate_instance');
      expect(result2.componentName).toBe('database-copy');
    });

    test('registerComponent() should reject duplicate instance registered with another manager', async () => {
      const lifecycleA = new LifecycleManager({ logger });
      const lifecycleB = new LifecycleManager({ logger });
      const component = new TestComponent(logger, { name: 'database' });

      const resultA = await lifecycleA.registerComponent(component);
      expect(resultA.success).toBe(true);

      const resultB = await lifecycleB.registerComponent(component);
      expect(resultB.success).toBe(false);
      expect(resultB.registered).toBe(false);
      expect(resultB.code).toBe('duplicate_instance');
      expect(resultB.reason).toBe(
        'Component instance is already registered with another lifecycle manager.',
      );
    });

    test('unregisterComponent() should clear lifecycle reference and allow registration on another manager', async () => {
      const lifecycleA = new LifecycleManager({ logger });
      const lifecycleB = new LifecycleManager({ logger });
      const component = new TestComponent(logger, { name: 'database' });

      // Register with A
      const resultA1 = await lifecycleA.registerComponent(component);
      expect(resultA1.success).toBe(true);
      expect((component as any).lifecycle).toBeDefined();

      // Registering with B fails
      const resultB1 = await lifecycleB.registerComponent(component);
      expect(resultB1.success).toBe(false);

      // Unregister from A
      const unregResult = await lifecycleA.unregisterComponent('database');
      expect(unregResult.success).toBe(true);
      expect((component as any).lifecycle).toBeUndefined();

      // Registering with B now succeeds
      const resultB2 = await lifecycleB.registerComponent(component);
      expect(resultB2.success).toBe(true);
      expect((component as any).lifecycle).toBeDefined();
    });

    test('insertComponentAt() should reject duplicate instance even if renamed', async () => {
      class RenamableComponent extends TestComponent {
        public rename(newName: string): void {
          this.name = newName;
        }
      }

      const lifecycle = new LifecycleManager({ logger });
      const component = new RenamableComponent(logger, { name: 'database' });

      const result1 = await lifecycle.registerComponent(component);
      expect(result1.success).toBe(true);

      component.rename('database-copy');

      const result2 = await lifecycle.insertComponentAt(component, 'end');
      expect(result2.success).toBe(false);
      expect(result2.registered).toBe(false);
      expect(result2.code).toBe('duplicate_instance');
      expect(result2.componentName).toBe('database-copy');
    });

    test('registerComponent() should return dependency_cycle failure result and not register component', async () => {
      const lifecycle = new LifecycleManager({ logger });
      let rejectedPayload: any;

      lifecycle.on('component:registration-rejected', (data) => {
        rejectedPayload = data;
      });

      const a = new TestComponent(logger, { name: 'a', dependencies: ['b'] });
      const b = new TestComponent(logger, { name: 'b', dependencies: ['a'] });

      const resultA = await lifecycle.registerComponent(a);
      expect(resultA.success).toBe(true);
      expect(lifecycle.hasComponent('a')).toBe(true);

      const resultB = await lifecycle.registerComponent(b);
      expect(resultB.success).toBe(false);
      expect(resultB.registered).toBe(false);
      expect(resultB.code).toBe('dependency_cycle');
      expect(resultB.componentName).toBe('b');
      expect(resultB.registrationIndexBefore).toBe(null);
      expect(resultB.registrationIndexAfter).toBe(null);

      // Critically: 'b' must NOT be left in the registry/state maps.
      expect(lifecycle.hasComponent('b')).toBe(false);
      expect(lifecycle.getComponentStatus('b')).toBe(undefined);
      expect(lifecycle.getComponentNames()).toEqual(['a']);
      expect(resultB.startupOrder).toEqual(['a']);
      expect(rejectedPayload?.name).toBe('b');
      expect(rejectedPayload?.reason).toBe('dependency_cycle');
      expect(Array.isArray(rejectedPayload?.cycle)).toBe(true);
    });

    test('insertComponentAt() should return dependency_cycle failure result and not register component', async () => {
      const lifecycle = new LifecycleManager({ logger });

      const a = new TestComponent(logger, { name: 'a', dependencies: ['b'] });
      const b = new TestComponent(logger, { name: 'b', dependencies: ['a'] });

      const resultA = await lifecycle.registerComponent(a);
      expect(resultA.success).toBe(true);
      expect(lifecycle.hasComponent('a')).toBe(true);

      const resultB = await lifecycle.insertComponentAt(b, 'end');
      expect(resultB.success).toBe(false);
      expect(resultB.registered).toBe(false);
      expect(resultB.code).toBe('dependency_cycle');
      expect(resultB.componentName).toBe('b');
      expect(resultB.registrationIndexBefore).toBe(null);
      expect(resultB.registrationIndexAfter).toBe(null);

      // Critically: 'b' must NOT be left in the registry/state maps.
      expect(lifecycle.hasComponent('b')).toBe(false);
      expect(lifecycle.getComponentStatus('b')).toBe(undefined);
      expect(lifecycle.getComponentNames()).toEqual(['a']);
      expect(resultB.startupOrder).toEqual(['a']);
    });

    test('insertComponentAt() should return target_not_found failure result', async () => {
      const lifecycle = new LifecycleManager({ logger });
      const component = new TestComponent(logger, { name: 'api' });
      let rejectedPayload: any;

      lifecycle.on('component:registration-rejected', (data) => {
        rejectedPayload = data;
      });

      const result = await lifecycle.insertComponentAt(
        component,
        'before',
        'missing',
      );
      expect(result.success).toBe(false);
      expect(result.registered).toBe(false);
      expect(result.code).toBe('target_not_found');
      expect(result.targetFound).toBe(false);
      expect(result.componentName).toBe('api');
      expect(result.startupOrder).toEqual([]);
      // A refusal never applied a position; it is unknown, not dependency-reordered.
      expect(result.manualPositionRespected).toBeUndefined();
      expect(rejectedPayload?.reason).toBe('target_not_found');
      expect(rejectedPayload?.target).toBe('missing');
      expect(rejectedPayload?.targetFound).toBe(false);
    });

    test('insertComponentAt() should return invalid_position failure result for untyped callers', async () => {
      const lifecycle = new LifecycleManager({ logger });
      const component = new TestComponent(logger, { name: 'api' });
      let rejectedPayload: any;

      lifecycle.on('component:registration-rejected', (data) => {
        rejectedPayload = data;
      });

      const result = await (lifecycle as any).insertComponentAt(
        component,
        'weird',
      );
      expect(result.success).toBe(false);
      expect(result.registered).toBe(false);
      expect(result.code).toBe('invalid_position');
      expect(result.componentName).toBe('api');
      expect(result.startupOrder).toEqual([]);
      // A refusal never applied a position; it is unknown, not dependency-reordered.
      expect(result.manualPositionRespected).toBeUndefined();
      expect(result.requestedPosition.position).toBe('weird');
      expect(rejectedPayload?.reason).toBe('invalid_position');
      expect(rejectedPayload?.requestedPosition?.position).toBe('weird');
    });

    test('insertComponentAt() should report manualPositionRespected=false when dependencies override requested order', async () => {
      const lifecycle = new LifecycleManager({ logger });

      const database = new TestComponent(logger, { name: 'database' });
      const api = new TestComponent(logger, {
        name: 'api',
        dependencies: ['database'],
      });

      const dbResult = await lifecycle.registerComponent(database);
      expect(dbResult.success).toBe(true);

      const apiResult = await lifecycle.insertComponentAt(api, 'start');
      expect(apiResult.success).toBe(true);
      expect(apiResult.registered).toBe(true);

      // Even though we inserted API at the start of the registry list,
      // dependency constraints force database to start first.
      expect(apiResult.startupOrder).toEqual(['database', 'api']);
      expect(apiResult.manualPositionRespected).toBe(false);
    });

    test('getStartupOrder() should return success result with startupOrder', async () => {
      const lifecycle = new LifecycleManager({ logger });
      const database = new TestComponent(logger, { name: 'database' });
      const api = new TestComponent(logger, {
        name: 'api',
        dependencies: ['database'],
      });

      const dbResult = await lifecycle.registerComponent(database);
      expect(dbResult.success).toBe(true);

      const apiResult = await lifecycle.registerComponent(api);
      expect(apiResult.success).toBe(true);

      const orderResult = lifecycle.getStartupOrder();
      expect(orderResult.success).toBe(true);
      expect(orderResult.startupOrder).toEqual(['database', 'api']);
    });

    test('getStartupOrder() should return dependency_cycle result if registry contains a cycle', () => {
      const lifecycle = new LifecycleManager({ logger });
      const a = new TestComponent(logger, { name: 'a', dependencies: ['b'] });
      const b = new TestComponent(logger, { name: 'b', dependencies: ['a'] });

      // Inject the committed entries to exercise invalid registry handling.
      (lifecycle as any).state.components = [a, b];

      const orderResult = lifecycle.getStartupOrder();
      expect(orderResult.success).toBe(false);
      expect(orderResult.code).toBe('dependency_cycle');
      expect(orderResult.startupOrder).toEqual([]);
      expect(orderResult.error).toBeInstanceOf(DependencyCycleError);
    });
  });
});

describe('LifecycleManager - Registration & Individual Lifecycle', () => {
  let logger: Logger;
  let arraySink: ArraySink;

  beforeEach(() => {
    arraySink = new ArraySink();
    logger = new Logger({
      sinks: [arraySink],
      callProcessExit: false,
    });
  });

  describe('Registration Methods', () => {
    test('registerComponent should set lifecycle reference', async () => {
      const lifecycle = new LifecycleManager({ logger });
      const component = new TestComponent(logger, { name: 'test' });

      await lifecycle.registerComponent(component);

      expect((component as any).lifecycle).toBeDefined();
      expect((component as any).lifecycle).not.toBe(lifecycle); // It's a ComponentLifecycle, not the manager
      expect(typeof (component as any).lifecycle.startAllComponents).toBe(
        'function',
      );
      expect(typeof (component as any).lifecycle.sendMessageToComponent).toBe(
        'function',
      );
    });

    test('unregisterComponent should remove component from registry', async () => {
      const lifecycle = new LifecycleManager({ logger });
      const component = new TestComponent(logger, { name: 'test' });

      await lifecycle.registerComponent(component);
      expect(lifecycle.hasComponent('test')).toBe(true);

      const result = await lifecycle.unregisterComponent('test');
      expect(result.success).toBe(true);
      expect(result.componentName).toBe('test');
      expect(result.wasRegistered).toBe(true);
      expect(result.wasStopped).toBe(false);
      expect(lifecycle.hasComponent('test')).toBe(false);
    });

    test('unregisterComponent should return false for non-existent component', async () => {
      const lifecycle = new LifecycleManager({ logger });

      const result = await lifecycle.unregisterComponent('non-existent');
      expect(result.success).toBe(false);
      expect(result.componentName).toBe('non-existent');
      expect(result.wasRegistered).toBe(false);
      expect(result.wasStopped).toBe(false);
      expect(result.reason).toBe('Component not found');
    });

    test('unregisterComponent should reject running component without stopIfRunning', async () => {
      const lifecycle = new LifecycleManager({ logger });
      const component = new TestComponent(logger, { name: 'test' });

      await lifecycle.registerComponent(component);
      await lifecycle.startComponent('test');

      const result = await lifecycle.unregisterComponent('test', {
        stopIfRunning: false,
      });
      expect(result.success).toBe(false);
      expect(result.componentName).toBe('test');
      expect(result.wasRegistered).toBe(true);
      expect(result.wasStopped).toBe(false);
      expect(result.reason).toBe(
        'Component is running. Use stopIfRunning: true option or stop manually first',
      );
      expect(lifecycle.hasComponent('test')).toBe(true);
    });

    test('unregisterComponent should stop and remove component with stopIfRunning', async () => {
      const lifecycle = new LifecycleManager({ logger });
      const component = new TestComponent(logger, { name: 'test' });

      await lifecycle.registerComponent(component);
      await lifecycle.startComponent('test');
      expect(lifecycle.isComponentRunning('test')).toBe(true);

      const result = await lifecycle.unregisterComponent('test', {
        stopIfRunning: true,
      });
      expect(result.success).toBe(true);
      expect(result.componentName).toBe('test');
      expect(result.wasRegistered).toBe(true);
      expect(result.wasStopped).toBe(true);
      expect(lifecycle.hasComponent('test')).toBe(false);
      expect(component.stopCalled).toBe(true);
    });

    test('unregisterComponent should stop and remove component by default', async () => {
      const lifecycle = new LifecycleManager({ logger });
      const component = new TestComponent(logger, { name: 'test' });

      await lifecycle.registerComponent(component);
      await lifecycle.startComponent('test');
      expect(lifecycle.isComponentRunning('test')).toBe(true);

      // No options passed - should use default stopIfRunning: true
      const result = await lifecycle.unregisterComponent('test');
      expect(result.success).toBe(true);
      expect(result.componentName).toBe('test');
      expect(result.wasRegistered).toBe(true);
      expect(result.wasStopped).toBe(true);
      expect(lifecycle.hasComponent('test')).toBe(false);
      expect(component.stopCalled).toBe(true);
    });

    test('unregisterComponent should fail (and keep registered) if stopIfRunning stop errors', async () => {
      const lifecycle = new LifecycleManager({ logger });

      const component = new FailingStopComponent(
        logger,
        'failing',
        'Stop failed',
      );

      await lifecycle.registerComponent(component);
      await lifecycle.startComponent('failing');
      expect(lifecycle.isComponentRunning('failing')).toBe(true);

      const result = await lifecycle.unregisterComponent('failing', {
        stopIfRunning: true,
      });

      expect(result.success).toBe(false);
      expect(result.componentName).toBe('failing');
      expect(result.wasRegistered).toBe(true);
      expect(result.wasStopped).toBe(false);
      expect(result.reason).toBe('Stop failed');
      expect(result.stopFailureReason).toBe('error');

      // Critical: component should remain registered when stop fails.
      expect(lifecycle.hasComponent('failing')).toBe(true);

      const status = lifecycle.getComponentStatus('failing');
      const definedStatus = requireDefined(status, 'status');
      expect(definedStatus.state).toBe('stalled');
    });

    test('unregisterComponent should fail (and keep registered) if stopIfRunning stop times out (stalled)', async () => {
      const lifecycle = new LifecycleManager({ logger });

      const component = new SlowStopComponent(logger, 'slow-stop', 1500);

      await lifecycle.registerComponent(component);
      await lifecycle.startComponent('slow-stop');
      expect(lifecycle.isComponentRunning('slow-stop')).toBe(true);

      const result = await lifecycle.unregisterComponent('slow-stop', {
        stopIfRunning: true,
      });

      expect(result.success).toBe(false);
      expect(result.componentName).toBe('slow-stop');
      expect(result.wasRegistered).toBe(true);
      expect(result.wasStopped).toBe(false);
      expect(result.reason).toBe('Graceful shutdown timed out');
      expect(result.stopFailureReason).toBe('timeout');

      // Critical: component should remain registered when stop stalls.
      expect(lifecycle.hasComponent('slow-stop')).toBe(true);

      const status = lifecycle.getComponentStatus('slow-stop');
      const definedStatus = requireDefined(status, 'status');
      expect(definedStatus.state).toBe('stalled');
      const stallInfo = requireDefined(definedStatus.stallInfo, 'stallInfo');
      expect(stallInfo.reason).toBe('timeout');
    });

    test('unregisterComponent should fail if stopIfRunning is set on a stalled component', async () => {
      const lifecycle = new LifecycleManager({ logger });

      const component = new SlowStopComponent(logger, 'slow-stop', 1500);

      await lifecycle.registerComponent(component);
      await lifecycle.startComponent('slow-stop');

      await lifecycle.stopComponent('slow-stop', { timeout: 10 });
      const status = lifecycle.getComponentStatus('slow-stop');
      const definedStatus = requireDefined(status, 'status');
      expect(definedStatus.state).toBe('stalled');

      const result = await lifecycle.unregisterComponent('slow-stop', {
        stopIfRunning: true,
      });

      expect(result.success).toBe(false);
      expect(result.componentName).toBe('slow-stop');
      expect(result.wasRegistered).toBe(true);
      expect(result.wasStopped).toBe(false);
      expect(result.reason).toBe('Component is stalled');
      expect(result.code).toBe('stop_failed');
      expect(result.stopFailureReason).toBe('stalled');

      // Component should remain registered when stalled and stopIfRunning is set.
      expect(lifecycle.hasComponent('slow-stop')).toBe(true);
    });

    test('unregisterComponent with stopIfRunning should fail when component has running dependents', async () => {
      const lifecycle = new LifecycleManager({ logger });
      const database = new TestComponent(logger, { name: 'database' });
      const api = new TestComponent(logger, {
        name: 'api',
        dependencies: ['database'],
      });

      await lifecycle.registerComponent(database);
      await lifecycle.registerComponent(api);

      await lifecycle.startComponent('database');
      await lifecycle.startComponent('api');

      const result = await lifecycle.unregisterComponent('database', {
        stopIfRunning: true,
      });

      expect(result.success).toBe(false);
      expect(result.wasRegistered).toBe(true);
      expect(result.wasStopped).toBe(false);
      expect(lifecycle.hasComponent('database')).toBe(true);
      expect(lifecycle.isComponentRunning('database')).toBe(true);
    });

    test('unregisterComponent should fail by default when component has running dependents', async () => {
      const lifecycle = new LifecycleManager({ logger });
      const database = new TestComponent(logger, { name: 'database' });
      const api = new TestComponent(logger, {
        name: 'api',
        dependencies: ['database'],
      });

      await lifecycle.registerComponent(database);
      await lifecycle.registerComponent(api);

      await lifecycle.startComponent('database');
      await lifecycle.startComponent('api');

      // No options - should use default stopIfRunning: true and still protect dependents
      const result = await lifecycle.unregisterComponent('database');

      expect(result.success).toBe(false);
      expect(result.wasRegistered).toBe(true);
      expect(result.wasStopped).toBe(false);
      expect(lifecycle.hasComponent('database')).toBe(true);
      expect(lifecycle.isComponentRunning('database')).toBe(true);
    });

    test('unregisterComponent with stopIfRunning and forceStop should succeed when component has running dependents', async () => {
      const lifecycle = new LifecycleManager({ logger });
      const database = new TestComponent(logger, { name: 'database' });
      const api = new TestComponent(logger, {
        name: 'api',
        dependencies: ['database'],
      });

      await lifecycle.registerComponent(database);
      await lifecycle.registerComponent(api);

      await lifecycle.startComponent('database');
      await lifecycle.startComponent('api');

      const result = await lifecycle.unregisterComponent('database', {
        stopIfRunning: true,
        forceStop: true,
      });

      expect(result.success).toBe(true);
      expect(result.wasRegistered).toBe(true);
      expect(result.wasStopped).toBe(true);
      expect(lifecycle.hasComponent('database')).toBe(false);
      expect(lifecycle.isComponentRunning('api')).toBe(true);
    });

    test('registerComponent should block during startup if component is required dependency', async () => {
      const lifecycle = new LifecycleManager({ logger });
      const database = new TestComponent(logger, { name: 'database' });
      const api = new TestComponent(logger, {
        name: 'api',
        dependencies: ['database'],
      });

      await lifecycle.registerComponent(api);

      // Start async startup
      const startupPromise = lifecycle.startAllComponents();

      // Try to register database while startup is in progress
      // This should be blocked because api depends on database
      const result = await lifecycle.registerComponent(database);

      expect(result.success).toBe(false);
      expect(result.code).toBe('startup_in_progress');
      expect(result.reason).toContain(
        'required dependency for other components',
      );

      await startupPromise;
    });

    test('registerComponent should allow during startup if component is not a required dependency', async () => {
      const lifecycle = new LifecycleManager({ logger });
      const database = new TestComponent(logger, { name: 'database' });
      const cache = new TestComponent(logger, { name: 'cache' });

      await lifecycle.registerComponent(database);

      // Start async startup
      const startupPromise = lifecycle.startAllComponents();

      // Wait a moment for startup to begin
      await sleep(10);

      // Try to register cache (not a dependency of anything)
      // This should succeed
      const result = await lifecycle.registerComponent(cache);

      expect(result.success).toBe(true);
      expect(lifecycle.hasComponent('cache')).toBe(true);

      await startupPromise;
    });

    test('insertComponentAt should block during startup if component is required dependency', async () => {
      const lifecycle = new LifecycleManager({ logger });
      const database = new TestComponent(logger, { name: 'database' });
      const api = new TestComponent(logger, {
        name: 'api',
        dependencies: ['database'],
      });

      await lifecycle.registerComponent(api);

      // Start async startup
      const startupPromise = lifecycle.startAllComponents();

      // Try to insert database while startup is in progress
      const result = await lifecycle.insertComponentAt(database, 'start');

      expect(result.success).toBe(false);
      expect(result.code).toBe('startup_in_progress');
      expect(result.reason).toContain(
        'required dependency for other components',
      );

      await startupPromise;
    });
  });

  describe('Status Tracking', () => {
    test('hasComponent should return true for registered components', async () => {
      const lifecycle = new LifecycleManager({ logger });
      const component = new TestComponent(logger, { name: 'test' });

      await lifecycle.registerComponent(component);

      expect(lifecycle.hasComponent('test')).toBe(true);
      expect(lifecycle.hasComponent('other')).toBe(false);
    });

    test('isComponentRunning should track running state', async () => {
      const lifecycle = new LifecycleManager({ logger });
      const component = new TestComponent(logger, { name: 'test' });

      await lifecycle.registerComponent(component);

      expect(lifecycle.isComponentRunning('test')).toBe(false);

      await lifecycle.startComponent('test');
      expect(lifecycle.isComponentRunning('test')).toBe(true);

      await lifecycle.stopComponent('test');
      expect(lifecycle.isComponentRunning('test')).toBe(false);
    });

    test('getComponentNames should return all registered names', async () => {
      const lifecycle = new LifecycleManager({ logger });
      const comp1 = new TestComponent(logger, { name: 'database' });
      const comp2 = new TestComponent(logger, { name: 'web-server' });

      await lifecycle.registerComponent(comp1);
      await lifecycle.registerComponent(comp2);

      const names = lifecycle.getComponentNames();
      expect(names).toEqual(['database', 'web-server']);
    });

    test('getRunningComponentNames should return only running names', async () => {
      const lifecycle = new LifecycleManager({ logger });
      const comp1 = new TestComponent(logger, { name: 'database' });
      const comp2 = new TestComponent(logger, { name: 'web-server' });

      await lifecycle.registerComponent(comp1);
      await lifecycle.registerComponent(comp2);

      expect(lifecycle.getRunningComponentNames()).toEqual([]);

      await lifecycle.startComponent('database');
      expect(lifecycle.getRunningComponentNames()).toEqual(['database']);

      await lifecycle.startComponent('web-server');
      expect(lifecycle.getRunningComponentNames()).toEqual([
        'database',
        'web-server',
      ]);
    });

    test('getComponentInstance should return the registered instance', async () => {
      const lifecycle = new LifecycleManager({ logger });
      const component = new TestComponent(logger, { name: 'database' });

      expect(lifecycle.getComponentInstance('database')).toBe(undefined);

      await lifecycle.registerComponent(component);

      expect(lifecycle.getComponentInstance('database')).toBe(component);
      expect(lifecycle.getComponentInstance('missing')).toBe(undefined);
    });

    test('getComponentCount should return total registered count', async () => {
      const lifecycle = new LifecycleManager({ logger });
      const comp1 = new TestComponent(logger, { name: 'database' });
      const comp2 = new TestComponent(logger, { name: 'web-server' });

      expect(lifecycle.getComponentCount()).toBe(0);

      await lifecycle.registerComponent(comp1);
      expect(lifecycle.getComponentCount()).toBe(1);

      await lifecycle.registerComponent(comp2);
      expect(lifecycle.getComponentCount()).toBe(2);
    });

    test('getRunningComponentCount should return running count', async () => {
      const lifecycle = new LifecycleManager({ logger });
      const comp1 = new TestComponent(logger, { name: 'database' });
      const comp2 = new TestComponent(logger, { name: 'web-server' });

      await lifecycle.registerComponent(comp1);
      await lifecycle.registerComponent(comp2);

      expect(lifecycle.getRunningComponentCount()).toBe(0);

      await lifecycle.startComponent('database');
      expect(lifecycle.getRunningComponentCount()).toBe(1);

      await lifecycle.startComponent('web-server');
      expect(lifecycle.getRunningComponentCount()).toBe(2);
    });

    test('getComponentStatus should return detailed status', async () => {
      const lifecycle = new LifecycleManager({ logger });
      const component = new TestComponent(logger, { name: 'test' });

      await lifecycle.registerComponent(component);

      const status1 = lifecycle.getComponentStatus('test');
      const definedStatus1 = requireDefined(status1, 'status1');
      expect(definedStatus1.name).toBe('test');
      expect(definedStatus1.state).toBe('registered');
      expect(definedStatus1.startedAt).toBeNull();
      expect(definedStatus1.stoppedAt).toBeNull();

      await lifecycle.startComponent('test');

      const status2 = lifecycle.getComponentStatus('test');
      const definedStatus2 = requireDefined(status2, 'status2');
      expect(definedStatus2.state).toBe('running');
      expect(definedStatus2.startedAt).toBeGreaterThan(0);
    });

    test('getComponentStatus should return undefined for non-existent component', () => {
      const lifecycle = new LifecycleManager({ logger });

      const status = lifecycle.getComponentStatus('non-existent');
      expect(status).toBeUndefined();
    });

    test('getAllComponentStatuses should return statuses for all components', async () => {
      const lifecycle = new LifecycleManager({ logger });
      const comp1 = new TestComponent(logger, { name: 'database' });
      const comp2 = new TestComponent(logger, { name: 'web-server' });

      await lifecycle.registerComponent(comp1);
      await lifecycle.registerComponent(comp2);

      const statuses = lifecycle.getAllComponentStatuses();
      expect(statuses).toHaveLength(2);
      expect(statuses[0].name).toBe('database');
      expect(statuses[1].name).toBe('web-server');
    });

    test('getSystemState should return correct system state', async () => {
      const lifecycle = new LifecycleManager({ logger });

      expect(lifecycle.getSystemState()).toBe('no-components');

      const comp1 = new TestComponent(logger, { name: 'database' });
      await lifecycle.registerComponent(comp1);
      expect(lifecycle.getSystemState()).toBe('ready');

      await lifecycle.startComponent('database');
      expect(lifecycle.getSystemState()).toBe('running');

      const comp2 = new TestComponent(logger, { name: 'web-server' });
      await lifecycle.registerComponent(comp2);
      expect(lifecycle.getSystemState()).toBe('running'); // Still running (some components running is valid)

      await lifecycle.startComponent('web-server');
      expect(lifecycle.getSystemState()).toBe('running');
    });
  });

  describe('Individual Component Lifecycle', () => {
    test('startComponent should call component.start() and update state', async () => {
      const lifecycle = new LifecycleManager({ logger });
      const component = new TestComponent(logger, { name: 'test' });

      await lifecycle.registerComponent(component);

      const result = await lifecycle.startComponent('test');

      expect(result.success).toBe(true);
      expect(result.componentName).toBe('test');
      expect(component.startCalled).toBe(true);
      expect(lifecycle.isComponentRunning('test')).toBe(true);

      const status = lifecycle.getComponentStatus('test');
      const definedStatus = requireDefined(status, 'status');
      expect(definedStatus.state).toBe('running');
      expect(definedStatus.startedAt).toBeGreaterThan(0);
    });

    test('startComponent should support sync start/stop implementations', async () => {
      const lifecycle = new LifecycleManager({ logger });
      let didStartCall = false;
      let didStopCall = false;

      class SyncComponent extends BaseComponent {
        public start(): void {
          didStartCall = true;
        }

        public stop(): void {
          didStopCall = true;
        }
      }

      const component = new SyncComponent(logger, { name: 'sync' });
      await lifecycle.registerComponent(component);

      const startResult = await lifecycle.startComponent('sync');
      expect(startResult.success).toBe(true);
      expect(didStartCall).toBe(true);
      expect(lifecycle.isComponentRunning('sync')).toBe(true);

      const stopResult = await lifecycle.stopComponent('sync');
      expect(stopResult.success).toBe(true);
      expect(didStopCall).toBe(true);
      expect(lifecycle.isComponentRunning('sync')).toBe(false);
    });

    test('startComponent should return failure for non-existent component', async () => {
      const lifecycle = new LifecycleManager({ logger });

      const result = await lifecycle.startComponent('non-existent');

      expect(result.success).toBe(false);
      expect(result.reason).toBe('Component not found');
      expect(result.code).toBe('component_not_found');
    });

    test('startComponent should fail when dependencies are missing', async () => {
      const lifecycle = new LifecycleManager({ logger });
      const component = new TestComponent(logger, {
        name: 'api',
        dependencies: ['database'],
      });

      await lifecycle.registerComponent(component);

      const result = await lifecycle.startComponent('api');

      expect(result.success).toBe(false);
      expect(result.code).toBe('missing_dependency');
      expect(result.reason).toContain('database');
      expect(lifecycle.isComponentRunning('api')).toBe(false);
    });

    test('startComponent should fail when dependencies are not running', async () => {
      const lifecycle = new LifecycleManager({ logger });
      const database = new TestComponent(logger, { name: 'database' });
      const api = new TestComponent(logger, {
        name: 'api',
        dependencies: ['database'],
      });

      await lifecycle.registerComponent(database);
      await lifecycle.registerComponent(api);

      const result = await lifecycle.startComponent('api');

      expect(result.success).toBe(false);
      expect(result.code).toBe('dependency_not_running');
      expect(result.reason).toContain('database');
      expect(lifecycle.isComponentRunning('api')).toBe(false);
    });

    test('startComponent should allow optional dependencies', async () => {
      const lifecycle = new LifecycleManager({ logger });
      const database = new TestComponent(logger, {
        name: 'database',
        optional: true,
      });
      const api = new TestComponent(logger, {
        name: 'api',
        dependencies: ['database'],
      });

      await lifecycle.registerComponent(database);
      await lifecycle.registerComponent(api);

      const result = await lifecycle.startComponent('api');

      expect(result.success).toBe(true);
      expect(lifecycle.isComponentRunning('api')).toBe(true);
    });

    test('startComponent should allow start when dependencies are running', async () => {
      const lifecycle = new LifecycleManager({ logger });
      const database = new TestComponent(logger, { name: 'database' });
      const api = new TestComponent(logger, {
        name: 'api',
        dependencies: ['database'],
      });

      await lifecycle.registerComponent(database);
      await lifecycle.registerComponent(api);

      await lifecycle.startComponent('database');
      const result = await lifecycle.startComponent('api');

      expect(result.success).toBe(true);
      expect(lifecycle.isComponentRunning('api')).toBe(true);
    });

    test('startComponent should return failure for already running component', async () => {
      const lifecycle = new LifecycleManager({ logger });
      const component = new TestComponent(logger, { name: 'test' });

      await lifecycle.registerComponent(component);
      await lifecycle.startComponent('test');

      const result = await lifecycle.startComponent('test');

      expect(result.success).toBe(false);
      expect(result.reason).toBe('Component already running');
      expect(result.code).toBe('component_already_running');
    });

    test('startComponent should reject concurrent starts while starting', async () => {
      const lifecycle = new LifecycleManager({ logger });
      let startCalls = 0;
      let resolveStart: (() => void) | undefined;

      class SlowStartComponent extends BaseComponent {
        public start(): Promise<void> {
          startCalls += 1;
          return new Promise<void>((resolve) => {
            resolveStart = resolve;
          });
        }

        public stop(): Promise<void> {
          return Promise.resolve();
        }
      }

      const component = new SlowStartComponent(logger, { name: 'test' });
      await lifecycle.registerComponent(component);

      const firstStartPromise = lifecycle.startComponent('test');
      const secondResult = await lifecycle.startComponent('test');

      expect(secondResult.success).toBe(false);
      expect(secondResult.reason).toBe('Component already starting');
      expect(secondResult.code).toBe('component_already_starting');
      expect(startCalls).toBe(1);

      resolveStart?.();
      const firstResult = await firstStartPromise;

      expect(firstResult.success).toBe(true);
      expect(lifecycle.isComponentRunning('test')).toBe(true);
    });

    test('stopComponent should reject concurrent stops while stopping', async () => {
      const lifecycle = new LifecycleManager({ logger });
      let stopCalls = 0;
      let resolveStop: (() => void) | undefined;

      class SlowStopComponent extends BaseComponent {
        public start(): Promise<void> {
          return Promise.resolve();
        }

        public stop(): Promise<void> {
          stopCalls += 1;
          return new Promise<void>((resolve) => {
            resolveStop = resolve;
          });
        }
      }

      const component = new SlowStopComponent(logger, { name: 'test' });
      await lifecycle.registerComponent(component);
      await lifecycle.startComponent('test');

      const firstStopPromise = lifecycle.stopComponent('test');
      const secondResult = await lifecycle.stopComponent('test');

      expect(secondResult.success).toBe(false);
      expect(secondResult.reason).toBe('Component is already stopping');
      expect(secondResult.code).toBe('component_already_stopping');
      expect(stopCalls).toBe(1);

      resolveStop?.();
      const firstResult = await firstStopPromise;

      expect(firstResult.success).toBe(true);
      expect(lifecycle.isComponentRunning('test')).toBe(false);
    });

    test('stopComponent should call component.stop() and update state', async () => {
      const lifecycle = new LifecycleManager({ logger });
      const component = new TestComponent(logger, { name: 'test' });

      await lifecycle.registerComponent(component);
      await lifecycle.startComponent('test');

      const result = await lifecycle.stopComponent('test');

      expect(result.success).toBe(true);
      expect(result.componentName).toBe('test');
      expect(component.stopCalled).toBe(true);
      expect(lifecycle.isComponentRunning('test')).toBe(false);

      const status = lifecycle.getComponentStatus('test');
      const definedStatus = requireDefined(status, 'status');
      expect(definedStatus.state).toBe('stopped');
      expect(definedStatus.stoppedAt).toBeGreaterThan(0);
    });

    test('stopComponent should return failure for non-existent component', async () => {
      const lifecycle = new LifecycleManager({ logger });

      const result = await lifecycle.stopComponent('non-existent');

      expect(result.success).toBe(false);
      expect(result.reason).toBe('Component not found');
      expect(result.code).toBe('component_not_found');
    });

    test('stopComponent should return failure for non-running component', async () => {
      const lifecycle = new LifecycleManager({ logger });
      const component = new TestComponent(logger, { name: 'test' });

      await lifecycle.registerComponent(component);

      const result = await lifecycle.stopComponent('test');

      expect(result.success).toBe(false);
      expect(result.reason).toBe('Component not running');
      expect(result.code).toBe('component_not_running');
    });

    test('stopComponent should return component_stalled for stalled component', async () => {
      const lifecycle = new LifecycleManager({ logger });

      await lifecycle.registerComponent(
        new FailingStopComponent(logger, 'stalled', 'Stop failed'),
      );
      await lifecycle.startComponent('stalled');

      const firstStop = await lifecycle.stopComponent('stalled');
      expect(firstStop.success).toBe(false);

      const result = await lifecycle.stopComponent('stalled');

      expect(result.success).toBe(false);
      expect(result.reason).toBe('Component is stalled');
      expect(result.code).toBe('component_stalled');
      expect(result.status?.state).toBe('stalled');
    });

    test('restartComponent should stop then start component', async () => {
      const lifecycle = new LifecycleManager({ logger });
      const component = new TestComponent(logger, { name: 'test' });

      await lifecycle.registerComponent(component);
      await lifecycle.startComponent('test');

      component.startCalled = false;
      component.stopCalled = false;

      const result = await lifecycle.restartComponent('test');

      expect(result.success).toBe(true);
      expect(component.stopCalled).toBe(true);
      expect(component.startCalled).toBe(true);
      expect(lifecycle.isComponentRunning('test')).toBe(true);
    });

    test('restartComponent should fail if stop fails', async () => {
      const lifecycle = new LifecycleManager({ logger });

      const component = new FailingStopComponent(logger, 'test', 'Stop failed');

      await lifecycle.registerComponent(component);
      await lifecycle.startComponent('test');

      const result = await lifecycle.restartComponent('test');

      expect(result.success).toBe(false);
      expect(result.reason).toContain('Failed to stop');
      expect(result.code).toBe('restart_stop_failed');
    });
  });

  describe('Timeout Handling', () => {
    test('startComponent should timeout if start() takes too long', async () => {
      const lifecycle = new LifecycleManager({ logger });

      const component = new SlowStartComponent(logger, 'slow', 200);

      await lifecycle.registerComponent(component);

      const result = await lifecycle.startComponent('slow');

      expect(result.success).toBe(false);
      expect(result.error?.message).toContain('timed out');
      expect(result.code).toBe('component_startup_timeout');
      expect(lifecycle.isComponentRunning('slow')).toBe(false);

      const status = lifecycle.getComponentStatus('slow');
      const definedStatus = requireDefined(status, 'status');
      expect(definedStatus.state).toBe('starting-timed-out');
    });

    test('getStatus should account for start-timed-out components', async () => {
      const lifecycle = new LifecycleManager({ logger });

      const component = new SlowStartComponent(logger, 'slow', 200);

      await lifecycle.registerComponent(component);
      await lifecycle.startComponent('slow');

      const status = lifecycle.getStatus();

      expect(status.counts.total).toBe(1);
      expect(status.counts.running).toBe(0);
      expect(status.counts.stalled).toBe(0);
      expect(status.counts.stopped).toBe(1);
      expect(status.counts.startTimedOut).toBe(1);
      expect(status.components.startTimedOut).toEqual(['slow']);
      expect(status.components.stopped).toEqual(['slow']);
    });

    test('stopComponent should timeout and mark as stalled if stop() takes too long', async () => {
      const lifecycle = new LifecycleManager({ logger });

      const component = new SlowStopComponent(logger, 'slow', 1500);

      await lifecycle.registerComponent(component);
      await lifecycle.startComponent('slow');

      const opResult = await lifecycle.stopComponent('slow');

      expect(opResult.success).toBe(false);
      expect(opResult.error?.message).toContain('timed out');
      expect(opResult.code).toBe('component_shutdown_timeout');
      expect(lifecycle.isComponentRunning('slow')).toBe(false);

      const status = lifecycle.getComponentStatus('slow');
      const definedStatus = requireDefined(status, 'status');
      expect(definedStatus.state).toBe('stalled');
      const stallInfo = requireDefined(definedStatus.stallInfo, 'stallInfo');
      expect(stallInfo.reason).toBe('timeout');
    });

    test('stopComponent should auto-clear stall and emit component:stalled-resolved when stop() eventually resolves', async () => {
      const lifecycle = new LifecycleManager({ logger });

      // stopDuration (1500ms) exceeds graceful timeout (1000ms) so it stalls,
      // but the stop() promise does eventually resolve.
      const component = new SlowStopComponent(logger, 'slow', 1500);

      await lifecycle.registerComponent(component);
      await lifecycle.startComponent('slow');

      const stalledResolvedEvents: LifecycleManagerEventMap['component:stalled-resolved'][] =
        [];
      const stoppedEvents: LifecycleManagerEventMap['component:stopped'][] = [];

      lifecycle.on<LifecycleManagerEventMap['component:stalled-resolved']>(
        'component:stalled-resolved',
        (data) => {
          stalledResolvedEvents.push(data);
        },
      );

      lifecycle.on<LifecycleManagerEventMap['component:stopped']>(
        'component:stopped',
        (data) => {
          stoppedEvents.push(data);
        },
      );

      // Stop times out at 1000ms — component marked stalled
      const result = await lifecycle.stopComponent('slow');
      expect(result.success).toBe(false);
      expect(result.code).toBe('component_shutdown_timeout');
      expect(lifecycle.getComponentStatus('slow')?.state).toBe('stalled');
      expect(lifecycle.getStalledComponents()).toHaveLength(1);

      // Wait for stop() to finish (500ms past the graceful timeout)
      await sleep(600);

      // Late resolution should have fired automatically
      expect(component.stopped).toBe(true);
      expect(lifecycle.getComponentStatus('slow')?.state).toBe('stopped');
      expect(lifecycle.getStalledComponents()).toHaveLength(0);
      expect(stalledResolvedEvents).toHaveLength(1);
      expect(stalledResolvedEvents[0].name).toBe('slow');
      expect(stalledResolvedEvents[0].stalledDurationMS).toBeGreaterThan(0);
      expect(stalledResolvedEvents[0].stallInfo.reason).toBe('timeout');
      // component:stopped should also have been emitted
      expect(stoppedEvents.some((e) => e.name === 'slow')).toBe(true);
      // componentErrors should be cleared — lastError null after clean late stop
      expect(lifecycle.getComponentStatus('slow')?.lastError).toBeNull();
    }, 3000);

    test('late stop resolution should still fire after retryStalled when no onShutdownForce exists', async () => {
      const lifecycle = new LifecycleManager({ logger });
      // stop() takes 1500ms, graceful timeout is 1000ms — stalls but eventually resolves
      const component = new SlowStopComponent(logger, 'slow', 1500);

      await lifecycle.registerComponent(component);
      await lifecycle.startComponent('slow');

      const stalledResolvedEvents: LifecycleManagerEventMap['component:stalled-resolved'][] =
        [];
      lifecycle.on<LifecycleManagerEventMap['component:stalled-resolved']>(
        'component:stalled-resolved',
        (data) => {
          stalledResolvedEvents.push(data);
        },
      );

      // First stop times out → stalled
      await lifecycle.stopComponent('slow');
      expect(lifecycle.getComponentStatus('slow')?.state).toBe('stalled');

      // Retry via retryStalled — no onShutdownForce, so it re-stalls immediately.
      // Generation is NOT bumped (no handler = no async work to protect), so the
      // original floating stop() can still late-resolve the stall.
      const retryResult = await lifecycle.stopAllComponents({
        retryStalled: true,
      });
      expect(retryResult.stalledComponents).toHaveLength(1);
      expect(lifecycle.getComponentStatus('slow')?.state).toBe('stalled');

      // Wait for the original stop() to resolve
      await sleep(600);

      // Late resolution should have fired — the re-stall did not orphan the promise
      expect(stalledResolvedEvents).toHaveLength(1);
      expect(lifecycle.getComponentStatus('slow')?.state).toBe('stopped');
    }, 3000);

    test('retryStalled without onShutdownForce should not accumulate force waiters', async () => {
      const lifecycle = new LifecycleManager({ logger });

      class NeverResolvingStopComponent extends BaseComponent {
        constructor() {
          super(logger, {
            name: 'never-resolving-stop',
            shutdownGracefulTimeoutMS: 1000,
          });
        }

        public start(): void {}

        public stop(): Promise<void> {
          return new Promise(() => {});
        }
      }

      await lifecycle.registerComponent(new NeverResolvingStopComponent());
      await lifecycle.startComponent('never-resolving-stop');

      await lifecycle.stopComponent('never-resolving-stop');
      expect(lifecycle.getComponentStatus('never-resolving-stop')?.state).toBe(
        'stalled',
      );

      await lifecycle.stopAllComponents({ retryStalled: true });
      await lifecycle.stopAllComponents({ retryStalled: true });
      await lifecycle.stopAllComponents({ retryStalled: true });

      const waiters = (lifecycle as any).state.pendingForceStopWaiters.get(
        'never-resolving-stop',
      ) as Set<() => void> | undefined;

      expect(waiters?.size ?? 0).toBe(0);
    }, 2500);

    test('original stop() finishing late still clears the stall after a retryStalled force retry stalled again', async () => {
      // Timeouts are clamped to minimums (1000ms graceful, 500ms force).
      // stop() floats through both the graceful and force phase timeouts, and finishes
      // after retryStalled's force phase also stalls. onShutdownForce() never does.
      // The only late resolution that fires is the original stop(). The retry issued a
      // newer stop token, but it continues the same stop, so that stop finishing clears
      // the stall.
      const stopWork = deferred();

      class DualSlowComponent extends BaseComponent {
        constructor() {
          super(logger, {
            name: 'dual-slow',
            shutdownGracefulTimeoutMS: 1000,
            shutdownForceTimeoutMS: 500,
          });
        }

        public start(): void {}

        public async stop(): Promise<void> {
          await stopWork.promise;
        }

        public async onShutdownForce(): Promise<void> {
          await new Promise(() => {});
        }
      }

      const lifecycle = new LifecycleManager({ logger });
      const component = new DualSlowComponent();

      await lifecycle.registerComponent(component);
      await lifecycle.startComponent('dual-slow');

      const stalledResolvedEvents: LifecycleManagerEventMap['component:stalled-resolved'][] =
        [];
      lifecycle.on<LifecycleManagerEventMap['component:stalled-resolved']>(
        'component:stalled-resolved',
        (data) => {
          stalledResolvedEvents.push(data);
        },
      );

      // Graceful times out at ~1000ms, force also times out at ~1500ms → stalled
      await lifecycle.stopComponent('dual-slow');
      expect(lifecycle.getComponentStatus('dual-slow')?.state).toBe('stalled');

      // Retry — onShutdownForce exists so a new stop token IS issued, force re-stalls at ~2000ms
      const retryResult = await lifecycle.stopAllComponents({
        retryStalled: true,
      });
      expect(retryResult.stalledComponents).toHaveLength(1);
      expect(lifecycle.getComponentStatus('dual-slow')?.state).toBe('stalled');

      stopWork.resolve();
      await sleep(20);

      // The original stop finished, so the stall the force retry left is cleared
      expect(stalledResolvedEvents).toHaveLength(1);
      expect(lifecycle.getComponentStatus('dual-slow')?.state).toBe('stopped');
      expect(lifecycle.getStalledComponentNames()).toEqual([]);
    }, 3000);

    test('onShutdownForce late resolution should auto-clear stall and emit component:stalled-resolved', async () => {
      // stop() fails immediately so the force phase runs.
      // onShutdownForce() takes 800ms but shutdownForceTimeoutMS is 500ms,
      // so the force phase stalls. The floating promise eventually resolves.
      class SlowForceComponent extends BaseComponent {
        public forceStopped = false;

        constructor() {
          super(logger, {
            name: 'slow-force',
            shutdownGracefulTimeoutMS: 1000,
            shutdownForceTimeoutMS: 500,
          });
        }

        public start(): void {}

        public async stop(): Promise<void> {
          await Promise.resolve();
          throw new Error('Graceful stop unavailable — use force');
        }

        public async onShutdownForce(): Promise<void> {
          await sleep(800);
          this.forceStopped = true;
        }
      }

      const lifecycle = new LifecycleManager({ logger });
      const component = new SlowForceComponent();

      await lifecycle.registerComponent(component);
      await lifecycle.startComponent('slow-force');

      const stalledResolvedEvents: LifecycleManagerEventMap['component:stalled-resolved'][] =
        [];

      lifecycle.on<LifecycleManagerEventMap['component:stalled-resolved']>(
        'component:stalled-resolved',
        (data) => {
          stalledResolvedEvents.push(data);
        },
      );

      // Force phase times out — component marked stalled
      const result = await lifecycle.stopComponent('slow-force');
      expect(result.success).toBe(false);
      expect(lifecycle.getComponentStatus('slow-force')?.state).toBe('stalled');
      expect(lifecycle.getStalledComponents()).toHaveLength(1);

      // componentErrors should have the force timeout error before late resolution
      expect(
        lifecycle.getComponentStatus('slow-force')?.lastError,
      ).not.toBeNull();

      // Wait for onShutdownForce() to finish (300ms past the force timeout)
      await sleep(400);

      // Late resolution should have fired automatically
      expect(component.forceStopped).toBe(true);
      expect(lifecycle.getComponentStatus('slow-force')?.state).toBe('stopped');
      expect(lifecycle.getStalledComponents()).toHaveLength(0);
      expect(stalledResolvedEvents).toHaveLength(1);
      expect(stalledResolvedEvents[0].name).toBe('slow-force');
      expect(stalledResolvedEvents[0].stalledDurationMS).toBeGreaterThan(0);
      // componentErrors should be cleared after clean late resolution
      expect(lifecycle.getComponentStatus('slow-force')?.lastError).toBeNull();
    }, 2500);

    test('onShutdownForce late resolution should emit component:shutdown-force-completed', async () => {
      class SlowForceComponent extends BaseComponent {
        constructor() {
          super(logger, {
            name: 'slow-force',
            shutdownGracefulTimeoutMS: 1000,
            shutdownForceTimeoutMS: 500,
          });
        }

        public start(): void {}

        public async stop(): Promise<void> {
          await Promise.resolve();
          throw new Error('Graceful stop unavailable');
        }

        public async onShutdownForce(): Promise<void> {
          await sleep(800);
        }
      }

      const lifecycle = new LifecycleManager({ logger });
      const forceCompletedEvents: LifecycleManagerEventMap['component:shutdown-force-completed'][] =
        [];

      lifecycle.on<
        LifecycleManagerEventMap['component:shutdown-force-completed']
      >('component:shutdown-force-completed', (data) => {
        forceCompletedEvents.push(data);
      });

      await lifecycle.registerComponent(new SlowForceComponent());
      await lifecycle.startComponent('slow-force');

      const result = await lifecycle.stopComponent('slow-force');
      expect(result.success).toBe(false);
      expect(lifecycle.getComponentStatus('slow-force')?.state).toBe('stalled');

      await sleep(400);

      expect(forceCompletedEvents).toHaveLength(1);
      expect(forceCompletedEvents[0].name).toBe('slow-force');
      expect(lifecycle.getComponentStatus('slow-force')?.state).toBe('stopped');
    }, 2500);

    test('graceful late resolution after force stall should not emit force completed', async () => {
      const stopWork = deferred();

      class GracefulOutlastsForceComponent extends BaseComponent {
        constructor() {
          super(logger, {
            name: 'graceful-outlasts-force',
            shutdownGracefulTimeoutMS: 1000,
            shutdownForceTimeoutMS: 500,
          });
        }

        public start(): void {}

        public async stop(): Promise<void> {
          await stopWork.promise;
        }

        public async onShutdownForce(): Promise<void> {
          await new Promise(() => {});
        }
      }

      const lifecycle = new LifecycleManager({ logger });
      const forceCompletedEvents: LifecycleManagerEventMap['component:shutdown-force-completed'][] =
        [];
      const stalledResolvedEvents: LifecycleManagerEventMap['component:stalled-resolved'][] =
        [];

      lifecycle.on<
        LifecycleManagerEventMap['component:shutdown-force-completed']
      >('component:shutdown-force-completed', (data) => {
        forceCompletedEvents.push(data);
      });
      lifecycle.on<LifecycleManagerEventMap['component:stalled-resolved']>(
        'component:stalled-resolved',
        (data) => {
          stalledResolvedEvents.push(data);
        },
      );

      await lifecycle.registerComponent(new GracefulOutlastsForceComponent());
      await lifecycle.startComponent('graceful-outlasts-force');

      const result = await lifecycle.stopComponent('graceful-outlasts-force');
      expect(result.success).toBe(false);
      expect(
        lifecycle.getComponentStatus('graceful-outlasts-force')?.state,
      ).toBe('stalled');

      stopWork.resolve();
      await sleep(20);

      expect(stalledResolvedEvents).toHaveLength(1);
      expect(forceCompletedEvents).toHaveLength(0);
      expect(
        lifecycle.getComponentStatus('graceful-outlasts-force')?.state,
      ).toBe('stopped');
    }, 3000);

    test('graceful late resolution during force phase should stop cleanly without stalling', async () => {
      class GracefulWinsDuringForcePhaseComponent extends BaseComponent {
        constructor() {
          super(logger, {
            name: 'graceful-wins-during-force-phase',
            shutdownGracefulTimeoutMS: 1000,
            shutdownForceTimeoutMS: 500,
          });
        }

        public start(): void {}

        public async stop(): Promise<void> {
          await sleep(1300);
        }

        public async onShutdownForce(): Promise<void> {
          await sleep(5000);
        }
      }

      const lifecycle = new LifecycleManager({ logger });
      const forceCompletedEvents: LifecycleManagerEventMap['component:shutdown-force-completed'][] =
        [];
      const stalledResolvedEvents: LifecycleManagerEventMap['component:stalled-resolved'][] =
        [];
      const stoppedEvents: LifecycleManagerEventMap['component:stopped'][] = [];

      lifecycle.on<
        LifecycleManagerEventMap['component:shutdown-force-completed']
      >('component:shutdown-force-completed', (data) => {
        forceCompletedEvents.push(data);
      });
      lifecycle.on<LifecycleManagerEventMap['component:stalled-resolved']>(
        'component:stalled-resolved',
        (data) => {
          stalledResolvedEvents.push(data);
        },
      );
      lifecycle.on<LifecycleManagerEventMap['component:stopped']>(
        'component:stopped',
        (data) => {
          stoppedEvents.push(data);
        },
      );

      await lifecycle.registerComponent(
        new GracefulWinsDuringForcePhaseComponent(),
      );
      await lifecycle.startComponent('graceful-wins-during-force-phase');

      const result = await lifecycle.stopComponent(
        'graceful-wins-during-force-phase',
      );

      expect(result.success).toBe(true);
      expect(
        lifecycle.getComponentStatus('graceful-wins-during-force-phase')?.state,
      ).toBe('stopped');
      expect(lifecycle.getStalledComponents()).toHaveLength(0);
      expect(stalledResolvedEvents).toHaveLength(0);
      expect(forceCompletedEvents).toHaveLength(0);
      expect(stoppedEvents).toHaveLength(1);
    }, 3000);

    test('a force rejection after graceful wins is logged when force timeout is disabled', async () => {
      // Stops only once the force phase has begun, however slow the runner is.
      let finishStop = (): void => {};
      const stopGate = new Promise<void>((resolve) => {
        finishStop = resolve;
      });
      class RejectingAbandonedForceComponent extends BaseComponent {
        public start(): void {}

        public stop(): Promise<void> {
          return stopGate;
        }

        public async onShutdownForce(): Promise<void> {
          setTimeout(finishStop, 0);
          await sleep(50);
          throw new Error('late force rejection');
        }
      }

      const lifecycle = new LifecycleManager({ logger });
      const component = new RejectingAbandonedForceComponent(logger, {
        name: 'rejecting-abandoned-force',
        shutdownGracefulTimeoutMS: 10,
        shutdownForceTimeoutMS: 0,
      });
      const unhandled: unknown[] = [];
      const onUnhandled = (error: unknown): void => {
        unhandled.push(error);
      };

      process.on('unhandledRejection', onUnhandled);
      try {
        await lifecycle.registerComponent(component);
        await lifecycle.startComponent('rejecting-abandoned-force');

        expect(
          (
            await lifecycle.stopComponent('rejecting-abandoned-force', {
              timeout: 10,
            })
          ).success,
        ).toBe(true);
        const isLogged = (): boolean =>
          arraySink.logs.some(
            (entry) =>
              entry.message ===
              'Force shutdown failed after graceful stop completed',
          );
        // Waits for the line rather than for the rejection's own timer, which a loaded
        // runner can run late.
        for (let waited = 0; !isLogged() && waited < 2000; waited += 10) {
          await sleep(10);
        }
        await sleep(10);
        expect(unhandled).toHaveLength(0);
        expect(
          arraySink.logs.filter(
            (entry) =>
              entry.message ===
              'Force shutdown failed after graceful stop completed',
          ),
        ).toHaveLength(1);
        expect(
          lifecycle.getComponentStatus('rejecting-abandoned-force')?.state,
        ).toBe('stopped');
      } finally {
        process.off('unhandledRejection', onUnhandled);
      }
    });

    test('logs a force rejection in the same turn as graceful completion', async () => {
      let finishStop: () => void = () => {};
      class SimultaneousForceFailureComponent extends BaseComponent {
        public start(): void {}
        public stop(): Promise<void> {
          return new Promise((resolve) => {
            finishStop = resolve;
          });
        }
        public onShutdownForce(): Promise<void> {
          finishStop();
          return Promise.reject(new Error('simultaneous force rejection'));
        }
      }
      const lifecycle = new LifecycleManager({ logger });
      await lifecycle.registerComponent(
        new SimultaneousForceFailureComponent(logger, {
          name: 'simultaneous-force-failure',
          shutdownForceTimeoutMS: 0,
        }),
      );
      await lifecycle.startComponent('simultaneous-force-failure');
      const result = await lifecycle.stopComponent(
        'simultaneous-force-failure',
        { timeout: 5 },
      );
      expect(result.success).toBe(true);
      expect(
        lifecycle.getComponentStatus('simultaneous-force-failure')?.state,
      ).toBe('stopped');
      expect(
        arraySink.logs.filter(
          (entry) =>
            entry.message ===
            'Force shutdown failed after graceful stop completed',
        ),
      ).toHaveLength(1);
    });

    test('a successful in-band force stop clears the graceful error', async () => {
      class SuccessfulForceComponent extends BaseComponent {
        public start(): void {}
        public stop(): never {
          throw new Error('graceful failed');
        }
        public onShutdownForce(): void {}
      }

      const lifecycle = new LifecycleManager({ logger });
      await lifecycle.registerComponent(
        new SuccessfulForceComponent(logger, { name: 'successful-force' }),
      );
      await lifecycle.startComponent('successful-force');

      const result = await lifecycle.stopComponent('successful-force');

      expect(result.success).toBe(true);
      expect(result.status?.lastError).toBeNull();
      expect(
        lifecycle.getComponentStatus('successful-force')?.lastError,
      ).toBeNull();
    });

    test('graceful late resolution should not double-emit stopped when force finishes later', async () => {
      class GracefulWinsBeforeForceCompletesComponent extends BaseComponent {
        constructor() {
          super(logger, {
            name: 'graceful-wins-before-force-completes',
            shutdownGracefulTimeoutMS: 1000,
            shutdownForceTimeoutMS: 500,
          });
        }

        public start(): void {}

        public async stop(): Promise<void> {
          await sleep(1300);
        }

        public async onShutdownForce(): Promise<void> {
          await sleep(400);
        }
      }

      const lifecycle = new LifecycleManager({ logger });
      const forceCompletedEvents: LifecycleManagerEventMap['component:shutdown-force-completed'][] =
        [];
      const stoppedEvents: LifecycleManagerEventMap['component:stopped'][] = [];

      lifecycle.on<
        LifecycleManagerEventMap['component:shutdown-force-completed']
      >('component:shutdown-force-completed', (data) => {
        forceCompletedEvents.push(data);
      });
      lifecycle.on<LifecycleManagerEventMap['component:stopped']>(
        'component:stopped',
        (data) => {
          stoppedEvents.push(data);
        },
      );

      await lifecycle.registerComponent(
        new GracefulWinsBeforeForceCompletesComponent(),
      );
      await lifecycle.startComponent('graceful-wins-before-force-completes');

      const result = await lifecycle.stopComponent(
        'graceful-wins-before-force-completes',
      );

      expect(result.success).toBe(true);
      expect(forceCompletedEvents).toHaveLength(0);
      expect(stoppedEvents).toHaveLength(1);
      expect(
        lifecycle.getComponentStatus('graceful-wins-before-force-completes')
          ?.state,
      ).toBe('stopped');
    }, 3000);

    test('stopComponent should mark as stalled on error', async () => {
      const lifecycle = new LifecycleManager({ logger });

      const component = new FailingStopComponent(
        logger,
        'failing',
        'Stop error',
      );

      await lifecycle.registerComponent(component);
      await lifecycle.startComponent('failing');

      const result = await lifecycle.stopComponent('failing');

      expect(result.success).toBe(false);
      expect(result.error?.message).toBe('Stop error');
      expect(result.code).toBe('error');

      const status = lifecycle.getComponentStatus('failing');
      const definedStatus = requireDefined(status, 'status');
      expect(definedStatus.state).toBe('stalled');
      const stallInfo = requireDefined(definedStatus.stallInfo, 'stallInfo');
      expect(stallInfo.reason).toBe('error');
    });

    test('stopComponent with forceImmediate should mark as stalled when onShutdownForce throws', async () => {
      const lifecycle = new LifecycleManager({ logger });

      class FailingForceStopComponent extends BaseComponent {
        public start(): Promise<void> {
          return Promise.resolve();
        }
        public stop(): Promise<void> {
          return Promise.resolve();
        }
        public onShutdownForce(): void {
          throw new Error('Force stop error');
        }
      }

      const component = new FailingForceStopComponent(logger, {
        name: 'failing-force',
      });

      await lifecycle.registerComponent(component);
      await lifecycle.startComponent('failing-force');

      const result = await lifecycle.stopComponent('failing-force', {
        forceImmediate: true,
      });

      expect(result.success).toBe(false);
      expect(result.error?.message).toBe('Force stop error');
      expect(result.code).toBe('error');

      const status = lifecycle.getComponentStatus('failing-force');
      const definedStatus = requireDefined(status, 'status');
      expect(definedStatus.state).toBe('stalled');
      expect(lifecycle.isComponentRunning('failing-force')).toBe(false);
      const stallInfo = requireDefined(definedStatus.stallInfo, 'stallInfo');
      expect(stallInfo.reason).toBe('error');
    });

    test('stopComponent should fail when component has running dependents', async () => {
      const lifecycle = new LifecycleManager({ logger });
      const database = new TestComponent(logger, { name: 'database' });
      const api = new TestComponent(logger, {
        name: 'api',
        dependencies: ['database'],
      });

      await lifecycle.registerComponent(database);
      await lifecycle.registerComponent(api);

      await lifecycle.startComponent('database');
      await lifecycle.startComponent('api');

      const result = await lifecycle.stopComponent('database');

      expect(result.success).toBe(false);
      expect(result.code).toBe('has_running_dependents');
      expect(result.reason).toContain('api');
      expect(lifecycle.isComponentRunning('database')).toBe(true);
      expect(lifecycle.isComponentRunning('api')).toBe(true);
    });

    test('stopComponent should succeed with allowStopWithRunningDependents option when component has running dependents', async () => {
      const lifecycle = new LifecycleManager({ logger });
      const database = new TestComponent(logger, { name: 'database' });
      const api = new TestComponent(logger, {
        name: 'api',
        dependencies: ['database'],
      });

      await lifecycle.registerComponent(database);
      await lifecycle.registerComponent(api);

      await lifecycle.startComponent('database');
      await lifecycle.startComponent('api');

      const result = await lifecycle.stopComponent('database', {
        allowStopWithRunningDependents: true,
      });

      expect(result.success).toBe(true);
      expect(lifecycle.isComponentRunning('database')).toBe(false);
      expect(lifecycle.isComponentRunning('api')).toBe(true);
    });

    test('stopComponent should succeed when dependent is stopped', async () => {
      const lifecycle = new LifecycleManager({ logger });
      const database = new TestComponent(logger, { name: 'database' });
      const api = new TestComponent(logger, {
        name: 'api',
        dependencies: ['database'],
      });

      await lifecycle.registerComponent(database);
      await lifecycle.registerComponent(api);

      await lifecycle.startComponent('database');
      await lifecycle.startComponent('api');

      // Stop dependent first
      await lifecycle.stopComponent('api');

      // Now can stop database
      const result = await lifecycle.stopComponent('database');

      expect(result.success).toBe(true);
      expect(lifecycle.isComponentRunning('database')).toBe(false);
    });

    test('stopComponent should handle multiple dependents', async () => {
      const lifecycle = new LifecycleManager({ logger });
      const database = new TestComponent(logger, { name: 'database' });
      const api1 = new TestComponent(logger, {
        name: 'api1',
        dependencies: ['database'],
      });
      const api2 = new TestComponent(logger, {
        name: 'api2',
        dependencies: ['database'],
      });

      await lifecycle.registerComponent(database);
      await lifecycle.registerComponent(api1);
      await lifecycle.registerComponent(api2);

      await lifecycle.startComponent('database');
      await lifecycle.startComponent('api1');
      await lifecycle.startComponent('api2');

      const result = await lifecycle.stopComponent('database');

      expect(result.success).toBe(false);
      expect(result.code).toBe('has_running_dependents');
      expect(result.reason).toContain('api1');
      expect(result.reason).toContain('api2');
      expect(lifecycle.isComponentRunning('database')).toBe(true);
    });
  });

  describe('reportUnexpectedStop', () => {
    test('fires component:unexpected-stop then component:stopped when running', async () => {
      const lifecycle = new LifecycleManager({ logger });

      let reportFn!: (err?: Error) => boolean;

      class SelfStoppingComponent extends BaseComponent {
        public start(): void {
          // Capture the trigger so the test can call it
          reportFn = (err?: Error) => this.reportUnexpectedStop(err);
        }
        public stop(): void {}
      }

      const component = new SelfStoppingComponent(logger, {
        name: 'self-stop',
      });
      await lifecycle.registerComponent(component);
      await lifecycle.startComponent('self-stop');

      expect(lifecycle.isComponentRunning('self-stop')).toBe(true);

      const events: string[] = [];
      const unexpectedStopEvents: LifecycleManagerEventMap['component:unexpected-stop'][] =
        [];
      const stoppedEvents: LifecycleManagerEventMap['component:stopped'][] = [];
      lifecycle.on<LifecycleManagerEventMap['component:unexpected-stop']>(
        'component:unexpected-stop',
        (data) => {
          events.push('unexpected-stop');
          unexpectedStopEvents.push(data);
        },
      );
      lifecycle.on<LifecycleManagerEventMap['component:stopped']>(
        'component:stopped',
        (data) => {
          events.push('stopped');
          stoppedEvents.push(data);
        },
      );

      const err = new Error('connection lost');
      expect(reportFn(err)).toBe(true);

      expect(lifecycle.isComponentRunning('self-stop')).toBe(false);
      expect(lifecycle.getComponentStatus('self-stop')?.state).toBe('stopped');
      expect(events).toEqual(['unexpected-stop', 'stopped']);
      expect(unexpectedStopEvents).toHaveLength(1);
      expect(unexpectedStopEvents[0].name).toBe('self-stop');
      expect(unexpectedStopEvents[0].error).toBe(err);
      expect(stoppedEvents).toHaveLength(1);
      expect(stoppedEvents[0].name).toBe('self-stop');
      expect(stoppedEvents[0].status?.state).toBe('stopped');
    });

    test('a successful restart clears lastError from the previous run', async () => {
      // `lastError` on a component that is running again described a run that is over.
      // A reader taking it for the current one - a health dashboard, a restart policy -
      // was told the restart had not worked.
      const lifecycle = new LifecycleManager({ logger });

      let reportFn!: (err?: Error) => boolean;

      class SelfStoppingComponent extends BaseComponent {
        public start(): void {
          reportFn = (err?: Error) => this.reportUnexpectedStop(err);
        }
        public stop(): void {}
      }

      await lifecycle.registerComponent(
        new SelfStoppingComponent(logger, { name: 'again' }),
      );
      await lifecycle.startComponent('again');

      expect(reportFn(new Error('first run crash'))).toBe(true);
      expect(lifecycle.getComponentStatus('again')?.lastError?.message).toBe(
        'first run crash',
      );

      const result = await lifecycle.startComponent('again');

      expect(result.success).toBe(true);
      expect(lifecycle.getComponentStatus('again')?.state).toBe('running');
      expect(lifecycle.getComponentStatus('again')?.lastError).toBeNull();
    });

    test('lastError from the previous run stays readable while the restart is starting', async () => {
      // Documented on `ComponentStatus.lastError`: it is cleared when the new run reaches
      // `running`, not when it begins. A reader that wants "is this component failed"
      // reads it together with `state`.
      const lifecycle = new LifecycleManager({ logger });

      let reportFn!: (err?: Error) => boolean;
      let starts = 0;
      const gate = deferred();

      class SlowRestartComponent extends BaseComponent {
        public async start(): Promise<void> {
          starts++;
          reportFn = (err?: Error) => this.reportUnexpectedStop(err);

          if (starts === 2) {
            await gate.promise;
          }
        }
        public stop(): void {}
      }

      await lifecycle.registerComponent(
        new SlowRestartComponent(logger, { name: 'slow' }),
      );
      await lifecycle.startComponent('slow');

      expect(reportFn(new Error('first run crash'))).toBe(true);

      const restarting = lifecycle.startComponent('slow');
      try {
        await sleep(5);

        expect(lifecycle.getComponentStatus('slow')?.state).toBe('starting');
        expect(lifecycle.getComponentStatus('slow')?.lastError?.message).toBe(
          'first run crash',
        );

        gate.resolve();
        expect((await restarting).success).toBe(true);
        expect(lifecycle.getComponentStatus('slow')?.lastError).toBeNull();
      } finally {
        gate.resolve();
        await restarting;
      }
    });

    test("a new start clears the record of the previous run's unexpected stop", async () => {
      // The flag describes a stop that already happened, and `startComponent`'s
      // overlapping-failure rule reads it to decide whose error the caller is told about.
      // Left set across a restart it is an old crash answering for a new run, so it is
      // cleared with the state - the same reset the register, unregister and forced-stop
      // paths already do. Asserted on the map directly: no public reading of it survives
      // the restart, which is exactly the point. The rejection below is the shape that
      // would consult it, and it must come back as its own failure.
      const lifecycle = new LifecycleManager({ logger });

      let reportFn!: (err?: Error) => boolean;
      let starts = 0;

      class CrashThenRejectComponent extends BaseComponent {
        public async start(): Promise<void> {
          starts++;
          reportFn = (err?: Error) => this.reportUnexpectedStop(err);

          if (starts === 2) {
            await sleep(10);
            throw new Error('start rejected on restart');
          }
        }
        public stop(): void {}
      }

      await lifecycle.registerComponent(
        new CrashThenRejectComponent(logger, { name: 'restart' }),
      );
      await lifecycle.startComponent('restart');

      expect(reportFn(new Error('crashed the first time'))).toBe(true);
      expect(lifecycle.getComponentStatus('restart')?.state).toBe('stopped');

      const flags = (
        lifecycle as unknown as {
          state: { componentUnexpectedStopHadError: Map<string, boolean> };
        }
      ).state.componentUnexpectedStopHadError;

      expect(flags.get('restart')).toBe(true);

      const result = await lifecycle.startComponent('restart');

      expect(flags.has('restart')).toBe(false);
      expect(result.success).toBe(false);
      expect(result.code).toBe('error');
      expect(result.reason).toBe('start rejected on restart');
    });

    test('startComponent fails if component stops unexpectedly before start() completes', async () => {
      const lifecycle = new LifecycleManager({ logger });

      class SlowSelfStoppingComponent extends BaseComponent {
        public async start(): Promise<void> {
          const reportUnexpectedStop = this.getUnexpectedStopReporter();

          setTimeout(() => {
            reportUnexpectedStop(new Error('boot crash'));
          }, 10);

          await sleep(50);
        }

        public stop(): void {}
      }

      await lifecycle.registerComponent(
        new SlowSelfStoppingComponent(logger, { name: 'self-stop' }),
      );

      const result = await lifecycle.startComponent('self-stop');

      expect(result.success).toBe(false);
      expect(result.code).toBe('component_unexpected_stop');
      expect(result.reason).toBe('boot crash');
      expect(lifecycle.isComponentRunning('self-stop')).toBe(false);
      expect(lifecycle.getComponentStatus('self-stop')?.state).toBe('stopped');
      expect(
        lifecycle.getComponentStatus('self-stop')?.lastError?.message,
      ).toBe('boot crash');
    });

    test('startComponent preserves unexpected stop when start() rejects afterward', async () => {
      const lifecycle = new LifecycleManager({ logger });

      class RejectingSelfStoppingComponent extends BaseComponent {
        public async start(): Promise<void> {
          const reportUnexpectedStop = this.getUnexpectedStopReporter();

          setTimeout(() => {
            reportUnexpectedStop(new Error('boot crash'));
          }, 10);

          await sleep(30);
          throw new Error('start rejected after crash');
        }

        public stop(): void {}
      }

      await lifecycle.registerComponent(
        new RejectingSelfStoppingComponent(logger, { name: 'self-stop' }),
      );

      const result = await lifecycle.startComponent('self-stop');

      expect(result.success).toBe(false);
      expect(result.code).toBe('component_unexpected_stop');
      expect(result.reason).toBe('boot crash');
      expect(result.error?.message).toBe('boot crash');
      expect(lifecycle.isComponentRunning('self-stop')).toBe(false);
      expect(lifecycle.getComponentStatus('self-stop')?.state).toBe('stopped');
      expect(
        lifecycle.getComponentStatus('self-stop')?.lastError?.message,
      ).toBe('boot crash');
    });

    test('startComponent lets later thrown startup error win when unexpected stop had no error', async () => {
      const lifecycle = new LifecycleManager({ logger });

      class RejectingSignalOnlySelfStoppingComponent extends BaseComponent {
        public async start(): Promise<void> {
          const reportUnexpectedStop = this.getUnexpectedStopReporter();

          setTimeout(() => {
            reportUnexpectedStop();
          }, 10);

          await sleep(30);
          throw new Error('start rejected after stop signal');
        }

        public stop(): void {}
      }

      await lifecycle.registerComponent(
        new RejectingSignalOnlySelfStoppingComponent(logger, {
          name: 'self-stop',
        }),
      );

      const result = await lifecycle.startComponent('self-stop');

      expect(result.success).toBe(false);
      expect(result.code).toBe('error');
      expect(result.reason).toBe('start rejected after stop signal');
      expect(result.error?.message).toBe('start rejected after stop signal');
      expect(lifecycle.isComponentRunning('self-stop')).toBe(false);
      expect(lifecycle.getComponentStatus('self-stop')?.state).toBe(
        'registered',
      );
      expect(
        lifecycle.getComponentStatus('self-stop')?.lastError?.message,
      ).toBe('start rejected after stop signal');
    });

    test('startComponent keeps the descriptive reason when a timed-out component signaled a stop without an error', async () => {
      // `reportUnexpectedStop()` with no argument records `null`, not `undefined`, so a
      // guard that screens only for `undefined` hands `null` to `describeError` - which
      // answers `Non-error value thrown: null`, a non-empty string that then defeats the
      // `||` fallback below it. The component said nothing about why it stopped, so the
      // sentence naming it is the whole of what this can honestly report.
      const lifecycle = new LifecycleManager({ logger });

      class SignalOnlyThenHangingComponent extends BaseComponent {
        public async start(): Promise<void> {
          const reportUnexpectedStop = this.getUnexpectedStopReporter();

          setTimeout(() => {
            reportUnexpectedStop();
          }, 10);

          // Outlives `startupTimeoutMS`, so the start rejects with
          // `ComponentStartTimeoutError` after the signal-only stop is recorded.
          await sleep(200);
        }

        public stop(): void {}
      }

      await lifecycle.registerComponent(
        new SignalOnlyThenHangingComponent(logger, {
          name: 'signal-only-timeout',
          startupTimeoutMS: 50,
        }),
      );

      const result = await lifecycle.startComponent('signal-only-timeout');

      expect(result.success).toBe(false);
      expect(result.code).toBe('component_unexpected_stop');
      expect(result.reason).toBe(
        'Component "signal-only-timeout" stopped unexpectedly during startup',
      );
      expect(result.reason).not.toContain('Non-error value thrown');
      // `reason` and `error` are built from the same absent value, so they have to tell
      // the same story - the bug was that only `error` treated `null` as absent.
      expect(result.error?.message).toBe(
        'Component "signal-only-timeout" stopped unexpectedly during startup',
      );
      expect(lifecycle.isComponentRunning('signal-only-timeout')).toBe(false);
      expect(lifecycle.getComponentStatus('signal-only-timeout')?.state).toBe(
        'stopped',
      );
    });

    test('error is preserved in component status after unexpected stop', async () => {
      const lifecycle = new LifecycleManager({ logger });

      let reportFn!: (err?: Error) => boolean;

      class SelfStoppingComponent extends BaseComponent {
        public start(): void {
          reportFn = (err?: Error) => this.reportUnexpectedStop(err);
        }
        public stop(): void {}
      }

      const component = new SelfStoppingComponent(logger, {
        name: 'self-stop',
      });
      await lifecycle.registerComponent(component);
      await lifecycle.startComponent('self-stop');

      const err = new Error('worker crashed');
      expect(reportFn(err)).toBe(true);

      const status = lifecycle.getComponentStatus('self-stop');
      expect(status?.lastError?.message).toBe('worker crashed');
    });

    test('is a no-op when component is already being stopped by the manager', async () => {
      const lifecycle = new LifecycleManager({ logger });

      let reportFn!: (err?: Error) => boolean;

      class SelfStoppingComponent extends BaseComponent {
        public start(): void {
          reportFn = (err?: Error) => this.reportUnexpectedStop(err);
        }
        public async stop(): Promise<void> {
          await Promise.resolve();
        }
      }

      const component = new SelfStoppingComponent(logger, {
        name: 'self-stop',
      });
      await lifecycle.registerComponent(component);
      await lifecycle.startComponent('self-stop');

      const unexpectedStopEvents: LifecycleManagerEventMap['component:unexpected-stop'][] =
        [];
      lifecycle.on<LifecycleManagerEventMap['component:unexpected-stop']>(
        'component:unexpected-stop',
        (data) => {
          unexpectedStopEvents.push(data);
        },
      );

      // Stop via manager then immediately call report — handler is already cleared
      const stopPromise = lifecycle.stopComponent('self-stop');
      expect(reportFn(new Error('too late'))).toBe(false);
      await stopPromise;

      expect(unexpectedStopEvents).toHaveLength(0);
      expect(lifecycle.getComponentStatus('self-stop')?.state).toBe('stopped');
    });

    test('is a no-op after component is unregistered', async () => {
      const lifecycle = new LifecycleManager({ logger });

      let reportFn!: (err?: Error) => boolean;

      class SelfStoppingComponent extends BaseComponent {
        public start(): void {
          reportFn = (err?: Error) => this.reportUnexpectedStop(err);
        }
        public stop(): void {}
      }

      const component = new SelfStoppingComponent(logger, {
        name: 'self-stop',
      });
      await lifecycle.registerComponent(component);
      await lifecycle.startComponent('self-stop');
      await lifecycle.stopComponent('self-stop');
      await lifecycle.unregisterComponent('self-stop');

      const unexpectedStopEvents: LifecycleManagerEventMap['component:unexpected-stop'][] =
        [];
      lifecycle.on<LifecycleManagerEventMap['component:unexpected-stop']>(
        'component:unexpected-stop',
        (data) => {
          unexpectedStopEvents.push(data);
        },
      );

      expect(reportFn(new Error('ignored'))).toBe(false);

      expect(unexpectedStopEvents).toHaveLength(0);
    });

    test('handler is re-armed after stop and restart', async () => {
      const lifecycle = new LifecycleManager({ logger });

      let reportFn!: (err?: Error) => boolean;

      class SelfStoppingComponent extends BaseComponent {
        public start(): void {
          reportFn = (err?: Error) => this.reportUnexpectedStop(err);
        }
        public stop(): void {}
      }

      const component = new SelfStoppingComponent(logger, {
        name: 'self-stop',
      });
      await lifecycle.registerComponent(component);
      await lifecycle.startComponent('self-stop');
      await lifecycle.stopComponent('self-stop');
      await lifecycle.startComponent('self-stop');

      const unexpectedStopEvents: LifecycleManagerEventMap['component:unexpected-stop'][] =
        [];
      lifecycle.on<LifecycleManagerEventMap['component:unexpected-stop']>(
        'component:unexpected-stop',
        (data) => {
          unexpectedStopEvents.push(data);
        },
      );

      expect(reportFn(new Error('second run crash'))).toBe(true);

      expect(unexpectedStopEvents).toHaveLength(1);
      expect(lifecycle.getComponentStatus('self-stop')?.state).toBe('stopped');
    });

    test('stale unexpected-stop callback from previous run is ignored after restart', async () => {
      const lifecycle = new LifecycleManager({ logger });

      const reportFns: Array<(err?: Error) => boolean> = [];

      class SelfStoppingComponent extends BaseComponent {
        public start(): void {
          reportFns.push(this.getUnexpectedStopReporter());
        }
        public stop(): void {}
      }

      const component = new SelfStoppingComponent(logger, {
        name: 'self-stop',
      });
      await lifecycle.registerComponent(component);
      await lifecycle.startComponent('self-stop');

      const firstRunReport = reportFns[0];

      await lifecycle.stopComponent('self-stop');
      await lifecycle.startComponent('self-stop');

      const unexpectedStopEvents: LifecycleManagerEventMap['component:unexpected-stop'][] =
        [];
      lifecycle.on<LifecycleManagerEventMap['component:unexpected-stop']>(
        'component:unexpected-stop',
        (data) => {
          unexpectedStopEvents.push(data);
        },
      );

      expect(firstRunReport(new Error('stale callback'))).toBe(false);

      expect(unexpectedStopEvents).toHaveLength(0);
      expect(lifecycle.getComponentStatus('self-stop')?.state).toBe('running');

      expect(reportFns[1](new Error('current run crash'))).toBe(true);

      expect(unexpectedStopEvents).toHaveLength(1);
      expect(unexpectedStopEvents[0].error?.message).toBe('current run crash');
      expect(lifecycle.getComponentStatus('self-stop')?.state).toBe('stopped');
    });

    test('stale direct reportUnexpectedStop reference from previous run is ignored after restart', async () => {
      const lifecycle = new LifecycleManager({ logger });

      const reportFns: Array<(err?: Error) => boolean> = [];

      class SelfStoppingComponent extends BaseComponent {
        public start(): void {
          reportFns.push(this.reportUnexpectedStop);
        }
        public stop(): void {}
      }

      const component = new SelfStoppingComponent(logger, {
        name: 'self-stop',
      });
      await lifecycle.registerComponent(component);
      await lifecycle.startComponent('self-stop');

      const firstRunReport = reportFns[0];

      await lifecycle.stopComponent('self-stop');
      await lifecycle.startComponent('self-stop');

      const unexpectedStopEvents: LifecycleManagerEventMap['component:unexpected-stop'][] =
        [];
      lifecycle.on<LifecycleManagerEventMap['component:unexpected-stop']>(
        'component:unexpected-stop',
        (data) => {
          unexpectedStopEvents.push(data);
        },
      );

      expect(firstRunReport(new Error('stale callback'))).toBe(false);

      expect(unexpectedStopEvents).toHaveLength(0);
      expect(lifecycle.getComponentStatus('self-stop')?.state).toBe('running');

      expect(reportFns[1](new Error('current run crash'))).toBe(true);

      expect(unexpectedStopEvents).toHaveLength(1);
      expect(unexpectedStopEvents[0].error?.message).toBe('current run crash');
      expect(lifecycle.getComponentStatus('self-stop')?.state).toBe('stopped');
    });

    test('getSelfStatus returns own component status', async () => {
      const lifecycle = new LifecycleManager({ logger });

      let capturedStatus: ReturnType<BaseComponent['getSelfStatus']>;

      class StatusCheckComponent extends BaseComponent {
        // Expose protected method for testing
        public getSelfStatus(): ReturnType<BaseComponent['getSelfStatus']> {
          return super.getSelfStatus();
        }
        public start(): void {}
        public stop(): void {}
      }

      const component = new StatusCheckComponent(logger, { name: 'checker' });
      await lifecycle.registerComponent(component);
      await lifecycle.startComponent('checker');

      capturedStatus = component.getSelfStatus();
      expect(capturedStatus?.state).toBe('running');

      await lifecycle.stopComponent('checker');

      capturedStatus = component.getSelfStatus();
      expect(capturedStatus?.state).toBe('stopped');
    });

    test('getSelfStatus returns undefined before registration', () => {
      class StatusCheckComponent extends BaseComponent {
        public getSelfStatus(): ReturnType<BaseComponent['getSelfStatus']> {
          return super.getSelfStatus();
        }
        public start(): void {}
        public stop(): void {}
      }

      const component = new StatusCheckComponent(logger, { name: 'checker' });

      expect(component.getSelfStatus()).toBeUndefined();
    });

    test('fires without an error when called with no argument', async () => {
      const lifecycle = new LifecycleManager({ logger });

      let reportFn!: () => boolean;

      class SelfStoppingComponent extends BaseComponent {
        public start(): void {
          reportFn = () => this.reportUnexpectedStop();
        }
        public stop(): void {}
      }

      const component = new SelfStoppingComponent(logger, {
        name: 'self-stop',
      });
      await lifecycle.registerComponent(component);
      await lifecycle.startComponent('self-stop');

      const unexpectedStopEvents: LifecycleManagerEventMap['component:unexpected-stop'][] =
        [];
      lifecycle.on<LifecycleManagerEventMap['component:unexpected-stop']>(
        'component:unexpected-stop',
        (data) => {
          unexpectedStopEvents.push(data);
        },
      );

      expect(reportFn()).toBe(true);

      expect(unexpectedStopEvents).toHaveLength(1);
      expect(unexpectedStopEvents[0].error).toBeUndefined();
      expect(lifecycle.getComponentStatus('self-stop')?.state).toBe('stopped');
    });

    test('reportUnexpectedStop without an error clears stale lastError', async () => {
      const lifecycle = new LifecycleManager({ logger });

      let reportFn!: (err?: Error) => boolean;

      class SelfStoppingComponent extends BaseComponent {
        public start(): void {
          reportFn = (err?: Error) => this.reportUnexpectedStop(err);
        }
        public stop(): void {}
      }

      const component = new SelfStoppingComponent(logger, {
        name: 'self-stop',
      });
      await lifecycle.registerComponent(component);
      await lifecycle.startComponent('self-stop');

      expect(reportFn(new Error('first run crash'))).toBe(true);
      expect(
        lifecycle.getComponentStatus('self-stop')?.lastError?.message,
      ).toBe('first run crash');

      await lifecycle.startComponent('self-stop');

      expect(reportFn()).toBe(true);
      expect(lifecycle.getComponentStatus('self-stop')?.state).toBe('stopped');
      expect(lifecycle.getComponentStatus('self-stop')?.lastError).toBeNull();
    });

    test('detaches process signals when the last running component stops unexpectedly', async () => {
      const lifecycle = new LifecycleManager({
        logger,
        attachSignalsOnStart: true,
        detachSignalsOnStop: true,
      });

      let reportFn!: (err?: Error) => boolean;

      class SelfStoppingComponent extends BaseComponent {
        public start(): void {
          reportFn = (err?: Error) => this.reportUnexpectedStop(err);
        }
        public stop(): void {}
      }

      await lifecycle.registerComponent(
        new SelfStoppingComponent(logger, { name: 'self-stop' }),
      );
      await lifecycle.startComponent('self-stop');

      expect(lifecycle.getSignalStatus().isAttached).toBe(true);

      expect(reportFn(new Error('lost connection'))).toBe(true);

      expect(lifecycle.getComponentStatus('self-stop')?.state).toBe('stopped');
      expect(lifecycle.getSignalStatus().isAttached).toBe(false);
    });
  });

  describe('Abort Callbacks', () => {
    test('start failure logs raw error object to sinks', async () => {
      const lifecycle = new LifecycleManager({ logger });

      class FailingStartComponent extends BaseComponent {
        public start(): Promise<void> {
          return Promise.reject(new Error('Start error'));
        }

        public stop(): Promise<void> {
          return Promise.resolve();
        }
      }

      const component = new FailingStartComponent(logger, {
        name: 'test',
        startupTimeoutMS: 50,
      });

      await lifecycle.registerComponent(component);
      const result = await lifecycle.startComponent('test');

      expect(result.success).toBe(false);

      const errorLog = arraySink.logs.find(
        (entry) =>
          entry.type === 'error' &&
          entry.entityName === 'test' &&
          entry.message.startsWith('Component failed to start'),
      );

      expect(errorLog).toBeDefined();
      expect(errorLog?.error).toBeUndefined();
      expect(errorLog?.params?.error).toBeInstanceOf(Error);
      expect((errorLog?.params?.error as Error).message).toBe('Start error');
    });

    test('the start signal should be aborted on startup timeout', async () => {
      const lifecycle = new LifecycleManager({ logger });

      class AbortableStartComponent extends BaseComponent {
        public abortCalled = false;

        public async start(signal: AbortSignal) {
          signal.addEventListener('abort', () => {
            this.abortCalled = true;
          });
          await sleep(200);
        }

        public stop(): Promise<void> {
          return Promise.resolve();
        }
      }

      const component = new AbortableStartComponent(logger, {
        name: 'test',
        startupTimeoutMS: 50,
      });

      await lifecycle.registerComponent(component);
      await lifecycle.startComponent('test');

      expect(component.abortCalled).toBe(true);

      const errorLog = arraySink.logs.find(
        (entry) =>
          entry.type === 'error' &&
          entry.entityName === 'test' &&
          entry.message.startsWith('Component startup timed out'),
      );

      expect(errorLog).toBeDefined();
      expect(errorLog?.error).toBeUndefined();
      expect(errorLog?.params?.error).toBeInstanceOf(Error);
      expect((errorLog?.params?.error as Error).message).toBe(
        'Component "test" start timed out after 50ms',
      );
    });

    test('should auto-stop a component after startup timeout by default (ownsLateStartCleanup: false)', async () => {
      const lifecycle = new LifecycleManager({ logger });

      const gate = deferred();

      class LateResolvingStartComponent extends BaseComponent {
        public stopCalled = false;

        public start() {
          return gate.promise;
        }

        public stop(): void {
          this.stopCalled = true;
        }
      }

      const component = new LateResolvingStartComponent(logger, {
        name: 'test',
        startupTimeoutMS: 20,
      });

      await lifecycle.registerComponent(component);
      const result = await lifecycle.startComponent('test');

      expect(result.success).toBe(false);
      expect(result.code).toBe('component_startup_timeout');

      gate.resolve();
      await sleep(20);

      expect(component.stopCalled).toBe(true);
      expect(lifecycle.isComponentRunning('test')).toBe(false);
      expect(lifecycle.getComponentStatus('test')?.lastError).toBe(
        result.error,
      );
      expect(lifecycle.getComponentStatus('test')?.state).toBe(
        'starting-timed-out',
      );
    });

    test('an instance is not registered again while its earlier timed-out start() is still running', async () => {
      const lifecycle = new LifecycleManager({ logger });

      const gates = [deferred(), deferred()];

      class ReRegisteredStartComponent extends BaseComponent {
        public stopCalledCount = 0;
        private startCallCount = 0;

        public start() {
          return gates[this.startCallCount++].promise;
        }

        public stop(): void {
          this.stopCalledCount += 1;
        }
      }

      const component = new ReRegisteredStartComponent(logger, {
        name: 'test',
        startupTimeoutMS: 20,
      });

      await lifecycle.registerComponent(component);

      const firstResult = await lifecycle.startComponent('test');
      expect(firstResult.success).toBe(false);
      expect(firstResult.code).toBe('component_startup_timeout');

      const unregisterResult = await lifecycle.unregisterComponent('test');
      expect(unregisterResult.success).toBe(true);

      // One start at a time, by instance: the same object cannot come back while its
      // first start() is still running.
      const refused = await lifecycle.registerComponent(component);
      expect(refused.code).toBe('component_already_starting');

      // The first start() settles; its late completion belongs to the old
      // registration, so nothing is stopped, and the instance can come back.
      gates[0].resolve();
      await sleep(20);
      expect(component.stopCalledCount).toBe(0);
      expect((await lifecycle.registerComponent(component)).success).toBe(true);
      const secondResult = await lifecycle.startComponent('test');
      expect(secondResult.code).toBe('component_startup_timeout');
      gates[1].resolve();
      await sleep(20);
      expect(component.stopCalledCount).toBe(1);
      expect(lifecycle.isComponentRunning('test')).toBe(false);
    });

    test('the start signal should NOT be aborted when start() fails (non-timeout)', async () => {
      const lifecycle = new LifecycleManager({ logger });

      class FailingStartComponent extends BaseComponent {
        public abortCalled = false;

        public start(signal: AbortSignal): Promise<void> {
          signal.addEventListener('abort', () => {
            this.abortCalled = true;
          });
          return Promise.reject(new Error('Start error'));
        }

        public stop(): Promise<void> {
          return Promise.resolve();
        }
      }

      const component = new FailingStartComponent(logger, {
        name: 'test',
        startupTimeoutMS: 50,
      });

      await lifecycle.registerComponent(component);
      const result = await lifecycle.startComponent('test');

      expect(result.success).toBe(false);

      // Wait beyond the timeout window to ensure no stray timer fires.
      await sleep(120);
      expect(component.abortCalled).toBe(false);
    });

    test('the stop signal should be aborted on stop timeout', async () => {
      const lifecycle = new LifecycleManager({ logger });

      class AbortableStopComponent extends BaseComponent {
        public abortCalled = false;

        public start(): Promise<void> {
          return Promise.resolve();
        }

        public async stop(signal: AbortSignal) {
          signal.addEventListener('abort', () => {
            this.abortCalled = true;
          });
          await sleep(2000);
        }
      }

      const component = new AbortableStopComponent(logger, {
        name: 'test',
        shutdownGracefulTimeoutMS: 1000,
      });

      await lifecycle.registerComponent(component);
      await lifecycle.startComponent('test');
      await lifecycle.stopComponent('test');

      expect(component.abortCalled).toBe(true);
    });

    test('the stop signal should NOT be aborted when stop() fails (non-timeout)', async () => {
      const lifecycle = new LifecycleManager({ logger });

      class FailingStopComponent extends BaseComponent {
        public abortCalled = false;

        public start(): Promise<void> {
          return Promise.resolve();
        }

        public stop(signal: AbortSignal): Promise<void> {
          signal.addEventListener('abort', () => {
            this.abortCalled = true;
          });
          return Promise.reject(new Error('Stop error'));
        }
      }

      const component = new FailingStopComponent(logger, {
        name: 'test',
        shutdownGracefulTimeoutMS: 50,
      });

      await lifecycle.registerComponent(component);
      await lifecycle.startComponent('test');
      const result = await lifecycle.stopComponent('test');

      expect(result.success).toBe(false);

      // Wait beyond the timeout window to ensure no stray timer fires.
      await sleep(120);
      expect(component.abortCalled).toBe(false);
    });
  });

  describe('Event Emission', () => {
    test('should emit component:registered event', async () => {
      const lifecycle = new LifecycleManager({ logger });
      const component = new TestComponent(logger, { name: 'test' });

      let emittedData: any;
      lifecycle.on('component:registered', (data) => {
        emittedData = data;
      });

      await lifecycle.registerComponent(component);

      expect(emittedData).toBeDefined();
      expect(emittedData.name).toBe('test');
      expect(emittedData.action).toBe('register');
      expect(emittedData.registrationIndexBefore).toBeNull();
      expect(emittedData.registrationIndexAfter).toBe(0);
      expect(Array.isArray(emittedData.startupOrder)).toBe(true);
    });

    test('should emit component:starting and component:started events', async () => {
      const lifecycle = new LifecycleManager({ logger });
      const component = new TestComponent(logger, { name: 'test' });

      await lifecycle.registerComponent(component);

      const events: string[] = [];
      lifecycle.on('component:starting', () => {
        events.push('starting');
      });
      let startedPayload: any;
      lifecycle.on('component:started', (data) => {
        events.push('started');
        startedPayload = data;
      });

      await lifecycle.startComponent('test');

      expect(events).toEqual(['starting', 'started']);
      expect(startedPayload?.status?.name).toBe('test');
      expect(startedPayload?.status?.state).toBe('running');
    });

    test('should emit component:stopping and component:stopped events', async () => {
      const lifecycle = new LifecycleManager({ logger });
      const component = new TestComponent(logger, { name: 'test' });

      await lifecycle.registerComponent(component);
      await lifecycle.startComponent('test');

      const events: string[] = [];
      lifecycle.on('component:stopping', () => {
        events.push('stopping');
      });
      let stoppedPayload: any;
      lifecycle.on('component:stopped', (data) => {
        events.push('stopped');
        stoppedPayload = data;
      });

      await lifecycle.stopComponent('test');

      expect(events).toEqual(['stopping', 'stopped']);
      expect(stoppedPayload?.status?.name).toBe('test');
      expect(stoppedPayload?.status?.state).toBe('stopped');
    });

    test('should emit component:start-timeout event on startup timeout', async () => {
      const lifecycle = new LifecycleManager({ logger });

      const component = new SlowStartComponent(logger, 'slow', 200);

      await lifecycle.registerComponent(component);

      let didTimeoutEmit = false;
      let timeoutPayload: any;
      lifecycle.on('component:start-timeout', (data) => {
        didTimeoutEmit = true;
        timeoutPayload = data;
      });

      await lifecycle.startComponent('slow');

      expect(didTimeoutEmit).toBe(true);
      expect(timeoutPayload?.name).toBe('slow');
      expect(timeoutPayload?.timeoutMS).toBe(50);
    });

    test('should emit component:stalled event on stop timeout', async () => {
      const lifecycle = new LifecycleManager({ logger });

      const component = new SlowStopComponent(logger, 'slow', 2000);

      await lifecycle.registerComponent(component);
      await lifecycle.startComponent('slow');

      let didStallEmit = false;
      let stalledPayload: any;
      lifecycle.on('component:stalled', (data) => {
        didStallEmit = true;
        stalledPayload = data;
      });

      await lifecycle.stopComponent('slow');

      expect(didStallEmit).toBe(true);
      expect(stalledPayload?.name).toBe('slow');
      expect(stalledPayload?.stallInfo?.reason).toBe('timeout');
      expect(stalledPayload?.code).toBe('component_shutdown_timeout');
    });

    test('event handler errors should not break lifecycle operations', async () => {
      const lifecycle = new LifecycleManager({ logger });
      const component = new TestComponent(logger, { name: 'test' });

      await lifecycle.registerComponent(component);

      lifecycle.on('component:starting', () => {
        throw new Error('Handler error');
      });

      // Should not throw despite handler error
      const result = await lifecycle.startComponent('test');
      expect(result.success).toBe(true);
    });
  });

  describe('State Transitions', () => {
    test('component state should transition correctly through lifecycle', async () => {
      const lifecycle = new LifecycleManager({ logger });
      const component = new TestComponent(logger, { name: 'test' });

      await lifecycle.registerComponent(component);
      const registeredStatus = requireDefined(
        lifecycle.getComponentStatus('test'),
        'registeredStatus',
      );
      expect(registeredStatus.state).toBe('registered');

      const startPromise = lifecycle.startComponent('test');
      // Note: state might be 'starting' or 'running' depending on timing
      await startPromise;
      const runningStatus = requireDefined(
        lifecycle.getComponentStatus('test'),
        'runningStatus',
      );
      expect(runningStatus.state).toBe('running');

      const stopPromise = lifecycle.stopComponent('test');
      await stopPromise;
      const stoppedStatus = requireDefined(
        lifecycle.getComponentStatus('test'),
        'stoppedStatus',
      );
      expect(stoppedStatus.state).toBe('stopped');
    });

    test('failed start should reset state to registered', async () => {
      const lifecycle = new LifecycleManager({ logger });

      const component = new FailingStartComponent(
        logger,
        'failing',
        'Start failed',
      );

      await lifecycle.registerComponent(component);
      await lifecycle.startComponent('failing');

      const failedStartStatus = requireDefined(
        lifecycle.getComponentStatus('failing'),
        'failedStartStatus',
      );
      expect(failedStartStatus.state).toBe('registered');
    });

    test('failed/timed-out stop should set state to stalled', async () => {
      const lifecycle = new LifecycleManager({ logger });

      const component = new FailingStopComponent(
        logger,
        'failing',
        'Stop failed',
      );

      await lifecycle.registerComponent(component);
      await lifecycle.startComponent('failing');
      await lifecycle.stopComponent('failing');

      const failedStopStatus = requireDefined(
        lifecycle.getComponentStatus('failing'),
        'failedStopStatus',
      );
      expect(failedStopStatus.state).toBe('stalled');
    });

    test('getLastShutdownResult returns null before shutdown and result after', async () => {
      const lifecycle = new LifecycleManager({ logger });
      await lifecycle.registerComponent(
        new TestComponent(logger, { name: 'comp' }),
      );

      expect(lifecycle.getLastShutdownResult()).toBeNull();

      await lifecycle.startAllComponents();
      await lifecycle.stopAllComponents();

      const result = lifecycle.getLastShutdownResult();
      expect(result).not.toBeNull();
      expect(result?.success).toBe(true);
    });
  });
});

describe('LifecycleManager - Bulk Operations', () => {
  let logger: Logger;
  let arraySink: ArraySink;

  beforeEach(() => {
    arraySink = new ArraySink();
    logger = new Logger({
      sinks: [arraySink],
      callProcessExit: false,
    });
  });

  describe('startAllComponents()', () => {
    test('should reject when no components are registered', async () => {
      const lifecycle = new LifecycleManager({ logger });

      const result = await lifecycle.startAllComponents();

      expect(result.success).toBe(false);
      expect(result.code).toBe('no_components_registered');
    });

    test('should start all components in registration order', async () => {
      const lifecycle = new LifecycleManager({ logger });

      const startOrder: string[] = [];

      class OrderedComponent extends BaseComponent {
        public start(): Promise<void> {
          startOrder.push(this.getName());
          return Promise.resolve();
        }
        public stop(): Promise<void> {
          return Promise.resolve();
        }
      }

      await lifecycle.registerComponent(
        new OrderedComponent(logger, { name: 'first' }),
      );
      await lifecycle.registerComponent(
        new OrderedComponent(logger, { name: 'second' }),
      );
      await lifecycle.registerComponent(
        new OrderedComponent(logger, { name: 'third' }),
      );

      const result = await lifecycle.startAllComponents();

      expect(result.success).toBe(true);
      expect(result.startedComponents).toEqual(['first', 'second', 'third']);
      expect(startOrder).toEqual(['first', 'second', 'third']);
    });

    test('should reject if partial state (some already running)', async () => {
      const lifecycle = new LifecycleManager({ logger });

      await lifecycle.registerComponent(
        new TestComponent(logger, { name: 'comp1' }),
      );
      await lifecycle.registerComponent(
        new TestComponent(logger, { name: 'comp2' }),
      );

      // Start one component manually
      await lifecycle.startComponent('comp1');

      // Try to start all - should fail
      const result = await lifecycle.startAllComponents();

      expect(result.success).toBe(false);
      expect(result.startedComponents).toEqual(['comp1']); // Only comp1 was running
    });

    test('should return success if all components already running', async () => {
      const lifecycle = new LifecycleManager({ logger });

      await lifecycle.registerComponent(
        new TestComponent(logger, { name: 'comp1' }),
      );
      await lifecycle.registerComponent(
        new TestComponent(logger, { name: 'comp2' }),
      );

      // Start all components
      await lifecycle.startAllComponents();

      // Try to start all again - should succeed with no-op
      const result = await lifecycle.startAllComponents();

      expect(result.success).toBe(true);
      expect(result.startedComponents).toEqual(['comp1', 'comp2']);
    });

    test('should trigger rollback when required component fails', async () => {
      const lifecycle = new LifecycleManager({ logger });

      const stopOrder: string[] = [];

      class TrackingComponent extends BaseComponent {
        public start(): Promise<void> {
          return Promise.resolve();
        }
        public stop(): Promise<void> {
          stopOrder.push(this.getName());
          return Promise.resolve();
        }
      }

      class FailingComponent extends BaseComponent {
        public start(): Promise<void> {
          return Promise.reject(new Error('Startup failed'));
        }
        public stop(): Promise<void> {
          stopOrder.push(this.getName());
          return Promise.resolve();
        }
      }

      await lifecycle.registerComponent(
        new TrackingComponent(logger, { name: 'comp1' }),
      );
      await lifecycle.registerComponent(
        new TrackingComponent(logger, { name: 'comp2' }),
      );
      await lifecycle.registerComponent(
        new FailingComponent(logger, { name: 'failing' }),
      );
      await lifecycle.registerComponent(
        new TrackingComponent(logger, { name: 'comp4' }),
      );

      const result = await lifecycle.startAllComponents();

      expect(result.success).toBe(false);
      expect(result.startedComponents).toEqual([]);
      // Rollback should stop comp1 and comp2 in reverse order
      expect(stopOrder).toEqual(['comp2', 'comp1']);
    });

    test('should rollback in reverse order', async () => {
      const lifecycle = new LifecycleManager({ logger });

      const startOrder: string[] = [];
      const stopOrder: string[] = [];

      class TrackingComponent extends BaseComponent {
        public start(): Promise<void> {
          startOrder.push(this.getName());
          return Promise.resolve();
        }
        public stop(): Promise<void> {
          stopOrder.push(this.getName());
          return Promise.resolve();
        }
      }

      await lifecycle.registerComponent(
        new TrackingComponent(logger, { name: 'a' }),
      );
      await lifecycle.registerComponent(
        new TrackingComponent(logger, { name: 'b' }),
      );
      await lifecycle.registerComponent(
        new TrackingComponent(logger, { name: 'c' }),
      );
      await lifecycle.registerComponent(
        new FailingStartComponent(logger, 'fail', 'Startup failed'),
      );

      await lifecycle.startAllComponents();

      expect(startOrder).toEqual(['a', 'b', 'c']);
      expect(stopOrder).toEqual(['c', 'b', 'a']); // Reverse order
    });

    test('should handle optional components without triggering rollback', async () => {
      const lifecycle = new LifecycleManager({ logger });

      class FailingComponent extends BaseComponent {
        public start(): Promise<void> {
          return Promise.reject(new Error('Optional component failed'));
        }
        public stop(): Promise<void> {
          return Promise.resolve();
        }
      }

      await lifecycle.registerComponent(
        new TestComponent(logger, { name: 'comp1' }),
      );
      await lifecycle.registerComponent(
        new FailingComponent(logger, { name: 'optional', optional: true }),
      );
      await lifecycle.registerComponent(
        new TestComponent(logger, { name: 'comp2' }),
      );

      const result = await lifecycle.startAllComponents();

      expect(result.success).toBe(true);
      expect(result.startedComponents).toEqual(['comp1', 'comp2']);
      expect(result.failedOptionalComponents).toHaveLength(1);
      expect(result.failedOptionalComponents[0].name).toBe('optional');

      // Optional component should have 'failed' state
      const optionalStatus = lifecycle.getComponentStatus('optional');
      expect(optionalStatus?.state).toBe('failed');
    });

    test('should handle shutdown signal during startup', async () => {
      const lifecycle = new LifecycleManager({ logger });

      const stopOrder: string[] = [];
      const entered = deferred();
      const gate = deferred();

      class SlowComponent extends BaseComponent {
        public start(): Promise<void> {
          entered.resolve();
          return gate.promise;
        }
        public stop(): Promise<void> {
          stopOrder.push(this.getName());
          return Promise.resolve();
        }
      }

      await lifecycle.registerComponent(
        new SlowComponent(logger, { name: 'comp1' }),
      );
      await lifecycle.registerComponent(
        new SlowComponent(logger, { name: 'comp2' }),
      );
      await lifecycle.registerComponent(
        new SlowComponent(logger, { name: 'comp3' }),
      );
      await lifecycle.registerComponent(
        new SlowComponent(logger, { name: 'comp4' }),
      );

      // Start all components
      const startPromise = lifecycle.startAllComponents();

      // Only the first component is starting
      await entered.promise;

      // Trigger shutdown during startup (simulate by holding the latch - the running
      // pass - directly)
      // Note: This is a bit hacky for testing, but we're testing the internal behavior
      (
        lifecycle as unknown as { state: { activeShutdownPass: unknown } }
      ).state.activeShutdownPass = {
        shutdownRequested: false,
        isRestartStopPhase: false,
        notifyChange: () => {},
      };

      gate.resolve();
      const result = await startPromise;

      expect(result.success).toBe(false);
      expect(result.startedComponents).toEqual([]);
      // Should have rolled back started components
      expect(stopOrder.length).toBeGreaterThan(0);
    });

    test('should not emit duplicate shutdown events when stopAllComponents() called during startup', async () => {
      const lifecycle = new LifecycleManager({ logger });

      // Track shutdown events
      let shutdownInitiatedCount = 0;
      let shutdownCompletedCount = 0;
      let wasDuringStartup: boolean | undefined;

      lifecycle.on(
        'lifecycle-manager:shutdown-initiated',
        (data: { method: string; duringStartup: boolean }) => {
          shutdownInitiatedCount++;
          wasDuringStartup = data.duringStartup;
        },
      );

      let shutdownCompletedPayload: any;
      lifecycle.on('lifecycle-manager:shutdown-completed', (data) => {
        shutdownCompletedCount++;
        shutdownCompletedPayload = data;
      });

      await lifecycle.registerComponent(
        new SlowStartComponent(logger, 'comp1', 50),
      );
      await lifecycle.registerComponent(
        new SlowStartComponent(logger, 'comp2', 50),
      );

      // Start all components
      const startPromise = lifecycle.startAllComponents();

      // Wait a bit for startup to begin
      await sleep(10);

      // Call stopAllComponents() during startup
      const stopPromise = lifecycle.stopAllComponents();

      await Promise.all([startPromise, stopPromise]);

      // Verify shutdown events emitted only once (by stopAllComponents)
      expect(shutdownInitiatedCount).toBe(1);
      expect(shutdownCompletedCount).toBe(1);
      // Verify duringStartup flag is correctly set to true
      expect(wasDuringStartup).toBe(true);
      expect(shutdownCompletedPayload?.method).toBe('manual');
      expect(shutdownCompletedPayload?.duringStartup).toBe(true);
      // Shutdown joins the start's automatic cleanup before completing.
      expect(shutdownCompletedPayload?.success).toBe(true);
    });

    test('should stop a component that finishes starting after shutdown begins', async () => {
      const lifecycle = new LifecycleManager({ logger });

      class DelayedStartComponent extends BaseComponent {
        public started = false;
        public stopCalled = false;

        private readonly delayMS: number;

        constructor(componentLogger: Logger, name: string, delayMS: number) {
          super(componentLogger, {
            name,
            startupTimeoutMS: delayMS + 200,
          });
          this.delayMS = delayMS;
        }

        public async start(): Promise<void> {
          await sleep(this.delayMS);
          this.started = true;
        }

        public stop(): void {
          this.stopCalled = true;
          this.started = false;
        }
      }

      const fast = new TestComponent(logger, { name: 'fast' });
      const slow = new DelayedStartComponent(logger, 'slow', 75);

      await lifecycle.registerComponent(fast);
      await lifecycle.registerComponent(slow);

      const startPromise = lifecycle.startAllComponents();

      await sleep(10);

      const [startResult, stopResult] = await Promise.all([
        startPromise,
        lifecycle.stopAllComponents(),
      ]);

      expect(startResult.success).toBe(false);
      expect(startResult.code).toBe('shutdown_in_progress');
      expect(stopResult.success).toBe(true);
      expect(lifecycle.isComponentRunning('fast')).toBe(false);
      expect(lifecycle.isComponentRunning('slow')).toBe(false);
      expect(slow.stopCalled).toBe(true);
      expect(slow.started).toBe(false);
      const slowStatus = lifecycle.getComponentStatus('slow');
      expect(slowStatus).toBeDefined();
      expect(slowStatus?.state).toBe('stopped');
    });

    test('shutdown owns rollback when it begins during startup and continues past an in-flight stop', async () => {
      let releaseLastStart!: () => void;
      const lastStart = new Promise<void>((resolve) => {
        releaseLastStart = resolve;
      });
      const stopped: string[] = [];

      class RecordingComponent extends BaseComponent {
        constructor(
          name: string,
          private readonly stopDelayMS = 0,
        ) {
          super(logger, { name });
        }
        public start(): void {}
        public async stop(): Promise<void> {
          stopped.push(this.getName());
          if (this.stopDelayMS > 0) {
            await sleep(this.stopDelayMS);
          }
        }
      }

      class LastStartingComponent extends BaseComponent {
        constructor() {
          super(logger, { name: 'last-starting' });
        }
        public start(): Promise<void> {
          return lastStart;
        }
        public stop(): void {
          stopped.push(this.getName());
        }
      }

      const lifecycle = new LifecycleManager({
        logger,
        shutdownWarningTimeoutMS: -1,
      });
      await lifecycle.registerComponent(new RecordingComponent('first'));
      await lifecycle.registerComponent(new RecordingComponent('second', 50));
      await lifecycle.registerComponent(new LastStartingComponent());

      const startPromise = lifecycle.startAllComponents();
      await sleep(5);
      const stopPromise = lifecycle.stopAllComponents();
      releaseLastStart();

      const [startResult, stopResult] = await Promise.all([
        startPromise,
        stopPromise,
      ]);

      expect(startResult.code).toBe('shutdown_in_progress');
      expect(stopResult.stalledComponents).toEqual([]);
      expect(stopResult.success).toBe(true);
      expect(stopped.sort()).toEqual(['first', 'last-starting', 'second']);
      expect(lifecycle.getRunningComponentCount()).toBe(0);
      expect(
        ['first', 'second', 'last-starting'].every(
          (name) => lifecycle.getComponentStatus(name)?.state === 'stopped',
        ),
      ).toBe(true);
    });

    test('should block startup if stalled components exist', async () => {
      const lifecycle = new LifecycleManager({ logger });

      const component = new FailingStopComponent(
        logger,
        'stalled',
        'Stop failed',
      );
      await lifecycle.registerComponent(component);

      // Start and fail to stop (creates stalled component)
      await lifecycle.startComponent('stalled');
      await lifecycle.stopComponent('stalled');

      // Verify component is stalled
      const status = lifecycle.getComponentStatus('stalled');
      expect(status?.state).toBe('stalled');

      // Register a new component
      await lifecycle.registerComponent(
        new TestComponent(logger, { name: 'new-comp' }),
      );

      // Try to start all - should fail due to stalled component
      const result = await lifecycle.startAllComponents();

      expect(result.success).toBe(false);
      expect(result.blockedByStalledComponents).toEqual(['stalled']);
    });

    test('should allow startup if ignoreStalledComponents option is true', async () => {
      const lifecycle = new LifecycleManager({ logger });

      await lifecycle.registerComponent(
        new FailingStopComponent(logger, 'stalled', 'Stop failed'),
      );
      await lifecycle.registerComponent(
        new TestComponent(logger, { name: 'new-comp' }),
      );

      // Create stalled component
      await lifecycle.startComponent('stalled');
      await lifecycle.stopComponent('stalled');

      // Try to start all with ignoreStalledComponents
      const result = await lifecycle.startAllComponents({
        ignoreStalledComponents: true,
      });

      expect(result.success).toBe(true);
      expect(result.startedComponents).toEqual(['new-comp']);
    });

    test('should block individual startComponent on stalled component by default', async () => {
      const lifecycle = new LifecycleManager({ logger });

      await lifecycle.registerComponent(
        new FailingStopComponent(logger, 'stalled', 'Stop failed'),
      );

      // Create stalled component
      await lifecycle.startComponent('stalled');
      await lifecycle.stopComponent('stalled');

      // Try to start stalled component without option - should fail
      const result = await lifecycle.startComponent('stalled');

      expect(result.success).toBe(false);
      expect(result.code).toBe('component_stalled');
      expect(result.reason).toBe('Component is stalled');
    });

    test('should allow individual startComponent with forceStalled option', async () => {
      const lifecycle = new LifecycleManager({ logger });

      await lifecycle.registerComponent(
        new FailingStopComponent(logger, 'stalled', 'Stop failed'),
      );

      // Create stalled component
      await lifecycle.startComponent('stalled');
      await lifecycle.stopComponent('stalled');

      // Verify component is stalled
      expect(lifecycle.getStalledComponentCount()).toBe(1);
      expect(lifecycle.getComponentStatus('stalled')?.state).toBe('stalled');

      // Try to start stalled component with forceStalled option
      const result = await lifecycle.startComponent('stalled', {
        forceStalled: true,
      });

      expect(result.success).toBe(true);
      expect(result.status?.state).toBe('running');

      // Verify component is no longer stalled
      expect(lifecycle.getStalledComponentCount()).toBe(0);
      expect(lifecycle.getComponentStatus('stalled')?.state).toBe('running');
      expect(lifecycle.isComponentRunning('stalled')).toBe(true);
    });

    test('should fail and roll back bulk startup when a required component stops unexpectedly mid-startup', async () => {
      const lifecycle = new LifecycleManager({ logger });

      class SelfStoppingRequiredComponent extends BaseComponent {
        public start(): void {
          const reportUnexpectedStop = this.getUnexpectedStopReporter();

          setTimeout(() => {
            reportUnexpectedStop(new Error('boot crash'));
          }, 20);
        }

        public stop(): void {}
      }

      class SlowStartComponent extends BaseComponent {
        public stopCalls = 0;

        constructor() {
          super(logger, { name: 'slow-start' });
        }

        public async start(): Promise<void> {
          await sleep(80);
        }

        public stop(): void {
          this.stopCalls += 1;
        }
      }

      const slowStart = new SlowStartComponent();

      await lifecycle.registerComponent(
        new SelfStoppingRequiredComponent(logger, { name: 'required' }),
      );
      await lifecycle.registerComponent(slowStart);

      const result = await lifecycle.startAllComponents();

      expect(result.success).toBe(false);
      expect(result.code).toBe('component_unexpected_stop');
      expect(result.reason).toBe('boot crash');
      expect(result.error?.message).toBe('boot crash');
      expect(result.startedComponents).toEqual([]);
      expect(lifecycle.getComponentStatus('required')?.state).toBe('stopped');
      expect(lifecycle.getComponentStatus('slow-start')?.state).toBe('stopped');
      expect(lifecycle.isComponentRunning('required')).toBe(false);
      expect(lifecycle.isComponentRunning('slow-start')).toBe(false);
      expect(slowStart.stopCalls).toBe(1);
    });

    test('should fail and roll back bulk startup when a required component stops before start() completes', async () => {
      const lifecycle = new LifecycleManager({ logger });

      class SlowSelfStoppingRequiredComponent extends BaseComponent {
        public async start(): Promise<void> {
          const reportUnexpectedStop = this.getUnexpectedStopReporter();

          setTimeout(() => {
            reportUnexpectedStop(new Error('boot crash'));
          }, 10);

          await sleep(50);
        }

        public stop(): void {}
      }

      class SlowStartComponent extends BaseComponent {
        public stopCalls = 0;

        constructor() {
          super(logger, { name: 'slow-start' });
        }

        public async start(): Promise<void> {
          await sleep(80);
        }

        public stop(): void {
          this.stopCalls += 1;
        }
      }

      const slowStart = new SlowStartComponent();

      await lifecycle.registerComponent(
        new SlowSelfStoppingRequiredComponent(logger, { name: 'required' }),
      );
      await lifecycle.registerComponent(slowStart);

      const result = await lifecycle.startAllComponents();

      expect(result.success).toBe(false);
      expect(result.code).toBe('component_unexpected_stop');
      expect(result.reason).toBe('boot crash');
      expect(result.error?.message).toBe('boot crash');
      expect(result.startedComponents).toEqual([]);
      expect(lifecycle.getComponentStatus('required')?.state).toBe('stopped');
      expect(lifecycle.getComponentStatus('slow-start')?.state).toBe(
        'registered',
      );
      expect(lifecycle.isComponentRunning('required')).toBe(false);
      expect(lifecycle.isComponentRunning('slow-start')).toBe(false);
      expect(slowStart.stopCalls).toBe(0);
    });

    test('should fail and roll back bulk startup when a required component stops and then rejects during startup', async () => {
      const lifecycle = new LifecycleManager({ logger });

      class RejectingSelfStoppingRequiredComponent extends BaseComponent {
        public async start(): Promise<void> {
          const reportUnexpectedStop = this.getUnexpectedStopReporter();

          setTimeout(() => {
            reportUnexpectedStop(new Error('boot crash'));
          }, 10);

          await sleep(40);
          throw new Error('start rejected after crash');
        }

        public stop(): void {}
      }

      class SlowStartComponent extends BaseComponent {
        public stopCalls = 0;

        constructor() {
          super(logger, { name: 'slow-start' });
        }

        public async start(): Promise<void> {
          await sleep(80);
        }

        public stop(): void {
          this.stopCalls += 1;
        }
      }

      const slowStart = new SlowStartComponent();

      await lifecycle.registerComponent(
        new RejectingSelfStoppingRequiredComponent(logger, {
          name: 'required',
        }),
      );
      await lifecycle.registerComponent(slowStart);

      const result = await lifecycle.startAllComponents();

      expect(result.success).toBe(false);
      expect(result.code).toBe('component_unexpected_stop');
      expect(result.reason).toBe('boot crash');
      expect(result.error?.message).toBe('boot crash');
      expect(result.startedComponents).toEqual([]);
      expect(lifecycle.getComponentStatus('required')?.state).toBe('stopped');
      expect(lifecycle.getComponentStatus('slow-start')?.state).toBe(
        'registered',
      );
      expect(lifecycle.isComponentRunning('required')).toBe(false);
      expect(lifecycle.isComponentRunning('slow-start')).toBe(false);
      expect(slowStart.stopCalls).toBe(0);
    });

    test('should keep bulk-startup signal attachment and continue when an optional component stops unexpectedly', async () => {
      const lifecycle = new LifecycleManager({
        logger,
        attachSignalsBeforeStartup: true,
        detachSignalsOnStop: true,
        attachSignalsOnStart: false,
      });

      class SelfStoppingOptionalComponent extends BaseComponent {
        constructor() {
          super(logger, { name: 'optional-stop', optional: true });
        }

        public start(): void {
          const reportUnexpectedStop = this.getUnexpectedStopReporter();

          setTimeout(() => {
            reportUnexpectedStop(new Error('optional boot crash'));
          }, 20);
        }

        public stop(): void {}
      }

      class StableSlowStartComponent extends BaseComponent {
        constructor() {
          super(logger, { name: 'stable' });
        }

        public async start(): Promise<void> {
          await sleep(80);
        }

        public stop(): void {}
      }

      await lifecycle.registerComponent(new SelfStoppingOptionalComponent());
      await lifecycle.registerComponent(new StableSlowStartComponent());

      const result = await lifecycle.startAllComponents();

      expect(result.success).toBe(true);
      expect(result.startedComponents).toEqual(['stable']);
      expect(result.failedOptionalComponents).toHaveLength(1);
      expect(result.failedOptionalComponents[0].name).toBe('optional-stop');
      expect(result.failedOptionalComponents[0].error.message).toBe(
        'optional boot crash',
      );
      expect(lifecycle.getComponentStatus('optional-stop')?.state).toBe(
        'stopped',
      );
      expect(lifecycle.getComponentStatus('stable')?.state).toBe('running');
      expect(lifecycle.getSignalStatus().isAttached).toBe(true);
    });

    test('forceStalled start should ignore late resolution from previous stop attempt', async () => {
      const lifecycle = new LifecycleManager({ logger });

      class RestartableSlowStopComponent extends BaseComponent {
        constructor() {
          super(logger, {
            name: 'restartable',
            shutdownGracefulTimeoutMS: 1000,
          });
        }

        // Every step is released by the test, not by timers a slow runner reorders:
        // the first start comes up at once, the forced one waits on `forcedStart`, and
        // the stop on `lateStop`.
        public start(): Promise<void> | void {
          starts++;
          return starts === 1 ? undefined : forcedStart.promise;
        }

        public stop(): Promise<void> {
          return lateStop.promise;
        }
      }

      let starts = 0;
      const forcedStart = Promise.withResolvers<void>();
      const lateStop = Promise.withResolvers<void>();
      await lifecycle.registerComponent(new RestartableSlowStopComponent());
      await lifecycle.startComponent('restartable');

      const stalledResolvedEvents: LifecycleManagerEventMap['component:stalled-resolved'][] =
        [];
      const stoppedEvents: LifecycleManagerEventMap['component:stopped'][] = [];

      lifecycle.on<LifecycleManagerEventMap['component:stalled-resolved']>(
        'component:stalled-resolved',
        (data) => {
          stalledResolvedEvents.push(data);
        },
      );
      lifecycle.on<LifecycleManagerEventMap['component:stopped']>(
        'component:stopped',
        (data) => {
          stoppedEvents.push(data);
        },
      );

      const stalled = new Promise<void>((resolve) => {
        lifecycle.once('component:stalled', () => resolve());
      });
      const stallResolved = new Promise<void>((resolve) => {
        lifecycle.once('component:stalled-resolved', () => resolve());
      });
      const stopPromise = lifecycle.stopComponent('restartable');
      await stalled;

      expect(lifecycle.getComponentStatus('restartable')?.state).toBe(
        'stalled',
      );

      const startPromise = lifecycle.startComponent('restartable', {
        forceStalled: true,
      });

      lateStop.resolve();
      await stallResolved;

      // The old stop finishing ends its stall, and says so, but owns no state: the
      // forced start keeps `starting`, and nothing reports the component stopped.
      expect(lifecycle.getComponentStatus('restartable')?.state).toBe(
        'starting',
      );
      expect(stalledResolvedEvents).toHaveLength(1);
      expect(stalledResolvedEvents[0].reason).toBeUndefined();
      expect(stoppedEvents).toHaveLength(0);

      forcedStart.resolve();
      const startResult = await startPromise;
      const stopResult = await stopPromise;

      expect(startResult.success).toBe(true);
      expect(stopResult.success).toBe(false);
      expect(lifecycle.getComponentStatus('restartable')?.state).toBe(
        'running',
      );
      expect(lifecycle.getStalledComponentCount()).toBe(0);
      // The stall was already gone, so the forced start retires nothing more.
      expect(stalledResolvedEvents).toHaveLength(1);
      expect(stoppedEvents).toHaveLength(0);
    }, 4000);

    test('forceStalled start should fail when component rejects start during active stop', async () => {
      const lifecycle = new LifecycleManager({ logger });
      const stopWork = deferred();

      class RejectStartWhileStoppingComponent extends BaseComponent {
        private stopPromise: Promise<void> | null = null;

        constructor() {
          super(logger, {
            name: 'reject-start-while-stopping',
            shutdownGracefulTimeoutMS: 1000,
          });
        }

        public start(): void {
          if (this.stopPromise) {
            throw new Error('Cannot start while shutdown is in progress');
          }
        }

        public async stop(): Promise<void> {
          if (this.stopPromise) {
            return await this.stopPromise;
          }

          this.stopPromise = (async () => {
            try {
              await stopWork.promise;
            } finally {
              this.stopPromise = null;
            }
          })();

          return await this.stopPromise;
        }
      }

      await lifecycle.registerComponent(
        new RejectStartWhileStoppingComponent(),
      );
      await lifecycle.startComponent('reject-start-while-stopping');

      const stopResult = await lifecycle.stopComponent(
        'reject-start-while-stopping',
      );

      expect(
        lifecycle.getComponentStatus('reject-start-while-stopping')?.state,
      ).toBe('stalled');

      const startResult = await lifecycle.startComponent(
        'reject-start-while-stopping',
        { forceStalled: true },
      );

      expect(startResult.success).toBe(false);
      expect(startResult.code).toBe('error');
      expect(startResult.reason).toBe(
        'Cannot start while shutdown is in progress',
      );
      expect(stopResult.success).toBe(false);
      expect(lifecycle.isComponentRunning('reject-start-while-stopping')).toBe(
        false,
      );
      expect(
        lifecycle.getComponentStatus('reject-start-while-stopping')?.state,
      ).toBe('stalled');
      expect(lifecycle.getStalledComponentCount()).toBe(1);

      stopWork.resolve();
      await sleep(20);

      expect(lifecycle.getStalledComponentCount()).toBe(0);
    }, 4000);

    test('failed forceStalled start should still clear the old stall once stop resolves', async () => {
      const lifecycle = new LifecycleManager({ logger });
      const stopWork = deferred();

      class FailingRestartSlowStopComponent extends BaseComponent {
        private startCount = 0;

        constructor() {
          super(logger, {
            name: 'failing-restart',
            shutdownGracefulTimeoutMS: 1000,
          });
        }

        public async start(): Promise<void> {
          this.startCount += 1;

          if (this.startCount === 1) {
            return;
          }

          stopWork.resolve();
          await sleep(20);
          throw new Error('restart failed');
        }

        public async stop(): Promise<void> {
          await stopWork.promise;
        }
      }

      await lifecycle.registerComponent(new FailingRestartSlowStopComponent());
      await lifecycle.startComponent('failing-restart');

      const stopResult = await lifecycle.stopComponent('failing-restart');

      expect(lifecycle.getComponentStatus('failing-restart')?.state).toBe(
        'stalled',
      );

      const startResult = await lifecycle.startComponent('failing-restart', {
        forceStalled: true,
      });

      expect(startResult.success).toBe(false);
      expect(startResult.code).toBe('error');
      expect(stopResult.success).toBe(false);
      expect(lifecycle.getStalledComponentCount()).toBe(0);
      // The stalled stop finished while the forced start ran, so the component is
      // stopped - not `registered`, which would say it had never run.
      expect(lifecycle.getComponentStatus('failing-restart')?.state).toBe(
        'stopped',
      );
    }, 4000);

    test('successful forceStalled start should make the previous stop resolution stale', async () => {
      const lifecycle = new LifecycleManager({ logger });

      class RestartedSlowStopComponent extends BaseComponent {
        constructor() {
          super(logger, {
            name: 'restarted-slow-stop',
            shutdownGracefulTimeoutMS: 1000,
          });
        }

        public start(): void {}

        public async stop(): Promise<void> {
          await sleep(2500);
        }
      }

      await lifecycle.registerComponent(new RestartedSlowStopComponent());
      await lifecycle.startComponent('restarted-slow-stop');

      await lifecycle.stopComponent('restarted-slow-stop');

      expect(lifecycle.getComponentStatus('restarted-slow-stop')?.state).toBe(
        'stalled',
      );

      const startResult = await lifecycle.startComponent(
        'restarted-slow-stop',
        { forceStalled: true },
      );
      expect(startResult.success).toBe(true);
      expect(lifecycle.getComponentStatus('restarted-slow-stop')?.state).toBe(
        'running',
      );

      // forceImmediate is only used here to create a fresh stall in the new run.
      // The old stop() promise from the previous run should not clear it.
      const forceImmediateResult = await lifecycle.stopComponent(
        'restarted-slow-stop',
        { forceImmediate: true },
      );
      expect(forceImmediateResult.success).toBe(false);
      expect(lifecycle.getComponentStatus('restarted-slow-stop')?.state).toBe(
        'stalled',
      );

      await sleep(1600);

      expect(lifecycle.getComponentStatus('restarted-slow-stop')?.state).toBe(
        'stalled',
      );
      expect(lifecycle.getStalledComponentCount()).toBe(1);
    }, 4000);

    test('late stop resolution from an unregistered instance should not clear a same-name replacement stall', async () => {
      const lifecycle = new LifecycleManager({ logger });

      class SlowStopComponent extends BaseComponent {
        constructor(private readonly stopWork: Promise<void>) {
          super(logger, {
            name: 'duplicate-name',
            shutdownGracefulTimeoutMS: 1000,
          });
        }

        public start(): void {}

        public async stop(): Promise<void> {
          await this.stopWork;
        }
      }

      const firstStopWork = deferred();
      const firstComponent = new SlowStopComponent(firstStopWork.promise);
      await lifecycle.registerComponent(firstComponent);
      await lifecycle.startComponent('duplicate-name');

      await lifecycle.stopComponent('duplicate-name');

      expect(lifecycle.getComponentStatus('duplicate-name')?.state).toBe(
        'stalled',
      );

      const unregisterResult = await lifecycle.unregisterComponent(
        'duplicate-name',
        { stopIfRunning: false },
      );
      expect(unregisterResult.success).toBe(true);

      const replacementComponent = new SlowStopComponent(new Promise(() => {}));
      await lifecycle.registerComponent(replacementComponent);
      await lifecycle.startComponent('duplicate-name');

      await lifecycle.stopComponent('duplicate-name');

      expect(lifecycle.getComponentStatus('duplicate-name')?.state).toBe(
        'stalled',
      );

      // The original stop() finishing now must not clear the replacement component's
      // stalled state.
      firstStopWork.resolve();
      await sleep(20);

      expect(lifecycle.getComponentStatus('duplicate-name')?.state).toBe(
        'stalled',
      );
      expect(lifecycle.getStalledComponentCount()).toBe(1);
    }, 8000);

    test('should emit lifecycle-manager:started event on success', async () => {
      const lifecycle = new LifecycleManager({ logger });

      await lifecycle.registerComponent(
        new TestComponent(logger, { name: 'comp1' }),
      );

      let wasStartedEventEmitted = false;
      let startedPayload: any;
      lifecycle.on('lifecycle-manager:started', (data) => {
        wasStartedEventEmitted = true;
        startedPayload = data;
      });

      await lifecycle.startAllComponents();

      expect(wasStartedEventEmitted).toBe(true);
      expect(Array.isArray(startedPayload?.startedComponents)).toBe(true);
      expect(Array.isArray(startedPayload?.skippedComponents)).toBe(true);
    });

    test('should emit component:startup-rollback events', async () => {
      const lifecycle = new LifecycleManager({ logger });

      const rollbackEvents: string[] = [];

      await lifecycle.registerComponent(
        new TestComponent(logger, { name: 'comp1' }),
      );
      await lifecycle.registerComponent(
        new TestComponent(logger, { name: 'comp2' }),
      );
      await lifecycle.registerComponent(
        new FailingStartComponent(logger, 'failing', 'Startup failed'),
      );

      lifecycle.on('component:startup-rollback', (data: { name: string }) => {
        rollbackEvents.push(data.name);
      });

      await lifecycle.startAllComponents();

      expect(rollbackEvents).toEqual(['comp2', 'comp1']);
    });

    test('should return components in consistent registration order across all scenarios', async () => {
      const lifecycle = new LifecycleManager({ logger });

      // Register components in specific order
      await lifecycle.registerComponent(
        new TestComponent(logger, { name: 'alpha' }),
      );
      await lifecycle.registerComponent(
        new TestComponent(logger, { name: 'beta' }),
      );
      await lifecycle.registerComponent(
        new TestComponent(logger, { name: 'gamma' }),
      );

      // Scenario 1: Start all and verify order
      const startResult = await lifecycle.startAllComponents();
      expect(startResult.success).toBe(true);
      expect(startResult.startedComponents).toEqual(['alpha', 'beta', 'gamma']);

      // Scenario 2: All running - should return same order
      const alreadyRunningResult = await lifecycle.startAllComponents();
      expect(alreadyRunningResult.success).toBe(true);
      expect(alreadyRunningResult.startedComponents).toEqual([
        'alpha',
        'beta',
        'gamma',
      ]);

      // Scenario 3: Partial state - manually stop one to create partial state
      await lifecycle.stopComponent('gamma');
      const partialResult = await lifecycle.startAllComponents();
      expect(partialResult.success).toBe(false);
      expect(partialResult.startedComponents).toEqual(['alpha', 'beta']);
    });

    test('should respect manager-level timeoutMS and log warning when startup loop exceeds it', async () => {
      const lifecycle = new LifecycleManager({ logger });

      class HangingStartComponent extends TestComponent {
        public async start() {
          await sleep(300);
        }
      }

      await lifecycle.registerComponent(
        new HangingStartComponent(logger, { name: 'slow' }),
      );

      const result = await lifecycle.startAllComponents({ timeoutMS: 50 });

      expect(result.success).toBe(false);
      expect(result.timedOut).toBe(true);
      expect(result.code).toBe('startup_timeout');
    });
  });

  describe('stopAllComponents()', () => {
    test('should stop all components in reverse order', async () => {
      const lifecycle = new LifecycleManager({ logger });

      const stopOrder: string[] = [];

      class OrderedComponent extends BaseComponent {
        public start(): Promise<void> {
          return Promise.resolve();
        }
        public stop(): Promise<void> {
          stopOrder.push(this.getName());
          return Promise.resolve();
        }
      }

      await lifecycle.registerComponent(
        new OrderedComponent(logger, { name: 'first' }),
      );
      await lifecycle.registerComponent(
        new OrderedComponent(logger, { name: 'second' }),
      );
      await lifecycle.registerComponent(
        new OrderedComponent(logger, { name: 'third' }),
      );

      await lifecycle.startAllComponents();

      const result = await lifecycle.stopAllComponents({
        keepStuckDependencies: false,
      });

      expect(result.success).toBe(true);
      expect(result.stoppedComponents).toEqual(['third', 'second', 'first']);
      expect(stopOrder).toEqual(['third', 'second', 'first']);
    });

    test('should continue on errors and track stalled components', async () => {
      const lifecycle = new LifecycleManager({ logger });

      await lifecycle.registerComponent(
        new TestComponent(logger, { name: 'comp1' }),
      );
      await lifecycle.registerComponent(
        new FailingStopComponent(logger, 'failing', 'Stop failed'),
      );
      await lifecycle.registerComponent(
        new TestComponent(logger, { name: 'comp2' }),
      );

      await lifecycle.startAllComponents();

      const result = await lifecycle.stopAllComponents({
        keepStuckDependencies: false,
      });

      expect(result.success).toBe(false); // Not successful due to stalled component
      expect(result.stoppedComponents).toEqual(['comp2', 'comp1']);
      expect(result.stalledComponents).toHaveLength(1);
      expect(result.stalledComponents[0].name).toBe('failing');
    });

    test('should stop unrelated components after a stall with keepStuckDependencies', async () => {
      const lifecycle = new LifecycleManager({ logger });

      await lifecycle.registerComponent(
        new TestComponent(logger, { name: 'comp1' }),
      );
      await lifecycle.registerComponent(
        new TestComponent(logger, { name: 'comp2' }),
      );
      await lifecycle.registerComponent(
        new FailingStopComponent(logger, 'failing', 'Stop failed'),
      );

      await lifecycle.startAllComponents();

      const result = await lifecycle.stopAllComponents({
        keepStuckDependencies: true,
      });

      expect(result.success).toBe(false);
      expect(result.stoppedComponents).toEqual(['comp2', 'comp1']);
      expect(result.stalledComponents).toHaveLength(1);
      expect(result.stalledComponents[0].name).toBe('failing');

      // Neither is a dependency of the stalled component
      expect(lifecycle.isComponentRunning('comp2')).toBe(false);
      expect(lifecycle.isComponentRunning('comp1')).toBe(false);
    });

    test('should clear stale stalledComponents entries when late resolution finishes during shutdown', async () => {
      const lifecycle = new LifecycleManager({ logger });

      // Finishes only once `first` begins to stop, after `slow` was given up on.
      const slowWork = deferred();

      class SlowThenStopsComponent extends BaseComponent {
        constructor(
          name: string,
          private readonly stopWork: () => Promise<void>,
        ) {
          super(logger, {
            name,
            shutdownGracefulTimeoutMS: 1000,
          });
        }

        public start(): void {}

        public async stop(): Promise<void> {
          await this.stopWork();
        }
      }

      await lifecycle.registerComponent(
        new SlowThenStopsComponent('first', async () => {
          slowWork.resolve();
          await sleep(20);
        }),
      );
      await lifecycle.registerComponent(
        new SlowThenStopsComponent('slow', () => slowWork.promise),
      );
      await lifecycle.registerComponent(
        new SlowThenStopsComponent('last', () => Promise.resolve()),
      );
      await lifecycle.registerComponent(
        new SlowThenStopsComponent('tail', () => Promise.resolve()),
      );

      await lifecycle.startAllComponents();

      const result = await lifecycle.stopAllComponents({
        keepStuckDependencies: false,
      });

      expect(result.success).toBe(true);
      expect(result.stalledComponents).toHaveLength(0);
      // In stop order: `slow` finishes late, before `first` stops.
      expect(result.stoppedComponents).toEqual([
        'tail',
        'last',
        'slow',
        'first',
      ]);
      expect(lifecycle.getStalledComponents()).toHaveLength(0);
      expect(lifecycle.getComponentStatus('slow')?.state).toBe('stopped');
      expect(lifecycle.getComponentStatus('first')?.state).toBe('stopped');
      expect(lifecycle.getComponentStatus('last')?.state).toBe('stopped');
      expect(lifecycle.getComponentStatus('tail')?.state).toBe('stopped');
    }, 10_000);

    test('should not hit the global shutdown timeout after graceful completion wins during force phase', async () => {
      const stopWork = deferred();

      class GracefulWinsDuringHungForceComponent extends BaseComponent {
        constructor() {
          super(logger, {
            name: 'graceful-wins-during-hung-force',
            shutdownGracefulTimeoutMS: 1000,
            shutdownForceTimeoutMS: 6000,
          });
        }

        public start(): void {}

        public async stop(): Promise<void> {
          await stopWork.promise;
        }

        public async onShutdownForce(): Promise<void> {
          stopWork.resolve();
          await new Promise(() => {});
        }
      }

      const lifecycle = new LifecycleManager({
        logger,
        shutdownOptions: {
          // Spent if the pass waited for the hung force hook.
          timeoutMS: 4000,
        },
      });

      await lifecycle.registerComponent(
        new GracefulWinsDuringHungForceComponent(),
      );
      await lifecycle.startComponent('graceful-wins-during-hung-force');

      const result = await lifecycle.stopAllComponents();

      expect(result.success).toBe(true);
      expect(result.code).toBeUndefined();
      expect(result.timedOut).toBeUndefined();
      expect(result.stalledComponents).toHaveLength(0);
      expect(result.stoppedComponents).toEqual([
        'graceful-wins-during-hung-force',
      ]);
      expect(
        lifecycle.getComponentStatus('graceful-wins-during-hung-force')?.state,
      ).toBe('stopped');
    }, 10_000);

    test('should count warning-phase unexpected stops as stopped in shutdown results', async () => {
      const lifecycle = new LifecycleManager({
        logger,
        shutdownWarningTimeoutMS: testMS(100),
      });

      class SelfStoppingWarningComponent extends BaseComponent {
        public start(): void {}
        public stop(): void {}

        public onShutdownWarning(): void {
          this.reportUnexpectedStop(new Error('warning phase self-stop'));
        }
      }

      await lifecycle.registerComponent(
        new SelfStoppingWarningComponent(logger, { name: 'self-stop' }),
      );

      await lifecycle.startComponent('self-stop');

      const result = await lifecycle.stopAllComponents({
        keepStuckDependencies: false,
      });

      expect(result.success).toBe(true);
      expect(result.stalledComponents).toHaveLength(0);
      expect(result.stoppedComponents).toEqual(['self-stop']);
      expect(lifecycle.getComponentStatus('self-stop')?.state).toBe('stopped');
    });

    test('should retry stalled components when retryStalled is true', async () => {
      const lifecycle = new LifecycleManager({ logger });

      class FlakyForceComponent extends BaseComponent {
        private forceAttempts = 0;

        public start(): Promise<void> {
          return Promise.resolve();
        }
        public stop(): Promise<void> {
          return Promise.reject(new Error('Stop failed'));
        }
        public onShutdownForce(): Promise<void> {
          this.forceAttempts += 1;
          if (this.forceAttempts === 1) {
            return Promise.reject(new Error('Force failed'));
          }
          return Promise.resolve();
        }
      }

      await lifecycle.registerComponent(
        new FlakyForceComponent(logger, { name: 'flaky' }),
      );

      await lifecycle.startAllComponents();

      const firstResult = await lifecycle.stopAllComponents();

      expect(firstResult.success).toBe(false);
      expect(firstResult.stalledComponents).toHaveLength(1);
      expect(firstResult.stalledComponents[0].name).toBe('flaky');

      const retryResult = await lifecycle.stopAllComponents({
        retryStalled: true,
      });

      expect(retryResult.success).toBe(true);
      expect(retryResult.stalledComponents).toHaveLength(0);
      expect(lifecycle.getComponentStatus('flaky')?.state).toBe('stopped');
    });

    test('should recover stalled component after external fix when retryStalled is true', async () => {
      const lifecycle = new LifecycleManager({ logger });

      class ToggleForceComponent extends BaseComponent {
        public allowForce = false;

        public start(): Promise<void> {
          return Promise.resolve();
        }
        public stop(): Promise<void> {
          return Promise.reject(new Error('Stop failed'));
        }
        public onShutdownForce(): Promise<void> {
          if (!this.allowForce) {
            return Promise.reject(new Error('Force failed'));
          }
          return Promise.resolve();
        }
      }

      const component = new ToggleForceComponent(logger, { name: 'toggle' });
      await lifecycle.registerComponent(component);
      await lifecycle.startAllComponents();

      const firstResult = await lifecycle.stopAllComponents();

      expect(firstResult.success).toBe(false);
      expect(firstResult.stalledComponents).toHaveLength(1);
      expect(firstResult.stalledComponents[0].name).toBe('toggle');

      // External fix: allow force handler to succeed
      component.allowForce = true;

      const retryResult = await lifecycle.stopAllComponents({
        retryStalled: true,
      });

      expect(retryResult.success).toBe(true);
      expect(retryResult.stalledComponents).toHaveLength(0);
      expect(lifecycle.getComponentStatus('toggle')?.state).toBe('stopped');
    });

    test('should not retry stalled components when retryStalled is false', async () => {
      const lifecycle = new LifecycleManager({ logger });

      class FailingForceComponent extends BaseComponent {
        public start(): Promise<void> {
          return Promise.resolve();
        }
        public stop(): Promise<void> {
          return Promise.reject(new Error('Stop failed'));
        }
        public onShutdownForce(): Promise<void> {
          return Promise.reject(new Error('Force failed'));
        }
      }

      await lifecycle.registerComponent(
        new FailingForceComponent(logger, { name: 'failing' }),
      );

      await lifecycle.startAllComponents();

      const firstResult = await lifecycle.stopAllComponents();

      expect(firstResult.success).toBe(false);
      expect(firstResult.stalledComponents).toHaveLength(1);
      expect(firstResult.stalledComponents[0].name).toBe('failing');

      const retryResult = await lifecycle.stopAllComponents({
        retryStalled: false,
      });

      expect(retryResult.success).toBe(false);
      expect(retryResult.stalledComponents).toHaveLength(1);
      expect(retryResult.stalledComponents[0].name).toBe('failing');
      expect(lifecycle.getComponentStatus('failing')?.state).toBe('stalled');
    });

    test('should emit shutdown-initiated and shutdown-completed events', async () => {
      const lifecycle = new LifecycleManager({ logger });

      await lifecycle.registerComponent(
        new TestComponent(logger, { name: 'comp1' }),
      );

      let wasShutdownInitiatedEmitted = false;
      let wasShutdownCompletedEmitted = false;

      lifecycle.on('lifecycle-manager:shutdown-initiated', () => {
        wasShutdownInitiatedEmitted = true;
      });

      let shutdownCompletedPayload: any;
      lifecycle.on('lifecycle-manager:shutdown-completed', (data) => {
        wasShutdownCompletedEmitted = true;
        shutdownCompletedPayload = data;
      });

      await lifecycle.startAllComponents();
      await lifecycle.stopAllComponents();

      expect(wasShutdownInitiatedEmitted).toBe(true);
      expect(wasShutdownCompletedEmitted).toBe(true);
      expect(shutdownCompletedPayload?.method).toBe('manual');
      expect(shutdownCompletedPayload?.duringStartup).toBe(false);
      expect(shutdownCompletedPayload?.success).toBe(true);
      expect(shutdownCompletedPayload?.stoppedComponents).toEqual(['comp1']);
    });

    test('should include timeout metadata in shutdown-completed event result', async () => {
      const lifecycle = new LifecycleManager({ logger });

      await lifecycle.registerComponent(
        new SlowStopComponent(logger, 'slow', 5000),
      );
      await lifecycle.startAllComponents();

      let shutdownCompletedPayload: any;
      lifecycle.on('lifecycle-manager:shutdown-completed', (data) => {
        shutdownCompletedPayload = data;
      });

      const result = await lifecycle.stopAllComponents({ timeoutMS: 50 });

      expect(result.code).toBe('shutdown_timeout');
      expect(result.timedOut).toBe(true);
      expect(shutdownCompletedPayload).toMatchObject(result);
      expect(shutdownCompletedPayload?.code).toBe('shutdown_timeout');
      expect(shutdownCompletedPayload?.timedOut).toBe(true);
    });

    test('should reset state flags after completion', async () => {
      const lifecycle = new LifecycleManager({ logger });

      await lifecycle.registerComponent(
        new TestComponent(logger, { name: 'comp1' }),
      );

      await lifecycle.startAllComponents();
      await lifecycle.stopAllComponents();

      // After shutdown, isShuttingDown should be false
      const systemState = lifecycle.getSystemState();
      expect(systemState).not.toBe('shutting-down');
    });

    test('should calculate shutdown duration', async () => {
      const lifecycle = new LifecycleManager({ logger });

      await lifecycle.registerComponent(
        new SlowStopComponent(logger, 'slow', 50),
      );

      await lifecycle.startAllComponents();

      const result = await lifecycle.stopAllComponents();

      expect(result.durationMS).toBeGreaterThan(40); // Should take at least 50ms
    });
  });

  describe('restartAllComponents()', () => {
    test('should perform stop then start', async () => {
      const lifecycle = new LifecycleManager({ logger });

      const events: string[] = [];

      class TrackingComponent extends BaseComponent {
        public start(): Promise<void> {
          events.push(`${this.getName()}:start`);
          return Promise.resolve();
        }
        public stop(): Promise<void> {
          events.push(`${this.getName()}:stop`);
          return Promise.resolve();
        }
      }

      await lifecycle.registerComponent(
        new TrackingComponent(logger, { name: 'comp1' }),
      );
      await lifecycle.registerComponent(
        new TrackingComponent(logger, { name: 'comp2' }),
      );

      await lifecycle.startAllComponents();

      events.length = 0; // Clear events

      const result = await lifecycle.restartAllComponents();

      expect(result.success).toBe(true);
      expect(result.shutdownResult.success).toBe(true);
      expect(result.startupResult.success).toBe(true);

      // Should have stop events followed by start events
      expect(events).toEqual([
        'comp2:stop',
        'comp1:stop',
        'comp1:start',
        'comp2:start',
      ]);
    });

    test('should return combined result', async () => {
      const lifecycle = new LifecycleManager({ logger });

      await lifecycle.registerComponent(
        new TestComponent(logger, { name: 'comp1' }),
      );

      await lifecycle.startAllComponents();

      const result = await lifecycle.restartAllComponents();

      expect(result).toHaveProperty('shutdownResult');
      expect(result).toHaveProperty('startupResult');
      expect(result).toHaveProperty('success');
      expect(result.success).toBe(
        result.shutdownResult.success && result.startupResult.success,
      );
    });

    test('should handle stalled components in shutdown phase', async () => {
      const lifecycle = new LifecycleManager({ logger });

      await lifecycle.registerComponent(
        new FailingStopComponent(logger, 'failing', 'Stop failed'),
      );

      await lifecycle.startAllComponents();

      const result = await lifecycle.restartAllComponents({
        startupOptions: { ignoreStalledComponents: true },
      });

      expect(result.shutdownResult.success).toBe(false);
      expect(result.shutdownResult.stalledComponents).toHaveLength(1);
      // Startup should still succeed with ignoreStalledComponents
      expect(result.startupResult.success).toBe(true);
    });

    test('should normalize stale armed escalation state before the restart shutdown phase', async () => {
      class RecoverableFailingStopComponent extends TestComponent {
        public started = true;
        private forceShouldSucceed = false;

        public stop(): void {
          throw new Error('Initial stop failed');
        }

        public onShutdownForce(): Promise<void> {
          if (!this.forceShouldSucceed) {
            throw new Error('Force retry still failing');
          }

          this.started = false;
          return Promise.resolve();
        }

        public allowForceShutdownRetry(): void {
          this.forceShouldSucceed = true;
        }
      }

      let expiredEventPayload: any = null;
      const lifecycle = new LifecycleManager({
        logger,
        repeatedShutdownRequestPolicy: {
          forceAfterCount: 3,
          withinMS: 100,
          armedAfterFailureMS: 400,
          onForceShutdown: () => {},
        },
      });
      const component = new RecoverableFailingStopComponent(logger, {
        name: 'recoverable-failing-stop',
      });

      lifecycle.on(
        'lifecycle-manager:shutdown-escalation-expired',
        (data: any) => {
          expiredEventPayload = data;
        },
      );

      await lifecycle.registerComponent(component);
      await lifecycle.startAllComponents();

      const failedShutdown = await lifecycle.stopAllComponents();
      expect(failedShutdown.success).toBe(false);

      const repeatedState = (lifecycle as any).state
        .repeatedShutdownRequestState;
      repeatedState.remainsArmedUntil = Date.now() - 1;

      component.allowForceShutdownRetry();

      const result = await lifecycle.restartAllComponents();

      expect(expiredEventPayload).not.toBeNull();
      expect(expiredEventPayload).toMatchObject({
        firstMethod: 'manual',
        latestMethod: 'manual',
        requestCount: 0,
      });
      expect(result.shutdownResult.success).toBe(true);
      expect(result.startupResult.success).toBe(true);
      expect(result.success).toBe(true);
    });
  });

  describe('Concurrent Operation Prevention', () => {
    test('should prevent individual start during bulk startup', async () => {
      const lifecycle = new LifecycleManager({ logger });

      class SlowComponent extends BaseComponent {
        public async start(): Promise<void> {
          await sleep(50);
        }
        public stop(): Promise<void> {
          return Promise.resolve();
        }
      }

      await lifecycle.registerComponent(
        new SlowComponent(logger, { name: 'comp1' }),
      );
      await lifecycle.registerComponent(
        new SlowComponent(logger, { name: 'comp2' }),
      );
      await lifecycle.registerComponent(
        new TestComponent(logger, { name: 'comp3' }),
      );

      // Start all components (will take a while)
      const startAllPromise = lifecycle.startAllComponents();

      // Wait a bit to ensure bulk startup is in progress
      await sleep(10);

      // Try to start individual component - should fail
      const result = await lifecycle.startComponent('comp3');

      expect(result.success).toBe(false);
      expect(result.code).toBe('startup_in_progress');

      await startAllPromise;
    });

    test('should prevent individual stop during bulk startup', async () => {
      const lifecycle = new LifecycleManager({ logger });

      await lifecycle.registerComponent(
        new SlowStartComponent(logger, 'comp1', 50),
      );
      await lifecycle.registerComponent(
        new TestComponent(logger, { name: 'comp2' }),
      );

      // Pre-start comp2
      await lifecycle.startComponent('comp2');
      await lifecycle.stopComponent('comp2');

      await lifecycle.registerComponent(
        new SlowStartComponent(logger, 'comp3', 50),
      );

      // Start all components
      const startAllPromise = lifecycle.startAllComponents();

      // Wait a bit
      await sleep(10);

      // Try to stop individual component - should fail
      const result = await lifecycle.stopComponent('comp2');

      expect(result.success).toBe(false);
      expect(result.code).toBe('startup_in_progress');

      await startAllPromise;
    });

    test('should prevent individual stop during bulk shutdown', async () => {
      const lifecycle = new LifecycleManager({ logger });

      await lifecycle.registerComponent(
        new SlowStopComponent(logger, 'comp1', 50),
      );
      await lifecycle.registerComponent(
        new SlowStopComponent(logger, 'comp2', 50),
      );

      await lifecycle.startAllComponents();

      // Start shutdown
      const stopAllPromise = lifecycle.stopAllComponents();

      // Wait a bit to ensure shutdown is in progress
      await sleep(10);

      // Try to stop individual component - should fail
      const result = await lifecycle.stopComponent('comp2');

      expect(result.success).toBe(false);
      expect(result.code).toBe('shutdown_in_progress');

      await stopAllPromise;
    });

    test('should prevent restart during bulk operations', async () => {
      const lifecycle = new LifecycleManager({ logger });

      class SlowComponent extends BaseComponent {
        public async start(): Promise<void> {
          await sleep(50);
        }
        public stop(): Promise<void> {
          return Promise.resolve();
        }
      }

      await lifecycle.registerComponent(
        new SlowComponent(logger, { name: 'comp1' }),
      );
      await lifecycle.registerComponent(
        new SlowComponent(logger, { name: 'comp2' }),
      );
      await lifecycle.registerComponent(
        new SlowComponent(logger, { name: 'comp3' }),
      );

      // Start all components (will take a while)
      const startAllPromise = lifecycle.startAllComponents();

      // Wait a bit to ensure bulk startup is in progress
      await sleep(10);

      // Try to restart individual component - should fail
      const result = await lifecycle.restartComponent('comp2');

      expect(result.success).toBe(false);
      expect(result.code).toBe('startup_in_progress');

      await startAllPromise;
    });

    test('should prevent start during shutdown', async () => {
      const lifecycle = new LifecycleManager({ logger });

      await lifecycle.registerComponent(
        new SlowStopComponent(logger, 'comp1', 50),
      );
      await lifecycle.registerComponent(
        new TestComponent(logger, { name: 'comp2' }),
      );

      await lifecycle.startAllComponents();

      // Start shutdown
      const stopAllPromise = lifecycle.stopAllComponents();

      // Wait a bit
      await sleep(10);

      // Try to start individual component - should fail
      const result = await lifecycle.startComponent('comp2');

      expect(result.success).toBe(false);
      expect(result.code).toBe('shutdown_in_progress');

      await stopAllPromise;
    });

    test('should prevent bulk startup during shutdown', async () => {
      const lifecycle = new LifecycleManager({ logger });

      await lifecycle.registerComponent(
        new SlowStopComponent(logger, 'comp1', 50),
      );
      await lifecycle.registerComponent(
        new TestComponent(logger, { name: 'comp2' }),
      );

      await lifecycle.startAllComponents();

      // Start shutdown
      const stopAllPromise = lifecycle.stopAllComponents();

      // Wait a bit to ensure shutdown is in progress
      await sleep(10);

      // Try to start all components - should fail
      const result = await lifecycle.startAllComponents();

      expect(result.success).toBe(false);
      expect(result.startedComponents).toEqual([]);
      expect(result.failedOptionalComponents).toEqual([]);
      expect(result.skippedDueToDependency).toEqual([]);

      await stopAllPromise;
    });

    test('should prevent concurrent startAllComponents() calls', async () => {
      const lifecycle = new LifecycleManager({ logger });

      await lifecycle.registerComponent(
        new SlowStartComponent(logger, 'comp1', 50),
      );
      await lifecycle.registerComponent(
        new SlowStartComponent(logger, 'comp2', 50),
      );

      // Start first bulk startup
      const firstStartPromise = lifecycle.startAllComponents();

      // Wait a bit to ensure first startup is in progress
      await sleep(10);

      // Try to start all components again - should fail
      const result = await lifecycle.startAllComponents();

      expect(result.success).toBe(false);
      expect(result.startedComponents).toEqual([]);

      await firstStartPromise;
    });

    test('should prevent concurrent stopAllComponents() calls', async () => {
      const lifecycle = new LifecycleManager({ logger });

      await lifecycle.registerComponent(
        new SlowStopComponent(logger, 'comp1', 50),
      );
      await lifecycle.registerComponent(
        new SlowStopComponent(logger, 'comp2', 50),
      );

      await lifecycle.startAllComponents();

      // Start first shutdown
      const firstStopPromise = lifecycle.stopAllComponents();

      // Wait a bit to ensure first shutdown is in progress
      await sleep(10);

      // Try to stop all components again - should return failure immediately with already_in_progress code
      const result = await lifecycle.stopAllComponents();

      expect(result.success).toBe(false);
      expect(result.stoppedComponents).toEqual([]);
      expect(result.durationMS).toBe(0);
      expect(result.code).toBe('already_in_progress');
      expect(result.reason).toBe('Shutdown already in progress');

      await firstStopPromise;
    });

    test('should prevent unregisterComponent during bulk operations with correct error code', async () => {
      const lifecycle = new LifecycleManager({ logger });

      class SlowComponent extends BaseComponent {
        public async start(): Promise<void> {
          await sleep(50);
        }
        public async stop(): Promise<void> {
          await sleep(50);
        }
      }

      await lifecycle.registerComponent(
        new SlowComponent(logger, { name: 'comp1' }),
      );
      await lifecycle.registerComponent(
        new SlowComponent(logger, { name: 'comp2' }),
      );
      await lifecycle.registerComponent(
        new TestComponent(logger, { name: 'comp3' }),
      );

      // Test during startup
      const startAllPromise = lifecycle.startAllComponents();
      await sleep(10);

      const unregisterDuringStartup =
        await lifecycle.unregisterComponent('comp3');

      expect(unregisterDuringStartup.success).toBe(false);
      expect(unregisterDuringStartup.code).toBe('bulk_operation_in_progress');
      expect(unregisterDuringStartup.wasRegistered).toBe(true);
      expect(unregisterDuringStartup.componentName).toBe('comp3');

      await startAllPromise;

      // Test during shutdown
      const stopAllPromise = lifecycle.stopAllComponents();
      await sleep(10);

      const unregisterDuringShutdown =
        await lifecycle.unregisterComponent('comp3');

      expect(unregisterDuringShutdown.success).toBe(false);
      expect(unregisterDuringShutdown.code).toBe('bulk_operation_in_progress');
      expect(unregisterDuringShutdown.wasRegistered).toBe(true);
      expect(unregisterDuringShutdown.componentName).toBe('comp3');

      await stopAllPromise;

      // After bulk operations complete, unregister should work
      const unregisterAfter = await lifecycle.unregisterComponent('comp3');
      expect(unregisterAfter.success).toBe(true);
    });
  });

  describe('Dependency Management', () => {
    test('should start components in topological order (linear dependencies)', async () => {
      const lifecycle = new LifecycleManager({ logger });
      const startOrder: string[] = [];

      class TrackedComponent extends BaseComponent {
        public start(): Promise<void> {
          startOrder.push(this.getName());
          return Promise.resolve();
        }
        public stop(): Promise<void> {
          return Promise.resolve();
        }
      }

      // A depends on B, B depends on C (C → B → A)
      await lifecycle.registerComponent(
        new TrackedComponent(logger, {
          name: 'comp-a',
          dependencies: ['comp-b'],
        }),
      );
      await lifecycle.registerComponent(
        new TrackedComponent(logger, {
          name: 'comp-b',
          dependencies: ['comp-c'],
        }),
      );
      await lifecycle.registerComponent(
        new TrackedComponent(logger, { name: 'comp-c' }),
      );

      const result = await lifecycle.startAllComponents();

      expect(result.success).toBe(true);
      expect(startOrder).toEqual(['comp-c', 'comp-b', 'comp-a']);
    });

    test('should handle diamond dependencies correctly', async () => {
      const lifecycle = new LifecycleManager({ logger });
      const startOrder: string[] = [];

      class TrackedComponent extends BaseComponent {
        public start(): Promise<void> {
          startOrder.push(this.getName());
          return Promise.resolve();
        }
        public stop(): Promise<void> {
          return Promise.resolve();
        }
      }

      // Diamond: D depends on B and C, both B and C depend on A
      await lifecycle.registerComponent(
        new TrackedComponent(logger, { name: 'comp-a' }),
      );
      await lifecycle.registerComponent(
        new TrackedComponent(logger, {
          name: 'comp-b',
          dependencies: ['comp-a'],
        }),
      );
      await lifecycle.registerComponent(
        new TrackedComponent(logger, {
          name: 'comp-c',
          dependencies: ['comp-a'],
        }),
      );
      await lifecycle.registerComponent(
        new TrackedComponent(logger, {
          name: 'comp-d',
          dependencies: ['comp-b', 'comp-c'],
        }),
      );

      const result = await lifecycle.startAllComponents();

      expect(result.success).toBe(true);
      expect(startOrder[0]).toBe('comp-a'); // A must be first
      expect(startOrder[3]).toBe('comp-d'); // D must be last
      // B and C can be in any order but both after A and before D
      expect(startOrder.slice(1, 3).sort()).toEqual(['comp-b', 'comp-c']);
    });

    test('should handle multiple independent chains', async () => {
      const lifecycle = new LifecycleManager({ logger });
      const startOrder: string[] = [];

      class TrackedComponent extends BaseComponent {
        public start(): Promise<void> {
          startOrder.push(this.getName());
          return Promise.resolve();
        }
        public stop(): Promise<void> {
          return Promise.resolve();
        }
      }

      // Chain 1: B depends on A
      await lifecycle.registerComponent(
        new TrackedComponent(logger, { name: 'comp-a' }),
      );
      await lifecycle.registerComponent(
        new TrackedComponent(logger, {
          name: 'comp-b',
          dependencies: ['comp-a'],
        }),
      );

      // Chain 2: D depends on C
      await lifecycle.registerComponent(
        new TrackedComponent(logger, { name: 'comp-c' }),
      );
      await lifecycle.registerComponent(
        new TrackedComponent(logger, {
          name: 'comp-d',
          dependencies: ['comp-c'],
        }),
      );

      const result = await lifecycle.startAllComponents();

      expect(result.success).toBe(true);
      expect(startOrder.indexOf('comp-a')).toBeLessThan(
        startOrder.indexOf('comp-b'),
      );
      expect(startOrder.indexOf('comp-c')).toBeLessThan(
        startOrder.indexOf('comp-d'),
      );
    });

    test('should preserve registration order when no dependencies', async () => {
      const lifecycle = new LifecycleManager({ logger });
      const startOrder: string[] = [];

      class TrackedComponent extends BaseComponent {
        public start(): Promise<void> {
          startOrder.push(this.getName());
          return Promise.resolve();
        }
        public stop(): Promise<void> {
          return Promise.resolve();
        }
      }

      await lifecycle.registerComponent(
        new TrackedComponent(logger, { name: 'comp-a' }),
      );
      await lifecycle.registerComponent(
        new TrackedComponent(logger, { name: 'comp-b' }),
      );
      await lifecycle.registerComponent(
        new TrackedComponent(logger, { name: 'comp-c' }),
      );

      const result = await lifecycle.startAllComponents();

      expect(result.success).toBe(true);
      expect(startOrder).toEqual(['comp-a', 'comp-b', 'comp-c']);
    });

    test('should stop components in reverse topological order', async () => {
      const lifecycle = new LifecycleManager({ logger });
      const stopOrder: string[] = [];

      class TrackedComponent extends BaseComponent {
        public start(): Promise<void> {
          return Promise.resolve();
        }
        public stop(): Promise<void> {
          stopOrder.push(this.getName());
          return Promise.resolve();
        }
      }

      // A depends on B, B depends on C (C → B → A for start, A → B → C for stop)
      await lifecycle.registerComponent(
        new TrackedComponent(logger, {
          name: 'comp-a',
          dependencies: ['comp-b'],
        }),
      );
      await lifecycle.registerComponent(
        new TrackedComponent(logger, {
          name: 'comp-b',
          dependencies: ['comp-c'],
        }),
      );
      await lifecycle.registerComponent(
        new TrackedComponent(logger, { name: 'comp-c' }),
      );

      await lifecycle.startAllComponents();
      await lifecycle.stopAllComponents();

      expect(stopOrder).toEqual(['comp-a', 'comp-b', 'comp-c']);
    });

    test('should detect simple dependency cycle', async () => {
      const lifecycle = new LifecycleManager({ logger });

      await lifecycle.registerComponent(
        new TestComponent(logger, { name: 'comp-a', dependencies: ['comp-b'] }),
      );

      // This creates a cycle: A → B → A
      const result = await lifecycle.registerComponent(
        new TestComponent(logger, { name: 'comp-b', dependencies: ['comp-a'] }),
      );

      expect(result.success).toBe(false);
      expect(result.code).toBe('dependency_cycle');
      expect(result.error).toBeInstanceOf(DependencyCycleError);
    });

    test('should detect complex dependency cycle', async () => {
      const lifecycle = new LifecycleManager({ logger });

      await lifecycle.registerComponent(
        new TestComponent(logger, { name: 'comp-a', dependencies: ['comp-b'] }),
      );
      await lifecycle.registerComponent(
        new TestComponent(logger, { name: 'comp-b', dependencies: ['comp-c'] }),
      );

      // This creates a cycle: A → B → C → A
      const result = await lifecycle.registerComponent(
        new TestComponent(logger, { name: 'comp-c', dependencies: ['comp-a'] }),
      );

      expect(result.success).toBe(false);
      expect(result.code).toBe('dependency_cycle');
      expect(result.error).toBeInstanceOf(DependencyCycleError);
    });

    test('should detect self-dependency cycle', async () => {
      const lifecycle = new LifecycleManager({ logger });

      // Component depends on itself
      const result = await lifecycle.registerComponent(
        new TestComponent(logger, { name: 'comp-a', dependencies: ['comp-a'] }),
      );

      expect(result.success).toBe(false);
      expect(result.code).toBe('dependency_cycle');
    });

    test('should detect missing dependencies during manual start', async () => {
      const lifecycle = new LifecycleManager({ logger });

      await lifecycle.registerComponent(
        new TestComponent(logger, {
          name: 'comp-a',
          dependencies: ['comp-missing'],
        }),
      );

      const result = await lifecycle.startComponent('comp-a');

      expect(result.success).toBe(false);
      expect(result.code).toBe('missing_dependency');
      expect(result.reason).toContain('comp-missing');
    });

    test('should detect dependency not running during manual start', async () => {
      const lifecycle = new LifecycleManager({ logger });

      await lifecycle.registerComponent(
        new TestComponent(logger, { name: 'comp-a' }),
      );
      await lifecycle.registerComponent(
        new TestComponent(logger, { name: 'comp-b', dependencies: ['comp-a'] }),
      );

      // comp-a is registered but not running
      const result = await lifecycle.startComponent('comp-b');

      expect(result.success).toBe(false);
      expect(result.code).toBe('dependency_not_running');
      expect(result.reason).toContain('comp-a');
    });

    test('should allow manual start when optional dependency is not running', async () => {
      const lifecycle = new LifecycleManager({ logger });

      await lifecycle.registerComponent(
        new TestComponent(logger, { name: 'comp-a', optional: true }),
      );
      await lifecycle.registerComponent(
        new TestComponent(logger, { name: 'comp-b', dependencies: ['comp-a'] }),
      );

      // comp-a is not running but is optional
      const result = await lifecycle.startComponent('comp-b');

      expect(result.success).toBe(true);
    });

    test('should allow manual start with allowNonRunningDependencies', async () => {
      const lifecycle = new LifecycleManager({ logger });

      await lifecycle.registerComponent(
        new TestComponent(logger, { name: 'comp-a' }),
      );
      await lifecycle.registerComponent(
        new TestComponent(logger, { name: 'comp-b', dependencies: ['comp-a'] }),
      );

      // comp-a is not running and is required, but we explicitly override
      const result = await lifecycle.startComponent('comp-b', {
        allowNonRunningDependencies: true,
      });

      expect(result.success).toBe(true);
    });

    test('should still start dependents when optional dependency fails', async () => {
      const lifecycle = new LifecycleManager({ logger });

      class FailingComponent extends BaseComponent {
        public start(): Promise<void> {
          throw new Error('Intentional failure');
        }
        public stop(): Promise<void> {
          return Promise.resolve();
        }
      }

      // comp-a is optional and will fail
      await lifecycle.registerComponent(
        new FailingComponent(logger, { name: 'comp-a', optional: true }),
      );
      // comp-b depends on comp-a
      await lifecycle.registerComponent(
        new TestComponent(logger, { name: 'comp-b', dependencies: ['comp-a'] }),
      );

      const result = await lifecycle.startAllComponents();

      expect(result.success).toBe(true);
      expect(result.failedOptionalComponents).toHaveLength(1);
      expect(result.failedOptionalComponents[0].name).toBe('comp-a');
      expect(result.startedComponents).toContain('comp-b');
      expect(result.skippedDueToDependency).not.toContain('comp-b');
    });

    test('should skip dependents and emit event when required dependency is stalled', async () => {
      const lifecycle = new LifecycleManager({ logger });
      const events: Array<{ name: string; reason: string }> = [];

      lifecycle.on('component:start-skipped', (data: any) => {
        events.push(data);
      });

      await lifecycle.registerComponent(
        new TestComponent(logger, { name: 'comp-a' }),
      );
      await lifecycle.registerComponent(
        new TestComponent(logger, { name: 'comp-b', dependencies: ['comp-a'] }),
      );

      // Force mark comp-a as stalled
      (lifecycle as any).state.stalledComponents.set('comp-a', {
        name: 'comp-a',
        stalledAt: Date.now(),
        reason: 'Graceful stop timed out',
        phase: 'graceful',
      });

      const result = await lifecycle.startAllComponents({
        ignoreStalledComponents: true,
      });

      expect(result.success).toBe(true);
      expect(result.skippedDueToDependency).toContain('comp-b');
      expect(result.startedComponents).not.toContain('comp-b');
      expect(events).toHaveLength(1);
      expect(events[0]).toEqual({
        name: 'comp-b',
        reason: 'Dependency "comp-a" is stalled',
      });
    });

    test('should skip dependents transitively when a dependency is skipped', async () => {
      const lifecycle = new LifecycleManager({ logger });
      const events: Array<{ name: string; reason: string }> = [];

      lifecycle.on('component:start-skipped', (data: any) => {
        events.push(data);
      });

      await lifecycle.registerComponent(
        new TestComponent(logger, { name: 'comp-a' }),
      );
      await lifecycle.registerComponent(
        new TestComponent(logger, { name: 'comp-b', dependencies: ['comp-a'] }),
      );
      await lifecycle.registerComponent(
        new TestComponent(logger, { name: 'comp-c', dependencies: ['comp-b'] }),
      );

      // Force mark comp-a as stalled
      (lifecycle as any).state.stalledComponents.set('comp-a', {
        name: 'comp-a',
        stalledAt: Date.now(),
        reason: 'Graceful stop timed out',
        phase: 'graceful',
      });

      const result = await lifecycle.startAllComponents({
        ignoreStalledComponents: true,
      });

      expect(result.success).toBe(true);
      expect(result.skippedDueToDependency).toContain('comp-b');
      expect(result.skippedDueToDependency).toContain('comp-c');
      expect(result.startedComponents).not.toContain('comp-b');
      expect(result.startedComponents).not.toContain('comp-c');
      expect(events).toHaveLength(2);
      expect(events).toContainEqual({
        name: 'comp-b',
        reason: 'Dependency "comp-a" is stalled',
      });
      expect(events).toContainEqual({
        name: 'comp-c',
        reason: 'Dependency "comp-b" was skipped',
      });
    });

    test('validateDependencies() should return valid when no issues', async () => {
      const lifecycle = new LifecycleManager({ logger });

      await lifecycle.registerComponent(
        new TestComponent(logger, { name: 'comp-a' }),
      );
      await lifecycle.registerComponent(
        new TestComponent(logger, { name: 'comp-b', dependencies: ['comp-a'] }),
      );

      const result = lifecycle.validateDependencies();

      expect(result.valid).toBe(true);
      expect(result.missingDependencies).toEqual([]);
      expect(result.circularCycles).toEqual([]);
      expect(result.summary.totalMissingDependencies).toBe(0);
      expect(result.summary.totalCircularCycles).toBe(0);
    });

    test('validateDependencies() should report missing dependencies', async () => {
      const lifecycle = new LifecycleManager({ logger });

      await lifecycle.registerComponent(
        new TestComponent(logger, {
          name: 'comp-a',
          dependencies: ['comp-missing'],
        }),
      );

      const result = lifecycle.validateDependencies();

      expect(result.valid).toBe(false);
      expect(result.missingDependencies).toHaveLength(1);
      expect(result.missingDependencies[0]).toEqual({
        componentName: 'comp-a',
        componentIsOptional: false,
        missingDependency: 'comp-missing',
      });
      expect(result.summary.totalMissingDependencies).toBe(1);
      expect(result.summary.requiredMissingDependencies).toBe(1);
      expect(result.summary.optionalMissingDependencies).toBe(0);
    });

    test('validateDependencies() should report cycles during registration', async () => {
      const lifecycle = new LifecycleManager({ logger });

      const result1 = await lifecycle.registerComponent(
        new TestComponent(logger, { name: 'comp-a', dependencies: ['comp-b'] }),
      );
      expect(result1.success).toBe(true);

      // This should fail due to cycle
      const result2 = await lifecycle.registerComponent(
        new TestComponent(logger, { name: 'comp-b', dependencies: ['comp-a'] }),
      );

      expect(result2.success).toBe(false);
      expect(result2.code).toBe('dependency_cycle');

      // Only comp-a should be registered
      const validation = lifecycle.validateDependencies();
      expect(validation.missingDependencies).toHaveLength(1); // comp-a depends on non-existent comp-b
    });

    test('validateDependencies() should report multiple missing dependencies', async () => {
      const lifecycle = new LifecycleManager({ logger });

      // Multiple missing dependencies
      await lifecycle.registerComponent(
        new TestComponent(logger, {
          name: 'comp-a',
          dependencies: ['comp-missing1'],
          optional: true,
        }),
      );
      await lifecycle.registerComponent(
        new TestComponent(logger, {
          name: 'comp-b',
          dependencies: ['comp-missing2'],
        }),
      );

      const result = lifecycle.validateDependencies();

      expect(result.valid).toBe(false);
      expect(result.missingDependencies).toHaveLength(2);
      expect(result.summary.totalMissingDependencies).toBe(2);
      expect(result.summary.optionalMissingDependencies).toBe(1);
      expect(result.summary.requiredMissingDependencies).toBe(1);
    });

    test('validateDependencies() should detect multiple independent cycles', () => {
      const lifecycle = new LifecycleManager({ logger });

      // Create two independent cycles by manually adding components
      // We bypass registration validation to create the cycles for testing

      // Cycle 1: comp-a -> comp-b -> comp-a
      const compA = new TestComponent(logger, {
        name: 'comp-a',
        dependencies: ['comp-b'],
      });
      const compB = new TestComponent(logger, {
        name: 'comp-b',
        dependencies: ['comp-a'],
      });

      // Cycle 2: comp-x -> comp-y -> comp-z -> comp-x
      const compX = new TestComponent(logger, {
        name: 'comp-x',
        dependencies: ['comp-y'],
      });
      const compY = new TestComponent(logger, {
        name: 'comp-y',
        dependencies: ['comp-z'],
      });
      const compZ = new TestComponent(logger, {
        name: 'comp-z',
        dependencies: ['comp-x'],
      });

      // Access private committed entries to add them directly
      // This simulates having cycles that weren't caught during registration
      (lifecycle as any).state.components.push(
        compA,
        compB,
        compX,
        compY,
        compZ,
      );

      const result = lifecycle.validateDependencies();

      expect(result.valid).toBe(false);
      expect(result.circularCycles.length).toBeGreaterThanOrEqual(1);
      expect(result.summary.totalCircularCycles).toBeGreaterThanOrEqual(1);

      // Verify at least one cycle contains expected components
      const cycleStrings = result.circularCycles.map((c) => c.join('->'));
      const hasCycle1 =
        cycleStrings.some(
          (s) => s.includes('comp-a') && s.includes('comp-b'),
        ) ||
        result.circularCycles.some(
          (c) => c.includes('comp-a') && c.includes('comp-b'),
        );
      const hasCycle2 =
        cycleStrings.some(
          (s) =>
            s.includes('comp-x') &&
            s.includes('comp-y') &&
            s.includes('comp-z'),
        ) ||
        result.circularCycles.some(
          (c) =>
            c.includes('comp-x') &&
            c.includes('comp-y') &&
            c.includes('comp-z'),
        );

      expect(hasCycle1 || hasCycle2).toBe(true);
    });

    test('getStartupOrder() should return resolved order', async () => {
      const lifecycle = new LifecycleManager({ logger });

      await lifecycle.registerComponent(
        new TestComponent(logger, { name: 'comp-a', dependencies: ['comp-b'] }),
      );
      await lifecycle.registerComponent(
        new TestComponent(logger, { name: 'comp-b', dependencies: ['comp-c'] }),
      );
      await lifecycle.registerComponent(
        new TestComponent(logger, { name: 'comp-c' }),
      );

      const result = lifecycle.getStartupOrder();

      expect(result.success).toBe(true);
      expect(result.startupOrder).toEqual(['comp-c', 'comp-b', 'comp-a']);
    });

    test('getStartupOrder() should succeed when components are registered validly', async () => {
      const lifecycle = new LifecycleManager({ logger });

      await lifecycle.registerComponent(
        new TestComponent(logger, { name: 'comp-a', dependencies: ['comp-b'] }),
      );
      await lifecycle.registerComponent(
        new TestComponent(logger, { name: 'comp-b' }),
      );

      const result = lifecycle.getStartupOrder();

      expect(result.success).toBe(true);
      expect(result.startupOrder).toEqual(['comp-b', 'comp-a']);
    });
  });
});

// ============================================================================
// Phase 5: Multi-Phase Shutdown
// ============================================================================

describe('LifecycleManager - Multi-Phase Shutdown', () => {
  let logger: Logger;
  let arraySink: ArraySink;

  beforeEach(() => {
    arraySink = new ArraySink();
    logger = new Logger({
      sinks: [arraySink],
      callProcessExit: false,
    });
  });

  describe('Warning Phase', () => {
    test('should call onShutdownWarning when shutdownWarningTimeoutMS > 0', async () => {
      const lifecycle = new LifecycleManager({
        logger,
        shutdownWarningTimeoutMS: 1000,
      });
      let isWarningCalled = false;

      class WarningComponent extends TestComponent {
        public onShutdownWarning() {
          isWarningCalled = true;
        }
      }

      await lifecycle.registerComponent(
        new WarningComponent(logger, {
          name: 'warning-comp',
        }),
      );

      await lifecycle.startAllComponents();
      await lifecycle.stopAllComponents();

      expect(isWarningCalled).toBe(true);
    });

    test('should fire warning phase without waiting when shutdownWarningTimeoutMS = 0 (fire-and-forget)', async () => {
      const lifecycle = new LifecycleManager({
        logger,
        shutdownWarningTimeoutMS: 0,
      });

      let didWarningStart = false;
      let didWarningComplete = false;
      let didCompletionFireAfterWarningStarted = false;

      class WarningComponent extends TestComponent {
        public async onShutdownWarning() {
          didWarningStart = true;
          await sleep(1);
          didWarningComplete = true;
        }
      }

      await lifecycle.registerComponent(
        new WarningComponent(logger, {
          name: 'warning-comp',
        }),
      );

      lifecycle.on('lifecycle-manager:shutdown-warning-completed', () => {
        // When global completion fires, warning should have started
        // (microtask queue was flushed before this event)
        didCompletionFireAfterWarningStarted = didWarningStart;
      });

      await lifecycle.startAllComponents();
      await lifecycle.stopAllComponents();

      // Verify event ordering: warnings start before global completion is emitted
      expect(didCompletionFireAfterWarningStarted).toBe(true);

      // Fire-and-forget mode: stopAllComponents() returns immediately after
      // broadcasting warnings. Delay is needed to verify the warning callback
      // eventually completes (this is for testing only - production code should
      // not rely on warnings completing in fire-and-forget mode).
      await sleep(10);
      expect(didWarningComplete).toBe(true);
    });

    test.each([-1, -Infinity])(
      'should skip warning phase when shutdownWarningTimeoutMS is %s',
      async (timeoutMS) => {
        const lifecycle = new LifecycleManager({
          logger,
          shutdownWarningTimeoutMS: timeoutMS,
        });
        let isWarningCalled = false;

        class WarningComponent extends TestComponent {
          public onShutdownWarning() {
            isWarningCalled = true;
          }
        }

        await lifecycle.registerComponent(
          new WarningComponent(logger, {
            name: 'warning-comp',
          }),
        );

        await lifecycle.startAllComponents();
        await lifecycle.stopAllComponents();

        expect(isWarningCalled).toBe(false);
      },
    );

    test('should timeout warning phase and continue to graceful', async () => {
      const lifecycle = new LifecycleManager({
        logger,
        shutdownWarningTimeoutMS: 100,
      });
      let hasWarningCompleted = false;
      let wasStopCalled = false;

      class SlowWarningComponent extends TestComponent {
        public async onShutdownWarning() {
          await sleep(2000); // 2s
          hasWarningCompleted = true;
        }

        public stop() {
          wasStopCalled = true;
        }
      }

      await lifecycle.registerComponent(
        new SlowWarningComponent(logger, {
          name: 'slow-warning',
        }),
      );

      await lifecycle.startAllComponents();
      await lifecycle.stopAllComponents();

      expect(hasWarningCompleted).toBe(false); // Warning didn't complete
      expect(wasStopCalled).toBe(true); // But graceful phase still ran
    });

    test('should emit warning phase events', async () => {
      const lifecycle = new LifecycleManager({
        logger,
        shutdownWarningTimeoutMS: 1000,
      });
      const events: string[] = [];

      class WarningComponent extends TestComponent {
        public async onShutdownWarning() {
          await sleep(10);
        }
      }

      lifecycle.on('component:shutdown-warning', () => {
        events.push('warning-started');
      });
      lifecycle.on('component:shutdown-warning-completed', () => {
        events.push('warning-completed');
      });
      lifecycle.on('lifecycle-manager:shutdown-warning', () => {
        events.push('global-warning-started');
      });
      lifecycle.on('lifecycle-manager:shutdown-warning-completed', () => {
        events.push('global-warning-completed');
      });

      await lifecycle.registerComponent(
        new WarningComponent(logger, {
          name: 'warning-comp',
        }),
      );

      await lifecycle.startAllComponents();
      await lifecycle.stopAllComponents();

      expect(events).toContain('warning-started');
      expect(events).toContain('warning-completed');
      expect(events).toContain('global-warning-started');
      expect(events).toContain('global-warning-completed');
    });

    test('should emit warning timeout event', async () => {
      const lifecycle = new LifecycleManager({
        logger,
        shutdownWarningTimeoutMS: 100,
      });
      let wasTimeoutEmitted = false;

      class SlowWarningComponent extends TestComponent {
        public async onShutdownWarning() {
          await sleep(2000);
        }
      }

      lifecycle.on('component:shutdown-warning-timeout', () => {
        wasTimeoutEmitted = true;
      });

      await lifecycle.registerComponent(
        new SlowWarningComponent(logger, {
          name: 'slow-warning',
        }),
      );

      await lifecycle.startAllComponents();
      await lifecycle.stopAllComponents();

      expect(wasTimeoutEmitted).toBe(true);
    });

    test('should log warning when onShutdownWarning throws in fire-and-forget mode (timeoutMS=0)', async () => {
      const lifecycle = new LifecycleManager({
        logger,
        shutdownWarningTimeoutMS: 0,
      });

      class ThrowingWarningComponent extends TestComponent {
        public onShutdownWarning(): void {
          throw new Error('warning failed');
        }
      }

      await lifecycle.registerComponent(
        new ThrowingWarningComponent(logger, { name: 'throwing-warn' }),
      );

      await lifecycle.startAllComponents();
      await lifecycle.stopAllComponents();

      // Flush microtasks so the fire-and-forget .catch() has time to run
      await sleep(10);

      const warnEntry = arraySink.logs.find((e) =>
        e.message.includes('Shutdown warning phase failed'),
      );

      expect(warnEntry).toBeDefined();
    });

    test('should log warning when onShutdownWarning throws in normal mode (timeoutMS>0)', async () => {
      const lifecycle = new LifecycleManager({
        logger,
        shutdownWarningTimeoutMS: 500,
      });

      class ThrowingWarningComponent extends TestComponent {
        public onShutdownWarning(): void {
          throw new Error('warning failed');
        }
      }

      await lifecycle.registerComponent(
        new ThrowingWarningComponent(logger, { name: 'throwing-warn' }),
      );

      await lifecycle.startAllComponents();
      await lifecycle.stopAllComponents();

      const warnEntry = arraySink.logs.find((e) =>
        e.message.includes('Shutdown warning phase failed'),
      );

      expect(warnEntry).toBeDefined();
    });
  });

  describe('Graceful to Force Transition', () => {
    test('should call onShutdownForce when graceful times out', async () => {
      const lifecycle = new LifecycleManager({ logger });
      let wasForceCalled = false;

      class SlowStopComponent extends TestComponent {
        public async stop() {
          await sleep(2000); // 2s
        }

        public onShutdownForce() {
          wasForceCalled = true;
        }
      }

      await lifecycle.registerComponent(
        new SlowStopComponent(logger, {
          name: 'slow-stop',
          shutdownGracefulTimeoutMS: 100, // Very short timeout
        }),
      );

      await lifecycle.startAllComponents();
      const result = await lifecycle.stopAllComponents();

      expect(wasForceCalled).toBe(true);
      expect(result.success).toBe(true); // Force succeeded
    });

    test('should call onShutdownForce when graceful throws error', async () => {
      const lifecycle = new LifecycleManager({ logger });
      let wasForceCalled = false;

      class FailingStopComponent extends TestComponent {
        public stop() {
          throw new Error('Stop failed');
        }

        public onShutdownForce() {
          wasForceCalled = true;
        }
      }

      await lifecycle.registerComponent(
        new FailingStopComponent(logger, {
          name: 'failing-stop',
        }),
      );

      await lifecycle.startAllComponents();
      await lifecycle.stopAllComponents();

      expect(wasForceCalled).toBe(true);
    });

    test('should pass context to force phase events', async () => {
      const lifecycle = new LifecycleManager({ logger });
      let eventContext: any = null;

      class SlowStopComponent extends TestComponent {
        public async stop() {
          await sleep(2000);
        }

        public onShutdownForce() {
          // Force handler
        }
      }

      lifecycle.on('component:shutdown-force', (data: any) => {
        eventContext = data.context;
      });

      await lifecycle.registerComponent(
        new SlowStopComponent(logger, {
          name: 'slow-stop',
          shutdownGracefulTimeoutMS: 100,
        }),
      );

      await lifecycle.startAllComponents();
      await lifecycle.stopAllComponents();

      expect(eventContext).toBeDefined();
      expect(eventContext.gracefulPhaseRan).toBe(true);
      expect(eventContext.gracefulTimedOut).toBe(true);
    });
  });

  describe('Force Phase', () => {
    test('should succeed when onShutdownForce completes', async () => {
      const lifecycle = new LifecycleManager({ logger });
      let wasForceCalled = false;

      class ForceComponent extends TestComponent {
        public stop() {
          throw new Error('Stop failed');
        }

        public onShutdownForce() {
          wasForceCalled = true;
          // Cleanup succeeds
        }
      }

      await lifecycle.registerComponent(
        new ForceComponent(logger, { name: 'force-comp' }),
      );

      await lifecycle.startAllComponents();
      const result = await lifecycle.stopAllComponents();

      expect(wasForceCalled).toBe(true);
      expect(result.success).toBe(true);
      expect(result.stalledComponents.length).toBe(0);
    });

    test('should mark as stalled when onShutdownForce times out', async () => {
      const lifecycle = new LifecycleManager({ logger });

      class SlowForceComponent extends TestComponent {
        public stop() {
          throw new Error('Stop failed');
        }

        public async onShutdownForce() {
          await sleep(2000); // 2s
        }
      }

      await lifecycle.registerComponent(
        new SlowForceComponent(logger, {
          name: 'slow-force',
          shutdownForceTimeoutMS: 100, // Very short timeout
        }),
      );

      await lifecycle.startAllComponents();
      const result = await lifecycle.stopAllComponents();

      expect(result.success).toBe(false);
      expect(result.stalledComponents.length).toBe(1);
      expect(result.stalledComponents[0].name).toBe('slow-force');
      expect(result.stalledComponents[0].phase).toBe('force');
      expect(result.stalledComponents[0].reason).toBe('timeout');
    });

    test('should mark as stalled when onShutdownForce throws', async () => {
      const lifecycle = new LifecycleManager({ logger });

      class FailingForceComponent extends TestComponent {
        public stop() {
          throw new Error('Stop failed');
        }

        public onShutdownForce() {
          throw new Error('Force failed');
        }
      }

      await lifecycle.registerComponent(
        new FailingForceComponent(logger, {
          name: 'failing-force',
        }),
      );

      await lifecycle.startAllComponents();
      const result = await lifecycle.stopAllComponents();

      expect(result.success).toBe(false);
      expect(result.stalledComponents.length).toBe(1);
      expect(result.stalledComponents[0].name).toBe('failing-force');
      expect(result.stalledComponents[0].phase).toBe('force');
    });

    test('should emit force phase events', async () => {
      const lifecycle = new LifecycleManager({ logger });
      const events: string[] = [];

      class ForceComponent extends TestComponent {
        public stop() {
          throw new Error('Stop failed');
        }

        public async onShutdownForce() {
          await sleep(10);
        }
      }

      lifecycle.on('component:shutdown-force', () => {
        events.push('force-started');
      });
      lifecycle.on('component:shutdown-force-completed', () => {
        events.push('force-completed');
      });

      await lifecycle.registerComponent(
        new ForceComponent(logger, { name: 'force-comp' }),
      );

      await lifecycle.startAllComponents();
      await lifecycle.stopAllComponents();

      expect(events).toContain('force-started');
      expect(events).toContain('force-completed');
    });

    test('should emit force timeout event', async () => {
      const lifecycle = new LifecycleManager({ logger });
      let wasTimeoutEmitted = false;

      class SlowForceComponent extends TestComponent {
        public stop() {
          throw new Error('Stop failed');
        }

        public async onShutdownForce() {
          await sleep(2000);
        }
      }

      lifecycle.on('component:shutdown-force-timeout', () => {
        wasTimeoutEmitted = true;
      });

      await lifecycle.registerComponent(
        new SlowForceComponent(logger, {
          name: 'slow-force',
          shutdownForceTimeoutMS: 100,
        }),
      );

      await lifecycle.startAllComponents();
      await lifecycle.stopAllComponents();

      expect(wasTimeoutEmitted).toBe(true);
    });
  });

  describe('Stall Tracking', () => {
    test('getStalledComponents should return stall info with phase', async () => {
      const lifecycle = new LifecycleManager({ logger });

      class StalledComponent extends TestComponent {
        public stop() {
          throw new Error('Stop failed');
        }
      }

      await lifecycle.registerComponent(
        new StalledComponent(logger, { name: 'stalled-comp' }),
      );

      await lifecycle.startAllComponents();
      await lifecycle.stopAllComponents();

      const stalledComponents = lifecycle.getStalledComponents();

      expect(stalledComponents.length).toBe(1);
      expect(stalledComponents[0].name).toBe('stalled-comp');
      expect(stalledComponents[0].phase).toBe('graceful'); // Failed in graceful, no force handler
      expect(stalledComponents[0].reason).toBe('error');
      expect(stalledComponents[0].startedAt).toBeGreaterThan(0);
      expect(stalledComponents[0].stalledAt).toBeGreaterThan(0);
      expect(stalledComponents[0].error).toBeDefined();
    });

    test('stall info should indicate "both" when graceful times out and force fails', async () => {
      const lifecycle = new LifecycleManager({ logger });

      class DoubleFailComponent extends TestComponent {
        public async stop() {
          await sleep(2000); // Timeout
        }

        public onShutdownForce() {
          throw new Error('Force failed'); // Error
        }
      }

      await lifecycle.registerComponent(
        new DoubleFailComponent(logger, {
          name: 'double-fail',
          shutdownGracefulTimeoutMS: 100,
        }),
      );

      await lifecycle.startAllComponents();
      await lifecycle.stopAllComponents();

      const stalledComponents = lifecycle.getStalledComponents();

      expect(stalledComponents.length).toBe(1);
      expect(stalledComponents[0].reason).toBe('both'); // Both timeout and error
    });

    test('component status should include stall info', async () => {
      const lifecycle = new LifecycleManager({ logger });

      class StalledComponent extends TestComponent {
        public stop() {
          throw new Error('Stop failed');
        }
      }

      await lifecycle.registerComponent(
        new StalledComponent(logger, { name: 'stalled-comp' }),
      );

      await lifecycle.startAllComponents();
      await lifecycle.stopAllComponents();

      const status = lifecycle.getComponentStatus('stalled-comp');

      expect(status).toBeDefined();
      if (!status) {
        throw new Error('Expected component status to be defined');
      }
      expect(status.state).toBe('stalled');
      expect(status.stallInfo).toBeDefined();
      if (!status.stallInfo) {
        throw new Error('Expected stall info to be defined');
      }
      expect(status.stallInfo.phase).toBe('graceful');
    });
  });

  describe('Full Three-Phase Flow', () => {
    test('should execute warning -> graceful -> stopped for successful shutdown', async () => {
      const lifecycle = new LifecycleManager({
        logger,
        shutdownWarningTimeoutMS: testMS(100),
      });
      const phases: string[] = [];

      class ThreePhaseComponent extends TestComponent {
        public onShutdownWarning() {
          phases.push('warning');
        }

        public stop() {
          phases.push('graceful');
        }
      }

      await lifecycle.registerComponent(
        new ThreePhaseComponent(logger, {
          name: 'three-phase',
        }),
      );

      await lifecycle.startAllComponents();
      const result = await lifecycle.stopAllComponents();

      expect(phases).toEqual(['warning', 'graceful']);
      expect(result.success).toBe(true);
    });

    test('should execute warning -> graceful(fail) -> force -> stopped', async () => {
      const lifecycle = new LifecycleManager({
        logger,
        shutdownWarningTimeoutMS: testMS(100),
      });
      const phases: string[] = [];

      class ThreePhaseComponent extends TestComponent {
        public onShutdownWarning() {
          phases.push('warning');
        }

        public stop() {
          phases.push('graceful');
          throw new Error('Graceful failed');
        }

        public onShutdownForce() {
          phases.push('force');
        }
      }

      await lifecycle.registerComponent(
        new ThreePhaseComponent(logger, {
          name: 'three-phase',
        }),
      );

      await lifecycle.startAllComponents();
      const result = await lifecycle.stopAllComponents();

      expect(phases).toEqual(['warning', 'graceful', 'force']);
      expect(result.success).toBe(true); // Force succeeded
    });

    test('should execute graceful(timeout) -> force for component without a warning method', async () => {
      const lifecycle = new LifecycleManager({ logger });
      const phases: string[] = [];

      class TwoPhaseComponent extends TestComponent {
        public async stop() {
          phases.push('graceful');
          await sleep(2000);
        }

        public onShutdownForce() {
          phases.push('force');
        }
      }

      await lifecycle.registerComponent(
        new TwoPhaseComponent(logger, {
          name: 'two-phase',
          shutdownGracefulTimeoutMS: 100,
        }),
      );

      await lifecycle.startAllComponents();
      const result = await lifecycle.stopAllComponents();

      expect(phases).toEqual(['graceful', 'force']);
      expect(result.success).toBe(true);
    });
  });

  describe('Abort Signals', () => {
    test('should abort the stop signal on graceful timeout', async () => {
      const lifecycle = new LifecycleManager({ logger });
      let wasAbortCalled = false;

      class AbortComponent extends TestComponent {
        public async stop(signal: AbortSignal) {
          signal.addEventListener('abort', () => {
            wasAbortCalled = true;
          });
          await sleep(2000);
        }

        public onShutdownForce() {
          // Prevent stall
        }
      }

      await lifecycle.registerComponent(
        new AbortComponent(logger, {
          name: 'abort-comp',
          shutdownGracefulTimeoutMS: 100,
        }),
      );

      await lifecycle.startAllComponents();
      await lifecycle.stopAllComponents();

      expect(wasAbortCalled).toBe(true);
    });

    test('should abort the force signal on force timeout', async () => {
      const lifecycle = new LifecycleManager({ logger });
      let wasAbortCalled = false;

      class AbortComponent extends TestComponent {
        public stop() {
          throw new Error('Stop failed');
        }

        public async onShutdownForce(signal: AbortSignal) {
          signal.addEventListener('abort', () => {
            wasAbortCalled = true;
          });
          await sleep(2000);
        }
      }

      await lifecycle.registerComponent(
        new AbortComponent(logger, {
          name: 'abort-comp',
          shutdownForceTimeoutMS: 100,
        }),
      );

      await lifecycle.startAllComponents();
      await lifecycle.stopAllComponents();

      expect(wasAbortCalled).toBe(true);
    });
  });
});

describe('LifecycleManager - Signal Integration', () => {
  let logger: Logger;
  let arraySink: ArraySink;

  beforeEach(() => {
    arraySink = new ArraySink();
    logger = new Logger({
      sinks: [arraySink],
      callProcessExit: false,
    });
  });

  describe('attachSignals() and detachSignals()', () => {
    test('should attach and detach signal handlers', () => {
      const lifecycle = new LifecycleManager({ logger });

      // Initially not attached
      expect(lifecycle.getSignalStatus().isAttached).toBe(false);

      // Attach signals
      lifecycle.attachSignals();
      expect(lifecycle.getSignalStatus().isAttached).toBe(true);
      expect(lifecycle.getSignalStatus().handlers.shutdown).toBe(true);

      // Detach signals
      lifecycle.detachSignals();
      expect(lifecycle.getSignalStatus().isAttached).toBe(false);
    });

    test('should be idempotent (multiple attach/detach calls are safe)', () => {
      const lifecycle = new LifecycleManager({ logger });

      lifecycle.attachSignals();
      lifecycle.attachSignals(); // Second call should be no-op
      expect(lifecycle.getSignalStatus().isAttached).toBe(true);

      lifecycle.detachSignals();
      lifecycle.detachSignals(); // Second call should be no-op
      expect(lifecycle.getSignalStatus().isAttached).toBe(false);
    });

    test('should emit lifecycle-manager:signals-attached event', (done) => {
      const lifecycle = new LifecycleManager({ logger });

      lifecycle.on('lifecycle-manager:signals-attached', () => {
        done();
      });

      lifecycle.attachSignals();
    });

    test('should emit lifecycle-manager:signals-detached event', (done) => {
      const lifecycle = new LifecycleManager({ logger });

      lifecycle.attachSignals();

      lifecycle.on('lifecycle-manager:signals-detached', () => {
        done();
      });

      lifecycle.detachSignals();
    });

    test('should only emit signals-detached once when called twice', async () => {
      const lifecycle = new LifecycleManager({ logger });
      let detachEvents = 0;

      lifecycle.attachSignals();
      lifecycle.on('lifecycle-manager:signals-detached', () => {
        detachEvents += 1;
      });

      lifecycle.detachSignals();
      lifecycle.detachSignals();

      await sleep(1);
      expect(detachEvents).toBe(1);
    });

    test('attachSignalsOnStart should attach after the first successful component start', async () => {
      const lifecycle = new LifecycleManager({
        logger,
        attachSignalsOnStart: true,
      });

      const gate = deferred();

      class DelayedStartComponent extends BaseComponent {
        public start() {
          return gate.promise;
        }

        public stop(): void {}
      }

      await lifecycle.registerComponent(
        new DelayedStartComponent(logger, {
          name: 'comp-a',
          startupTimeoutMS: testMS(100),
        }),
      );

      const startPromise = lifecycle.startAllComponents();

      try {
        expect(lifecycle.getSignalStatus().isAttached).toBe(false);

        await sleep(10);
        expect(lifecycle.getSignalStatus().isAttached).toBe(false);

        gate.resolve();
        await startPromise;
        expect(lifecycle.getSignalStatus().isAttached).toBe(true);
      } finally {
        gate.resolve();
        await startPromise;
        lifecycle.detachSignals();
      }
    });

    test('attachSignalsBeforeStartup should attach before bulk startup begins, even if startup later fails', async () => {
      const lifecycle = new LifecycleManager({
        logger,
        attachSignalsBeforeStartup: true,
      });

      await lifecycle.registerComponent(
        new FailingStartComponent(logger, 'comp-a', 'startup failed'),
      );

      const startPromise = lifecycle.startAllComponents();

      expect(lifecycle.getSignalStatus().isAttached).toBe(true);

      const result = await startPromise;

      expect(result.success).toBe(false);
      expect(result.code).toBe('required_component_failed');
      expect(lifecycle.getSignalStatus().isAttached).toBe(true);
    });

    test('attachSignalsBeforeStartup should detach after failed startup when detachSignalsOnStop is enabled and nothing is running', async () => {
      const lifecycle = new LifecycleManager({
        logger,
        attachSignalsBeforeStartup: true,
        detachSignalsOnStop: true,
      });

      await lifecycle.registerComponent(
        new FailingStartComponent(logger, 'comp-a', 'startup failed'),
      );

      const startPromise = lifecycle.startAllComponents();

      expect(lifecycle.getSignalStatus().isAttached).toBe(true);

      const result = await startPromise;

      expect(result.success).toBe(false);
      expect(lifecycle.getSignalStatus().isAttached).toBe(false);
    });

    test('attachSignalsOnStart should detach after startup-time unexpected stop and failed startup', async () => {
      const lifecycle = new LifecycleManager({
        logger,
        attachSignalsOnStart: true,
        detachSignalsOnStop: true,
      });

      class SelfStoppingComponent extends BaseComponent {
        public start(): void {
          const reportUnexpectedStop = this.getUnexpectedStopReporter();

          setTimeout(() => {
            reportUnexpectedStop(new Error('startup self-stop'));
          }, 10);
        }

        public stop(): void {}
      }

      class SlowFailingStartComponent extends BaseComponent {
        public async start(): Promise<void> {
          await sleep(50);
          throw new Error('startup failed');
        }

        public stop(): void {}
      }

      await lifecycle.registerComponent(
        new SelfStoppingComponent(logger, { name: 'self-stop' }),
      );
      await lifecycle.registerComponent(
        new SlowFailingStartComponent(logger, { name: 'slow-fail' }),
      );

      const result = await lifecycle.startAllComponents();

      expect(result.success).toBe(false);
      expect(result.code).toBe('required_component_failed');
      expect(lifecycle.getRunningComponentCount()).toBe(0);
      expect(lifecycle.getSignalStatus().isAttached).toBe(false);
    });

    test('should re-attach signals on restart when attachSignalsBeforeStartup, attachSignalsOnStart, and detachSignalsOnStop are enabled', async () => {
      const lifecycle = new LifecycleManager({
        logger,
        attachSignalsBeforeStartup: true,
        attachSignalsOnStart: true,
        detachSignalsOnStop: true,
      });

      await lifecycle.registerComponent(
        new TestComponent(logger, { name: 'comp1' }),
      );

      await lifecycle.startAllComponents();
      expect(lifecycle.getSignalStatus().isAttached).toBe(true);

      await lifecycle.stopAllComponents();
      expect(lifecycle.getSignalStatus().isAttached).toBe(false);

      await lifecycle.startAllComponents();
      expect(lifecycle.getSignalStatus().isAttached).toBe(true);
    });

    test('onShutdownRequested callback routes through handleShutdownRequest when triggered via ProcessSignalManager', async () => {
      const lifecycle = new LifecycleManager({ logger });
      await lifecycle.registerComponent(
        new TestComponent(logger, { name: 'comp' }),
      );
      await lifecycle.startAllComponents();

      lifecycle.attachSignals();

      const shutdownCompleted = new Promise<void>((resolve) => {
        lifecycle.on('lifecycle-manager:shutdown-completed', () => resolve());
      });

      // Invoke the onShutdownRequested callback directly through ProcessSignalManager's
      // test helper, which routes it through the closure registered in attachSignals().
      (lifecycle as any).state.processSignalManager.triggerShutdown(
        'SIGTERM',
        true,
      );

      await shutdownCompleted;

      expect(lifecycle.getSignalStatus().shutdownMethod).toBe('SIGTERM');
    });
  });

  describe('triggerReload() with default behavior', () => {
    test('should broadcast reload to all running components', async () => {
      const lifecycle = new LifecycleManager({ logger });
      const reloadedComponents: string[] = [];

      class ReloadableComponent extends TestComponent {
        public onReload() {
          reloadedComponents.push(this.getName());
        }
      }

      await lifecycle.registerComponent(
        new ReloadableComponent(logger, { name: 'comp1' }),
      );
      await lifecycle.registerComponent(
        new ReloadableComponent(logger, { name: 'comp2' }),
      );

      await lifecycle.startAllComponents();

      const result = await lifecycle.triggerReload();

      expect(result.signal).toBe('reload');
      expect(result.results).toHaveLength(2);
      expect(result.results[0].called).toBe(true);
      expect(result.results[0].error).toBeNull();
      expect(result.results[1].called).toBe(true);
      expect(result.results[1].error).toBeNull();
      expect(reloadedComponents).toEqual(['comp1', 'comp2']);
    });

    test('should only call onReload on running components', async () => {
      const lifecycle = new LifecycleManager({ logger });
      const reloadedComponents: string[] = [];

      class ReloadableComponent extends TestComponent {
        public onReload() {
          reloadedComponents.push(this.getName());
        }
      }

      await lifecycle.registerComponent(
        new ReloadableComponent(logger, { name: 'comp1' }),
      );
      await lifecycle.registerComponent(
        new ReloadableComponent(logger, { name: 'comp2' }),
      );

      // Only start comp1
      await lifecycle.startComponent('comp1');

      const result = await lifecycle.triggerReload();

      expect(result.results).toHaveLength(1);
      expect(result.results[0].name).toBe('comp1');
      expect(reloadedComponents).toEqual(['comp1']);
    });

    test('should skip components without onReload', async () => {
      const lifecycle = new LifecycleManager({ logger });

      class NoReloadComponent extends TestComponent {
        // No onReload method
      }

      await lifecycle.registerComponent(
        new NoReloadComponent(logger, { name: 'comp1' }),
      );

      await lifecycle.startAllComponents();

      const result = await lifecycle.triggerReload();

      expect(result.results).toHaveLength(1);
      expect(result.results[0].called).toBe(false);
      expect(result.results[0].error).toBeNull();
    });

    test('should continue on error and collect failures', async () => {
      const lifecycle = new LifecycleManager({ logger });

      class FailingReloadComponent extends TestComponent {
        public onReload() {
          if (this.getName() === 'comp2') {
            throw new Error('Reload failed');
          }
        }
      }

      await lifecycle.registerComponent(
        new FailingReloadComponent(logger, { name: 'comp1' }),
      );
      await lifecycle.registerComponent(
        new FailingReloadComponent(logger, { name: 'comp2' }),
      );
      await lifecycle.registerComponent(
        new FailingReloadComponent(logger, { name: 'comp3' }),
      );

      await lifecycle.startAllComponents();

      const result = await lifecycle.triggerReload();

      expect(result.results).toHaveLength(3);
      expect(result.results[0].called).toBe(true);
      expect(result.results[0].error).toBeNull();
      expect(result.results[1].called).toBe(true);
      expect(result.results[1].error).toBeInstanceOf(Error);
      expect(result.results[2].called).toBe(true);
      expect(result.results[2].error).toBeNull();
    });

    test('should timeout onReload when it takes too long', async () => {
      const lifecycle = new LifecycleManager({ logger });

      class SlowReloadComponent extends TestComponent {
        // Never ends, so it cannot finish before the limit is set.
        public onReload() {
          return new Promise<void>(() => {});
        }
      }

      await lifecycle.registerComponent(
        new SlowReloadComponent(logger, {
          name: 'comp1',
          signalTimeoutMS: 10,
        }),
      );

      await lifecycle.startAllComponents();

      const result = await lifecycle.triggerReload();

      expect(result.results).toHaveLength(1);
      expect(result.results[0].called).toBe(true);
      expect(result.results[0].error).toBeNull();
      expect(result.results[0].timedOut).toBe(true);
      expect(result.results[0].code).toBe('timeout');
      expect(result.timedOut).toBe(true);
      expect(result.code).toBe('timeout');
    });

    test('should emit component events for reload', async () => {
      const lifecycle = new LifecycleManager({ logger });
      const events: string[] = [];

      lifecycle.on('component:reload-started', (data) => {
        const { name } = data as { name: string };
        events.push(`started:${name}`);
      });
      lifecycle.on('component:reload-completed', (data) => {
        const { name } = data as { name: string };
        events.push(`completed:${name}`);
      });

      class ReloadableComponent extends TestComponent {
        public onReload() {
          // Success
        }
      }

      await lifecycle.registerComponent(
        new ReloadableComponent(logger, { name: 'comp1' }),
      );

      await lifecycle.startAllComponents();
      await lifecycle.triggerReload();

      expect(events).toEqual(['started:comp1', 'completed:comp1']);
    });

    test('should emit component:reload-failed on error', async () => {
      const lifecycle = new LifecycleManager({ logger });
      let failedEvent: { name: string; error: Error } | null = null;

      lifecycle.on('component:reload-failed', (data) => {
        const eventData = data as { name: string; error: Error };
        failedEvent = eventData;
      });

      class FailingReloadComponent extends TestComponent {
        public onReload() {
          throw new Error('Reload error');
        }
      }

      await lifecycle.registerComponent(
        new FailingReloadComponent(logger, { name: 'comp1' }),
      );

      await lifecycle.startAllComponents();
      await lifecycle.triggerReload();

      expect(failedEvent).not.toBeNull();
      const ensuredFailedEvent =
        failedEvent ??
        (() => {
          throw new Error('Expected reload-failed event data.');
        })();

      expect((ensuredFailedEvent as { name: string }).name).toBe('comp1');
      expect((ensuredFailedEvent as { error: Error }).error.message).toBe(
        'Reload error',
      );
    });
  });

  describe('triggerReload() with custom callback', () => {
    test('should call custom callback instead of broadcasting', async () => {
      let wasCustomCallbackCalled = false;
      let wasBroadcastFnProvided = false;

      const lifecycle = new LifecycleManager({
        logger,
        onReloadRequested: (broadcastReload) => {
          wasCustomCallbackCalled = true;
          wasBroadcastFnProvided = typeof broadcastReload === 'function';
        },
      });

      class ReloadableComponent extends TestComponent {
        public onReload() {
          throw new Error('Should not be called');
        }
      }

      await lifecycle.registerComponent(
        new ReloadableComponent(logger, { name: 'comp1' }),
      );

      await lifecycle.startAllComponents();
      const result = await lifecycle.triggerReload();

      expect(wasCustomCallbackCalled).toBe(true);
      expect(wasBroadcastFnProvided).toBe(true);
      expect(result.results).toHaveLength(0); // Custom callback, no broadcast
    });

    test('should allow custom callback to call broadcastReload', async () => {
      const reloadedComponents: string[] = [];

      const lifecycle = new LifecycleManager({
        logger,
        onReloadRequested: async (broadcastReload) => {
          // Do custom logic then broadcast
          await broadcastReload();
        },
      });

      class ReloadableComponent extends TestComponent {
        public onReload() {
          reloadedComponents.push(this.getName());
        }
      }

      await lifecycle.registerComponent(
        new ReloadableComponent(logger, { name: 'comp1' }),
      );

      await lifecycle.startAllComponents();
      await lifecycle.triggerReload();

      // Callback was called but it invoked broadcast, so components reloaded
      expect(reloadedComponents).toEqual(['comp1']);
    });
  });

  describe('triggerInfo() and triggerDebug()', () => {
    test('should emit signal events', async () => {
      const lifecycle = new LifecycleManager({ logger });
      const events: string[] = [];

      lifecycle.on('signal:info', () => {
        events.push('info');
      });
      lifecycle.on('signal:debug', () => {
        events.push('debug');
      });

      await lifecycle.triggerInfo();
      await lifecycle.triggerDebug();

      expect(events).toEqual(['info', 'debug']);
    });

    test('should call custom info callback instead of broadcasting', async () => {
      let wasCustomCallbackCalled = false;
      let wasBroadcastFnProvided = false;

      const lifecycle = new LifecycleManager({
        logger,
        onInfoRequested: (broadcastInfo) => {
          wasCustomCallbackCalled = true;
          wasBroadcastFnProvided = typeof broadcastInfo === 'function';
        },
      });

      class InfoComponent extends TestComponent {
        public onInfo() {
          throw new Error('Should not be called');
        }
      }

      await lifecycle.registerComponent(
        new InfoComponent(logger, { name: 'comp1' }),
      );

      await lifecycle.startAllComponents();
      const result = await lifecycle.triggerInfo();

      expect(wasCustomCallbackCalled).toBe(true);
      expect(wasBroadcastFnProvided).toBe(true);
      expect(result.results).toHaveLength(0); // Custom callback, no broadcast
    });

    test('should allow custom info callback to call broadcastInfo', async () => {
      const notifiedComponents: string[] = [];

      const lifecycle = new LifecycleManager({
        logger,
        onInfoRequested: async (broadcastInfo) => {
          // Do custom logic then broadcast
          await broadcastInfo();
        },
      });

      class InfoComponent extends TestComponent {
        public onInfo() {
          notifiedComponents.push(this.getName());
        }
      }

      await lifecycle.registerComponent(
        new InfoComponent(logger, { name: 'comp1' }),
      );

      await lifecycle.startAllComponents();
      await lifecycle.triggerInfo();

      // Callback was called but it invoked broadcast, so components notified
      expect(notifiedComponents).toEqual(['comp1']);
    });

    test('should timeout onInfo when it takes too long', async () => {
      const lifecycle = new LifecycleManager({ logger });

      class SlowInfoComponent extends TestComponent {
        // Never ends, so it cannot finish before the limit is set.
        public onInfo() {
          return new Promise<void>(() => {});
        }
      }

      await lifecycle.registerComponent(
        new SlowInfoComponent(logger, {
          name: 'comp1',
          signalTimeoutMS: 10,
        }),
      );

      await lifecycle.startAllComponents();

      const result = await lifecycle.triggerInfo();

      expect(result.results).toHaveLength(1);
      expect(result.results[0].called).toBe(true);
      expect(result.results[0].error).toBeNull();
      expect(result.results[0].timedOut).toBe(true);
      expect(result.results[0].code).toBe('timeout');
      expect(result.timedOut).toBe(true);
      expect(result.code).toBe('timeout');
    });

    test('should call custom debug callback instead of broadcasting', async () => {
      let wasCustomCallbackCalled = false;
      let wasBroadcastFnProvided = false;

      const lifecycle = new LifecycleManager({
        logger,
        onDebugRequested: (broadcastDebug) => {
          wasCustomCallbackCalled = true;
          wasBroadcastFnProvided = typeof broadcastDebug === 'function';
        },
      });

      class DebugComponent extends TestComponent {
        public onDebug() {
          throw new Error('Should not be called');
        }
      }

      await lifecycle.registerComponent(
        new DebugComponent(logger, { name: 'comp1' }),
      );

      await lifecycle.startAllComponents();
      const result = await lifecycle.triggerDebug();

      expect(wasCustomCallbackCalled).toBe(true);
      expect(wasBroadcastFnProvided).toBe(true);
      expect(result.results).toHaveLength(0); // Custom callback, no broadcast
    });

    test('should allow custom debug callback to call broadcastDebug', async () => {
      const notifiedComponents: string[] = [];

      const lifecycle = new LifecycleManager({
        logger,
        onDebugRequested: async (broadcastDebug) => {
          // Do custom logic then broadcast
          await broadcastDebug();
        },
      });

      class DebugComponent extends TestComponent {
        public onDebug() {
          notifiedComponents.push(this.getName());
        }
      }

      await lifecycle.registerComponent(
        new DebugComponent(logger, { name: 'comp1' }),
      );

      await lifecycle.startAllComponents();
      await lifecycle.triggerDebug();

      // Callback was called but it invoked broadcast, so components notified
      expect(notifiedComponents).toEqual(['comp1']);
    });

    test('should timeout onDebug when it takes too long', async () => {
      const lifecycle = new LifecycleManager({ logger });

      class SlowDebugComponent extends TestComponent {
        // Never ends, so it cannot finish before the limit is set.
        public onDebug() {
          return new Promise<void>(() => {});
        }
      }

      await lifecycle.registerComponent(
        new SlowDebugComponent(logger, {
          name: 'comp1',
          signalTimeoutMS: 10,
        }),
      );

      await lifecycle.startAllComponents();

      const result = await lifecycle.triggerDebug();

      expect(result.results).toHaveLength(1);
      expect(result.results[0].called).toBe(true);
      expect(result.results[0].error).toBeNull();
      expect(result.results[0].timedOut).toBe(true);
      expect(result.results[0].code).toBe('timeout');
      expect(result.timedOut).toBe(true);
      expect(result.code).toBe('timeout');
    });

    test('should broadcast to components if no info handler configured', async () => {
      const lifecycle = new LifecycleManager({ logger });
      const notifiedComponents: string[] = [];

      class InfoComponent extends TestComponent {
        public onInfo() {
          notifiedComponents.push(this.getName());
        }
      }

      await lifecycle.registerComponent(
        new InfoComponent(logger, { name: 'comp1' }),
      );

      await lifecycle.startAllComponents();
      const result = await lifecycle.triggerInfo();

      expect(result.signal).toBe('info');
      expect(result.results).toHaveLength(1);
      expect(notifiedComponents).toEqual(['comp1']);
    });

    test('should broadcast to components if no debug handler configured', async () => {
      const lifecycle = new LifecycleManager({ logger });
      const notifiedComponents: string[] = [];

      class DebugComponent extends TestComponent {
        public onDebug() {
          notifiedComponents.push(this.getName());
        }
      }

      await lifecycle.registerComponent(
        new DebugComponent(logger, { name: 'comp1' }),
      );

      await lifecycle.startAllComponents();
      const result = await lifecycle.triggerDebug();

      expect(result.signal).toBe('debug');
      expect(result.results).toHaveLength(1);
      // Warning should be logged (verified by manual inspection)
    });

    test('should capture error when onInfo throws', async () => {
      const lifecycle = new LifecycleManager({ logger });

      class ThrowingInfoComponent extends TestComponent {
        public onInfo(): void {
          throw new Error('info handler exploded');
        }
      }

      await lifecycle.registerComponent(
        new ThrowingInfoComponent(logger, { name: 'comp1' }),
      );

      await lifecycle.startAllComponents();
      const result = await lifecycle.triggerInfo();

      expect(result.results).toHaveLength(1);
      expect(result.results[0].called).toBe(true);
      expect(result.results[0].error?.message).toBe('info handler exploded');
      expect(result.results[0].code).toBe('error');
      expect(result.code).toBe('error');
    });
  });

  describe('Signal handling during startup', () => {
    test('should only reload already-started components during startup', async () => {
      const lifecycle = new LifecycleManager({ logger });
      const reloadedComponents: string[] = [];
      let wasReloadAttempted = false;

      class SlowStartComponent extends TestComponent {
        public async start() {
          // Simulate slow startup
          await sleep(100);
        }

        public onReload() {
          reloadedComponents.push(this.getName());
        }
      }

      class FastStartComponent extends TestComponent {
        public start(): void {
          // Fast startup
          wasReloadAttempted = true;
        }

        public onReload() {
          reloadedComponents.push(this.getName());
        }
      }

      await lifecycle.registerComponent(
        new FastStartComponent(logger, { name: 'fast' }),
      );
      await lifecycle.registerComponent(
        new SlowStartComponent(logger, { name: 'slow' }),
      );

      // Start startup, don't wait
      const startPromise = lifecycle.startAllComponents();

      // Trigger reload while startup is in progress
      await sleep(20);
      await lifecycle.triggerReload();

      // Wait for startup to complete
      await startPromise;

      // Fast component should have reloaded (it was already running)
      // Slow component was still starting, so it shouldn't have reloaded
      expect(wasReloadAttempted).toBe(true);
      expect(reloadedComponents).toContain('fast');
    });
  });

  describe('signal:shutdown', () => {
    test('should include whether shutdown was already in progress for each shutdown request', async () => {
      const lifecycle = new LifecycleManager({
        logger,
        repeatedShutdownRequestPolicy: {
          forceAfterCount: 3,
          withinMS: testMS(100),
          onForceShutdown: () => {},
        },
      });
      const shutdownSignals: Array<{
        method: string;
        isAlreadyShuttingDown: boolean;
      }> = [];

      lifecycle.on(
        'signal:shutdown',
        (data: LifecycleManagerEventMap['signal:shutdown']) => {
          shutdownSignals.push({
            method: data.method,
            isAlreadyShuttingDown: data.isAlreadyShuttingDown,
          });
        },
      );

      // Stops only once every request has been made, however slow the runner is.
      const component = new SlowStopComponent(logger, 'slow-stop');
      const finishStop = holdStop(component);
      await lifecycle.registerComponent(component);
      await lifecycle.startAllComponents();

      const shutdownCompleted = new Promise<void>((resolve) => {
        lifecycle.on('lifecycle-manager:shutdown-completed', () => {
          resolve();
        });
      });

      coreOf(lifecycle).shutdownEscalation.handleShutdownRequest('SIGINT');
      await sleep(testMS(10));
      coreOf(lifecycle).shutdownEscalation.handleShutdownRequest('SIGTERM');
      await sleep(testMS(10));
      coreOf(lifecycle).shutdownEscalation.handleShutdownRequest('SIGTERM');
      finishStop();

      await shutdownCompleted;

      expect(shutdownSignals).toEqual([
        { method: 'SIGINT', isAlreadyShuttingDown: false },
        { method: 'SIGTERM', isAlreadyShuttingDown: true },
        { method: 'SIGTERM', isAlreadyShuttingDown: true },
      ]);
    });

    test('should mark post-failure armed shutdown requests as fresh retries', async () => {
      const lifecycle = new LifecycleManager({
        logger,
        repeatedShutdownRequestPolicy: {
          forceAfterCount: 3,
          withinMS: testMS(100),
          armedAfterFailureMS: testMS(250),
          onForceShutdown: () => {},
        },
      });
      const shutdownSignals: Array<{
        method: string;
        isAlreadyShuttingDown: boolean;
      }> = [];

      lifecycle.on(
        'signal:shutdown',
        (data: LifecycleManagerEventMap['signal:shutdown']) => {
          shutdownSignals.push({
            method: data.method,
            isAlreadyShuttingDown: data.isAlreadyShuttingDown,
          });
        },
      );

      await lifecycle.registerComponent(
        new FailingStopComponent(logger, 'failing-stop', 'Stop failed fast'),
      );
      await lifecycle.startAllComponents();

      const failedShutdown = await lifecycle.stopAllComponents();
      expect(failedShutdown.success).toBe(false);
      expect(coreOf(lifecycle).shutdownPass.isShuttingDown).toBe(false);

      coreOf(lifecycle).shutdownEscalation.handleShutdownRequest('SIGTERM');

      expect(shutdownSignals.at(-1)).toEqual({
        method: 'SIGTERM',
        isAlreadyShuttingDown: false,
      });
    });
  });

  describe('getSignalStatus()', () => {
    test('should return correct status when not attached', () => {
      const lifecycle = new LifecycleManager({ logger });

      const status = lifecycle.getSignalStatus();

      expect(status.isAttached).toBe(false);
      expect(status.handlers.shutdown).toBe(false);
      expect(status.handlers.reload).toBe(false);
      expect(status.handlers.info).toBe(false);
      expect(status.handlers.debug).toBe(false);
      expect(status.listeningFor.shutdownSignals).toBe(false);
      expect(status.listeningFor.reloadSignal).toBe(false);
      expect(status.listeningFor.infoSignal).toBe(false);
      expect(status.listeningFor.debugSignal).toBe(false);
    });

    test('should return correct status when attached', () => {
      const lifecycle = new LifecycleManager({ logger });

      lifecycle.attachSignals();
      const status = lifecycle.getSignalStatus();

      expect(status.isAttached).toBe(true);
      expect(status.handlers.shutdown).toBe(true);
      expect(status.listeningFor.shutdownSignals).toBe(true);
    });

    test('should reflect custom handlers in status', () => {
      const lifecycle = new LifecycleManager({
        logger,
        onReloadRequested: () => {},
        onInfoRequested: () => {},
        onDebugRequested: () => {},
      });

      lifecycle.attachSignals();
      const status = lifecycle.getSignalStatus();

      expect(status.handlers.reload).toBe(true);
      expect(status.handlers.info).toBe(true);
      expect(status.handlers.debug).toBe(true);
    });

    test('should track shutdownMethod in status', async () => {
      const lifecycle = new LifecycleManager({ logger });

      // Initially null
      expect(lifecycle.getSignalStatus().shutdownMethod).toBeNull();

      // Start components
      await lifecycle.registerComponent(
        new TestComponent(logger, { name: 'comp1' }),
      );
      await lifecycle.startAllComponents();

      // Manual shutdown (default method is 'manual')
      await lifecycle.stopAllComponents();
      expect(lifecycle.getSignalStatus().shutdownMethod).toBe('manual');

      // Start again - should clear shutdownMethod
      await lifecycle.startAllComponents();
      expect(lifecycle.getSignalStatus().shutdownMethod).toBeNull();

      // Shutdown with specific method (simulating signal)
      let shutdownCompletedPayload: any;
      const shutdownCompleted = new Promise<void>((resolve) => {
        lifecycle.on('lifecycle-manager:shutdown-completed', (data) => {
          shutdownCompletedPayload = data;
          resolve();
        });
      });
      coreOf(lifecycle).shutdownEscalation.handleShutdownRequest('SIGTERM');
      await shutdownCompleted;
      expect(lifecycle.getSignalStatus().shutdownMethod).toBe('SIGTERM');
      expect(shutdownCompletedPayload?.method).toBe('SIGTERM');
      expect(shutdownCompletedPayload?.success).toBe(true);

      // Start again - should clear
      await lifecycle.startAllComponents();
      expect(lifecycle.getSignalStatus().shutdownMethod).toBeNull();
    });
  });

  describe('getShutdownEscalationStatus()', () => {
    test('should report unconfigured escalation status by default', () => {
      const lifecycle = new LifecycleManager({ logger });

      expect(lifecycle.getShutdownEscalationStatus()).toEqual({
        configured: false,
        isShuttingDown: false,
        isArmed: false,
        forceAfterCount: null,
        withinMS: null,
        armedAfterFailureMS: null,
        armedAfterFailureMSSource: null,
        requestCount: 0,
        firstMethod: null,
        latestMethod: null,
        firstRequestAt: null,
        latestRequestAt: null,
        repeatedWindowStartedAt: null,
        armedUntil: null,
        hasTriggeredForceShutdown: false,
      });
    });

    test('should report the effective armedAfterFailureMS and mark it as derived when using the default', () => {
      const lifecycle = new LifecycleManager({
        logger,
        repeatedShutdownRequestPolicy: {
          forceAfterCount: 4,
          withinMS: 150,
          onForceShutdown: () => {},
        },
      });

      expect(lifecycle.getShutdownEscalationStatus()).toMatchObject({
        configured: true,
        forceAfterCount: 4,
        withinMS: 150,
        armedAfterFailureMS: 600,
        armedAfterFailureMSSource: 'derived',
        countManualRetriesTowardEscalation: false,
      });
    });

    test('should retain count fallback and default repeated shutdown durations', () => {
      const lifecycle = new LifecycleManager({
        logger,
        repeatedShutdownRequestPolicy: {
          forceAfterCount: NaN,
          withinMS: undefined,
          armedAfterFailureMS: undefined,
          onForceShutdown: () => {},
        },
      });

      expect(lifecycle.getShutdownEscalationStatus()).toMatchObject({
        configured: true,
        forceAfterCount: 3,
        withinMS: 2000,
        armedAfterFailureMS: 6000,
        armedAfterFailureMSSource: 'derived',
        countManualRetriesTowardEscalation: false,
      });
    });

    test('should return an empty disabled snapshot even after a failed signal shutdown', async () => {
      const lifecycle = new LifecycleManager({ logger });

      await lifecycle.registerComponent(
        new FailingStopComponent(
          logger,
          'failing-stop',
          'Disabled escalation status should stay empty',
        ),
      );
      await lifecycle.startAllComponents();

      coreOf(lifecycle).shutdownEscalation.handleShutdownRequest('SIGTERM');
      await sleep(testMS(10));

      expect(lifecycle.getShutdownEscalationStatus()).toEqual({
        configured: false,
        isShuttingDown: false,
        isArmed: false,
        forceAfterCount: null,
        withinMS: null,
        armedAfterFailureMS: null,
        armedAfterFailureMSSource: null,
        requestCount: 0,
        firstMethod: null,
        latestMethod: null,
        firstRequestAt: null,
        latestRequestAt: null,
        repeatedWindowStartedAt: null,
        armedUntil: null,
        hasTriggeredForceShutdown: false,
      });
    });

    test('should report armed escalation state after unsuccessful shutdown', async () => {
      const lifecycle = new LifecycleManager({
        logger,
        repeatedShutdownRequestPolicy: {
          forceAfterCount: 3,
          withinMS: testMS(100),
          armedAfterFailureMS: testMS(250),
          onForceShutdown: () => {},
        },
      });

      await lifecycle.registerComponent(
        new FailingStopComponent(
          logger,
          'failing-stop',
          'Escalation status failed',
        ),
      );
      await lifecycle.startAllComponents();

      const shutdownResult = await lifecycle.stopAllComponents();
      expect(shutdownResult.success).toBe(false);

      const status = lifecycle.getShutdownEscalationStatus();
      expect(status.configured).toBe(true);
      expect(status.isShuttingDown).toBe(false);
      expect(status.isArmed).toBe(true);
      expect(status.forceAfterCount).toBe(3);
      expect(status.withinMS).toBe(testMS(100));
      expect(status.armedAfterFailureMS).toBe(testMS(250));
      expect(status.armedAfterFailureMSSource).toBe('explicit');
      expect(status.requestCount).toBe(0);
      expect(status.firstMethod).toBe('manual');
      expect(status.latestMethod).toBe('manual');
      expect(typeof status.firstRequestAt).toBe('number');
      expect(typeof status.latestRequestAt).toBe('number');
      expect(status.repeatedWindowStartedAt).toBeNull();
      expect(typeof status.armedUntil).toBe('number');
      expect(status.hasTriggeredForceShutdown).toBe(false);
    });

    test.each([false, true])(
      'caps the %s derived post-failure window to the actual timer delay',
      async (isDerived) => {
        const maxTimerMS = 2_147_483_647;
        const lifecycle = new LifecycleManager({
          logger,
          repeatedShutdownRequestPolicy: {
            forceAfterCount: 3,
            withinMS: isDerived ? Number.MAX_VALUE : 100,
            ...(isDerived ? {} : { armedAfterFailureMS: Number.MAX_VALUE }),
            onForceShutdown: () => {},
          },
        });
        await lifecycle.registerComponent(
          new FailingStopComponent(logger, 'failing-stop', 'stop failed'),
        );
        await lifecycle.startAllComponents();
        const timerSpy = spyOn(globalThis, 'setTimeout');
        const before = Date.now();
        try {
          await lifecycle.stopAllComponents();
          expect(
            timerSpy.mock.calls.some((call) => call[1] === maxTimerMS),
          ).toBe(true);
        } finally {
          timerSpy.mockRestore();
        }
        const after = Date.now();
        const status = lifecycle.getShutdownEscalationStatus();
        expect(status.isArmed).toBe(true);
        expect(status.armedAfterFailureMS).toBe(maxTimerMS);
        expect(status.armedUntil).toBeGreaterThanOrEqual(before + maxTimerMS);
        expect(status.armedUntil).toBeLessThanOrEqual(after + maxTimerMS);
        // Inspect and clear the long-lived timer without waiting 24 days.
        const escalation = coreOf(lifecycle).shutdownEscalation;
        expect(
          (
            escalation as unknown as {
              repeatedShutdownExpiryTimer: ReturnType<typeof setTimeout>;
            }
          ).repeatedShutdownExpiryTimer,
        ).toBeDefined();
        escalation.resetRepeatedShutdownRequestState();
      },
    );

    test('should not report armed escalation after the armed window has expired', async () => {
      const lifecycle = new LifecycleManager({
        logger,
        repeatedShutdownRequestPolicy: {
          forceAfterCount: 3,
          withinMS: testMS(20),
          armedAfterFailureMS: testMS(40),
          onForceShutdown: () => {},
        },
      });

      await lifecycle.registerComponent(
        new FailingStopComponent(
          logger,
          'failing-stop',
          'Escalation status expiry failed',
        ),
      );
      await lifecycle.startAllComponents();

      const shutdownResult = await lifecycle.stopAllComponents();
      expect(shutdownResult.success).toBe(false);
      expect(lifecycle.getShutdownEscalationStatus().isArmed).toBe(true);

      await sleep(testMS(60));

      const status = lifecycle.getShutdownEscalationStatus();
      expect(status.isArmed).toBe(false);
      expect(status.armedUntil).toBeNull();
      expect(status.firstMethod).toBeNull();
      expect(status.latestMethod).toBeNull();
    });

    test('should expire stale armed escalation state even before the timer callback fires', async () => {
      let expiredEventPayload: any = null;
      const lifecycle = new LifecycleManager({
        logger,
        repeatedShutdownRequestPolicy: {
          forceAfterCount: 3,
          withinMS: testMS(100),
          armedAfterFailureMS: testMS(400),
          onForceShutdown: () => {},
        },
      });

      lifecycle.on(
        'lifecycle-manager:shutdown-escalation-expired',
        (data: any) => {
          expiredEventPayload = data;
        },
      );

      await lifecycle.registerComponent(
        new FailingStopComponent(
          logger,
          'failing-stop',
          'Stale status expiry failed',
        ),
      );
      await lifecycle.startAllComponents();

      const failedShutdown = await lifecycle.stopAllComponents();
      expect(failedShutdown.success).toBe(false);

      const repeatedState = (lifecycle as any).state
        .repeatedShutdownRequestState;
      repeatedState.remainsArmedUntil = Date.now() - 1;

      const status = lifecycle.getShutdownEscalationStatus();
      expect(status.isArmed).toBe(false);
      expect(status.armedUntil).toBeNull();
      expect(status.firstMethod).toBeNull();
      expect(status.latestMethod).toBeNull();
      expect(expiredEventPayload).not.toBeNull();
      expect(expiredEventPayload).toMatchObject({
        firstMethod: 'manual',
        latestMethod: 'manual',
        requestCount: 0,
      });
    });
  });

  describe('repeatedShutdownRequestPolicy', () => {
    test('should invoke onForceShutdown when post-start escalation requests reach the threshold within the escalation window', async () => {
      const forceShutdownCalls: Array<{
        requestCount: number;
        firstMethod: string;
        latestMethod: string;
        isShuttingDown: boolean;
        wasArmedAfterFailure: boolean;
      }> = [];
      let forcedEventCount = 0;
      const eventOrder: string[] = [];

      const lifecycle = new LifecycleManager({
        logger,
        repeatedShutdownRequestPolicy: {
          forceAfterCount: 3,
          withinMS: testMS(100),
          onForceShutdown: (context) => {
            eventOrder.push('callback');
            forceShutdownCalls.push({
              requestCount: context.requestCount,
              firstMethod: context.firstMethod,
              latestMethod: context.latestMethod,
              isShuttingDown: context.isShuttingDown,
              wasArmedAfterFailure: context.wasArmedAfterFailure,
            });
          },
        },
      });
      lifecycle.on('lifecycle-manager:shutdown-escalation-forced', () => {
        forcedEventCount++;
        eventOrder.push('event');
      });

      const component = new SlowStopComponent(logger, 'slow-stop');
      const finishStop = holdStop(component);
      await lifecycle.registerComponent(component);
      await lifecycle.startAllComponents();

      const shutdownCompleted = new Promise<void>((resolve) => {
        lifecycle.on('lifecycle-manager:shutdown-completed', () => {
          resolve();
        });
      });

      coreOf(lifecycle).shutdownEscalation.handleShutdownRequest('SIGINT');
      await sleep(testMS(10));
      coreOf(lifecycle).shutdownEscalation.handleShutdownRequest('SIGTERM');
      await sleep(testMS(5));
      coreOf(lifecycle).shutdownEscalation.handleShutdownRequest('SIGTERM');
      await sleep(testMS(5));
      coreOf(lifecycle).shutdownEscalation.handleShutdownRequest('SIGTERM');

      finishStop();
      await shutdownCompleted;

      expect(forceShutdownCalls).toHaveLength(1);
      expect(forcedEventCount).toBe(1);
      expect(forceShutdownCalls[0]).toEqual({
        requestCount: 3,
        firstMethod: 'SIGINT',
        latestMethod: 'SIGTERM',
        isShuttingDown: true,
        wasArmedAfterFailure: false,
      });
      expect(eventOrder).toEqual(['callback', 'event']);

      expect(
        arraySink.logs.some(
          (log) =>
            log.message ===
            'Shutdown already in progress, tracking repeated signal',
        ),
      ).toBe(true);
      expect(
        arraySink.logs.some(
          (log) =>
            log.message ===
            'Repeated shutdown request threshold reached, invoking force shutdown handler',
        ),
      ).toBe(true);
    });

    test('should fall back to default threshold with omitted durations', async () => {
      const forceShutdownCalls: Array<{
        requestCount: number;
        firstMethod: string;
        latestMethod: string;
      }> = [];
      const lifecycle = new LifecycleManager({
        logger,
        repeatedShutdownRequestPolicy: {
          forceAfterCount: NaN,
          withinMS: undefined,
          armedAfterFailureMS: undefined,
          onForceShutdown: (context) => {
            forceShutdownCalls.push({
              requestCount: context.requestCount,
              firstMethod: context.firstMethod,
              latestMethod: context.latestMethod,
            });
          },
        },
      });

      expect(lifecycle.getShutdownEscalationStatus()).toMatchObject({
        forceAfterCount: 3,
        withinMS: 2000,
        armedAfterFailureMS: 6000,
      });

      // This tests policy normalization, not timer scheduling. A 100ms stop and
      // 10ms sleeps raced on loaded macOS runners: shutdown could finish before
      // the third repeated request. Hold cleanup explicitly and advance only the
      // policy clock, so real scheduler delays cannot change which cycle we test.
      const stopEntered = Promise.withResolvers<void>();
      const releaseStop = Promise.withResolvers<void>();
      class GatedStop extends BaseComponent {
        // Bypass the constructor's minimum: this test owns completion explicitly.
        public override readonly shutdownGracefulTimeoutMS = 0;
        public start(): void {}
        public stop(): Promise<void> {
          stopEntered.resolve();
          return releaseStop.promise;
        }
      }
      await lifecycle.registerComponent(
        new GatedStop(logger, { name: 'gated-stop' }),
      );
      await lifecycle.startAllComponents();

      const shutdownCompleted = new Promise<void>((resolve) => {
        lifecycle.on('lifecycle-manager:shutdown-completed', () => {
          resolve();
        });
      });
      coreOf(lifecycle).shutdownEscalation.handleShutdownRequest('SIGINT');
      await stopEntered.promise;

      // Do not install a global clock mock until stop() has actually begun.
      let currentTime = Date.now();
      const clock = spyOn(Date, 'now').mockImplementation(() => currentTime);
      try {
        currentTime += 10;
        coreOf(lifecycle).shutdownEscalation.handleShutdownRequest('SIGTERM');
        expect(forceShutdownCalls).toEqual([]);

        currentTime += 10;
        coreOf(lifecycle).shutdownEscalation.handleShutdownRequest('SIGTERM');
        expect(forceShutdownCalls).toEqual([]);

        currentTime += 10;
        coreOf(lifecycle).shutdownEscalation.handleShutdownRequest('SIGTERM');
        expect(forceShutdownCalls).toEqual([
          {
            requestCount: 3,
            firstMethod: 'SIGINT',
            latestMethod: 'SIGTERM',
          },
        ]);
      } finally {
        releaseStop.resolve();
        clock.mockRestore();
        await shutdownCompleted;
      }
    });

    test('should restart only the post-start escalation window when repeated requests are too far apart', async () => {
      const forceShutdownCalls: Array<{
        requestCount: number;
        firstMethod: string;
        latestMethod: string;
      }> = [];
      const lifecycle = new LifecycleManager({
        logger,
        repeatedShutdownRequestPolicy: {
          forceAfterCount: 3,
          withinMS: 200,
          onForceShutdown: (context) => {
            forceShutdownCalls.push({
              requestCount: context.requestCount,
              firstMethod: context.firstMethod,
              latestMethod: context.latestMethod,
            });
          },
        },
      });

      const component = new SlowStopComponent(logger, 'slow-stop');
      const finishStop = holdStop(component);
      await lifecycle.registerComponent(component);
      await lifecycle.startAllComponents();

      const shutdownCompleted = new Promise<void>((resolve) => {
        lifecycle.on('lifecycle-manager:shutdown-completed', () => {
          resolve();
        });
      });

      // Only the policy's clock moves, so a slow runner cannot stretch the gaps.
      let currentTime = Date.now();
      const clock = spyOn(Date, 'now').mockImplementation(() => currentTime);
      try {
        coreOf(lifecycle).shutdownEscalation.handleShutdownRequest('SIGINT');
        currentTime += 400;
        coreOf(lifecycle).shutdownEscalation.handleShutdownRequest('SIGTERM');
        currentTime += 400;
        coreOf(lifecycle).shutdownEscalation.handleShutdownRequest('SIGTERM');
        currentTime += 50;
        coreOf(lifecycle).shutdownEscalation.handleShutdownRequest('SIGTERM');
        // Three requests by now, but the window restarted at the second of them.
        expect(forceShutdownCalls).toEqual([]);
        currentTime += 50;
        coreOf(lifecycle).shutdownEscalation.handleShutdownRequest('SIGTERM');
      } finally {
        clock.mockRestore();
        finishStop();
      }

      await shutdownCompleted;

      expect(forceShutdownCalls).toHaveLength(1);
      expect(forceShutdownCalls[0]).toEqual({
        requestCount: 3,
        firstMethod: 'SIGINT',
        latestMethod: 'SIGTERM',
      });
    });

    test('should keep the same escalation window when a repeated request arrives exactly at withinMS', async () => {
      const originalNow = Date.now;
      let currentTime = 1000;
      const forceShutdownCalls: Array<{
        requestCount: number;
        firstMethod: string;
        latestMethod: string;
      }> = [];

      try {
        Date.now = mock(() => currentTime);

        const lifecycle = new LifecycleManager({
          logger,
          repeatedShutdownRequestPolicy: {
            forceAfterCount: 2,
            withinMS: 100,
            onForceShutdown: (context) => {
              forceShutdownCalls.push({
                requestCount: context.requestCount,
                firstMethod: context.firstMethod,
                latestMethod: context.latestMethod,
              });
            },
          },
        });

        const component = new SlowStopComponent(logger, 'slow-stop');
        const finishStop = holdStop(component);
        await lifecycle.registerComponent(component);
        await lifecycle.startAllComponents();

        const shutdownCompleted = new Promise<void>((resolve) => {
          lifecycle.on('lifecycle-manager:shutdown-completed', () => {
            resolve();
          });
        });

        coreOf(lifecycle).shutdownEscalation.handleShutdownRequest('SIGINT');
        await sleep(testMS(10));

        currentTime = 1100;
        coreOf(lifecycle).shutdownEscalation.handleShutdownRequest('SIGTERM');
        await sleep(testMS(10));

        currentTime = 1200;
        coreOf(lifecycle).shutdownEscalation.handleShutdownRequest('SIGTERM');

        finishStop();
        await shutdownCompleted;

        expect(forceShutdownCalls).toEqual([
          {
            requestCount: 2,
            firstMethod: 'SIGINT',
            latestMethod: 'SIGTERM',
          },
        ]);
      } finally {
        Date.now = originalNow;
      }
    });

    test('should require same-tick repeated requests when withinMS is zero', async () => {
      const originalNow = Date.now;
      let currentTime = 2000;
      const forceShutdownCalls: Array<{
        requestCount: number;
        firstMethod: string;
        latestMethod: string;
      }> = [];
      let endShutdown: (() => Promise<void>) | undefined;

      try {
        Date.now = mock(() => currentTime);

        const lifecycle = new LifecycleManager({
          logger,
          repeatedShutdownRequestPolicy: {
            forceAfterCount: 2,
            withinMS: 0,
            onForceShutdown: (context) => {
              forceShutdownCalls.push({
                requestCount: context.requestCount,
                firstMethod: context.firstMethod,
                latestMethod: context.latestMethod,
              });
            },
          },
        });

        const component = new SlowStopComponent(logger, 'slow-stop');
        const finishStop = holdStop(component);
        await lifecycle.registerComponent(component);
        await lifecycle.startAllComponents();

        const shutdownCompleted = new Promise<void>((resolve) => {
          lifecycle.on('lifecycle-manager:shutdown-completed', () => {
            resolve();
          });
        });

        coreOf(lifecycle).shutdownEscalation.handleShutdownRequest('SIGINT');
        endShutdown = () => {
          finishStop();
          return shutdownCompleted;
        };
        await sleep(testMS(10));

        currentTime = 2100;
        coreOf(lifecycle).shutdownEscalation.handleShutdownRequest('SIGTERM');
        await sleep(testMS(10));

        currentTime = 2101;
        coreOf(lifecycle).shutdownEscalation.handleShutdownRequest('SIGTERM');
        await sleep(testMS(10));
        expect(forceShutdownCalls).toEqual([]);

        currentTime = 2200;
        coreOf(lifecycle).shutdownEscalation.handleShutdownRequest('SIGTERM');
        currentTime = 2200;
        coreOf(lifecycle).shutdownEscalation.handleShutdownRequest('SIGTERM');

        await endShutdown();

        expect(forceShutdownCalls).toEqual([
          {
            requestCount: 2,
            firstMethod: 'SIGINT',
            latestMethod: 'SIGTERM',
          },
        ]);
      } finally {
        Date.now = originalNow;
        // Also when a check above fails: the held stop would never end on its own.
        await endShutdown?.();
      }
    });

    test('should force on the first repeated request when forceAfterCount is one', async () => {
      const forceShutdownCalls: Array<{
        requestCount: number;
        firstMethod: string;
        latestMethod: string;
      }> = [];

      const lifecycle = new LifecycleManager({
        logger,
        repeatedShutdownRequestPolicy: {
          forceAfterCount: 1,
          withinMS: testMS(100),
          onForceShutdown: (context) => {
            forceShutdownCalls.push({
              requestCount: context.requestCount,
              firstMethod: context.firstMethod,
              latestMethod: context.latestMethod,
            });
          },
        },
      });

      const component = new SlowStopComponent(logger, 'slow-stop');
      const finishStop = holdStop(component);
      await lifecycle.registerComponent(component);
      await lifecycle.startAllComponents();

      const shutdownCompleted = new Promise<void>((resolve) => {
        lifecycle.on('lifecycle-manager:shutdown-completed', () => {
          resolve();
        });
      });

      coreOf(lifecycle).shutdownEscalation.handleShutdownRequest('SIGINT');
      await sleep(testMS(10));
      coreOf(lifecycle).shutdownEscalation.handleShutdownRequest('SIGTERM');

      finishStop();
      await shutdownCompleted;

      expect(forceShutdownCalls).toEqual([
        {
          requestCount: 1,
          firstMethod: 'SIGINT',
          latestMethod: 'SIGTERM',
        },
      ]);
    });

    test('should reset repeated shutdown tracking after shutdown completes and startup runs again', async () => {
      const originalNow = Date.now;
      let currentTime = 3_000;
      const forceShutdownCalls: Array<{
        requestCount: number;
        firstMethod: string;
        latestMethod: string;
      }> = [];

      try {
        // The window is Date.now(), not the sleeps. A busy runner can stretch
        // a 10ms sleep past withinMS and make a real repeat look late.
        Date.now = mock(() => currentTime);

        const lifecycle = new LifecycleManager({
          logger,
          repeatedShutdownRequestPolicy: {
            forceAfterCount: 3,
            withinMS: 100,
            onForceShutdown: (context) => {
              forceShutdownCalls.push({
                requestCount: context.requestCount,
                firstMethod: context.firstMethod,
                latestMethod: context.latestMethod,
              });
            },
          },
        });

        await lifecycle.registerComponent(
          new SlowStopComponent(logger, 'slow-stop', 60),
        );
        await lifecycle.startAllComponents();

        let shutdownCompleted = new Promise<void>((resolve) => {
          lifecycle.on('lifecycle-manager:shutdown-completed', () => {
            resolve();
          });
        });

        coreOf(lifecycle).shutdownEscalation.handleShutdownRequest('SIGINT');
        currentTime += 10;
        coreOf(lifecycle).shutdownEscalation.handleShutdownRequest('SIGINT');
        currentTime += 10;
        coreOf(lifecycle).shutdownEscalation.handleShutdownRequest('SIGINT');
        currentTime += 10;
        coreOf(lifecycle).shutdownEscalation.handleShutdownRequest('SIGINT');
        await shutdownCompleted;

        await lifecycle.startAllComponents();

        shutdownCompleted = new Promise<void>((resolve) => {
          lifecycle.on('lifecycle-manager:shutdown-completed', () => {
            resolve();
          });
        });

        coreOf(lifecycle).shutdownEscalation.handleShutdownRequest('SIGTERM');
        currentTime += 10;
        coreOf(lifecycle).shutdownEscalation.handleShutdownRequest('SIGTERM');
        currentTime += 10;
        coreOf(lifecycle).shutdownEscalation.handleShutdownRequest('SIGTERM');
        currentTime += 10;
        coreOf(lifecycle).shutdownEscalation.handleShutdownRequest('SIGTERM');
        await shutdownCompleted;

        expect(forceShutdownCalls).toEqual([
          {
            requestCount: 3,
            firstMethod: 'SIGINT',
            latestMethod: 'SIGINT',
          },
          {
            requestCount: 3,
            firstMethod: 'SIGTERM',
            latestMethod: 'SIGTERM',
          },
        ]);
      } finally {
        Date.now = originalNow;
      }
    });

    test('should clear repeated shutdown tracking immediately after successful shutdown completes', async () => {
      const forceShutdownCalls: Array<{
        requestCount: number;
        firstMethod: string;
        latestMethod: string;
      }> = [];
      const lifecycle = new LifecycleManager({
        logger,
        repeatedShutdownRequestPolicy: {
          forceAfterCount: 3,
          withinMS: testMS(100),
          onForceShutdown: (context) => {
            forceShutdownCalls.push({
              requestCount: context.requestCount,
              firstMethod: context.firstMethod,
              latestMethod: context.latestMethod,
            });
          },
        },
      });

      await lifecycle.registerComponent(
        new SlowStopComponent(logger, 'slow-stop', 20),
      );
      await lifecycle.startAllComponents();

      const shutdownCompleted = new Promise<void>((resolve) => {
        lifecycle.on('lifecycle-manager:shutdown-completed', () => {
          resolve();
        });
      });

      coreOf(lifecycle).shutdownEscalation.handleShutdownRequest('SIGINT');
      await shutdownCompleted;

      expect(lifecycle.getRunningComponentCount()).toBe(0);

      coreOf(lifecycle).shutdownEscalation.handleShutdownRequest('SIGTERM');
      await sleep(testMS(10));
      coreOf(lifecycle).shutdownEscalation.handleShutdownRequest('SIGTERM');
      await sleep(testMS(10));
      coreOf(lifecycle).shutdownEscalation.handleShutdownRequest('SIGTERM');

      expect(forceShutdownCalls).toEqual([]);
    });

    test('should keep escalation armed for a short period after unsuccessful shutdown completes', async () => {
      const forceShutdownCalls: Array<{
        requestCount: number;
        firstMethod: string;
        latestMethod: string;
      }> = [];
      let armedEvent: any = null;
      const lifecycle = new LifecycleManager({
        logger,
        repeatedShutdownRequestPolicy: {
          forceAfterCount: 3,
          withinMS: testMS(100),
          onForceShutdown: (context) => {
            forceShutdownCalls.push({
              requestCount: context.requestCount,
              firstMethod: context.firstMethod,
              latestMethod: context.latestMethod,
            });
          },
        },
      });
      lifecycle.on(
        'lifecycle-manager:shutdown-escalation-armed',
        (data: any) => {
          armedEvent = data;
        },
      );

      await lifecycle.registerComponent(
        new FailingStopComponent(logger, 'failing-stop', 'Stop failed fast'),
      );
      await lifecycle.startAllComponents();

      let shutdownResult: any;
      const shutdownCompleted = new Promise<void>((resolve) => {
        lifecycle.on('lifecycle-manager:shutdown-completed', (result) => {
          shutdownResult = result;
          resolve();
        });
      });

      coreOf(lifecycle).shutdownEscalation.handleShutdownRequest('SIGINT');
      await shutdownCompleted;

      expect(shutdownResult?.success).toBe(false);
      expect(shutdownResult?.stalledComponents?.length).toBeGreaterThan(0);
      expect(armedEvent).not.toBeNull();
      expect(armedEvent.firstMethod).toBe('SIGINT');
      expect(armedEvent.requestCount).toBe(0);
      expect(typeof armedEvent.armedUntil).toBe('number');

      coreOf(lifecycle).shutdownEscalation.handleShutdownRequest('SIGINT');
      await sleep(testMS(10));
      coreOf(lifecycle).shutdownEscalation.handleShutdownRequest('SIGTERM');
      await sleep(testMS(10));
      coreOf(lifecycle).shutdownEscalation.handleShutdownRequest('SIGTERM');

      expect(forceShutdownCalls).toEqual([
        {
          requestCount: 3,
          firstMethod: 'SIGINT',
          latestMethod: 'SIGTERM',
        },
      ]);
    });

    test('should report isShuttingDown=false when force escalation fires after shutdown already returned', async () => {
      const forceShutdownCalls: Array<{
        requestCount: number;
        firstMethod: string;
        latestMethod: string;
        isShuttingDown: boolean;
        wasArmedAfterFailure: boolean;
      }> = [];

      const lifecycle = new LifecycleManager({
        logger,
        repeatedShutdownRequestPolicy: {
          forceAfterCount: 3,
          withinMS: testMS(100),
          onForceShutdown: (context) => {
            forceShutdownCalls.push({
              requestCount: context.requestCount,
              firstMethod: context.firstMethod,
              latestMethod: context.latestMethod,
              isShuttingDown: context.isShuttingDown,
              wasArmedAfterFailure: context.wasArmedAfterFailure,
            });
          },
        },
      });

      await lifecycle.registerComponent(
        new FailingStopComponent(
          logger,
          'failing-stop',
          'Post-failure escalation should report inactive shutdown state',
        ),
      );
      await lifecycle.startAllComponents();

      const failedShutdown = await lifecycle.stopAllComponents();
      expect(failedShutdown.success).toBe(false);
      expect(lifecycle.getShutdownEscalationStatus().isArmed).toBe(true);
      expect(coreOf(lifecycle).shutdownPass.isShuttingDown).toBe(false);

      coreOf(lifecycle).shutdownEscalation.handleShutdownRequest('SIGINT');
      await sleep(testMS(10));
      coreOf(lifecycle).shutdownEscalation.handleShutdownRequest('SIGTERM');
      await sleep(testMS(10));
      coreOf(lifecycle).shutdownEscalation.handleShutdownRequest('SIGTERM');

      expect(forceShutdownCalls).toEqual([
        {
          requestCount: 3,
          firstMethod: 'manual',
          latestMethod: 'SIGTERM',
          isShuttingDown: false,
          wasArmedAfterFailure: true,
        },
      ]);
    });

    test('should not keep post-failure escalation armed when armedAfterFailureMS is zero', async () => {
      const forceShutdownCalls: Array<{
        requestCount: number;
        firstMethod: string;
        latestMethod: string;
      }> = [];
      const armedEvents: Array<{
        firstMethod: string;
        requestCount: number;
        armedUntil: number;
      }> = [];

      const lifecycle = new LifecycleManager({
        logger,
        repeatedShutdownRequestPolicy: {
          forceAfterCount: 3,
          withinMS: testMS(100),
          armedAfterFailureMS: 0,
          onForceShutdown: (context) => {
            forceShutdownCalls.push({
              requestCount: context.requestCount,
              firstMethod: context.firstMethod,
              latestMethod: context.latestMethod,
            });
          },
        },
      });
      lifecycle.on(
        'lifecycle-manager:shutdown-escalation-armed',
        (
          event: LifecycleManagerEventMap['lifecycle-manager:shutdown-escalation-armed'],
        ) => {
          armedEvents.push(event);
        },
      );

      await lifecycle.registerComponent(
        new FailingStopComponent(
          logger,
          'failing-stop',
          'Zero post-failure armed window should not preserve escalation state',
        ),
      );
      await lifecycle.startAllComponents();

      const failedShutdown = await lifecycle.stopAllComponents();
      expect(failedShutdown.success).toBe(false);
      expect(lifecycle.getShutdownEscalationStatus().isArmed).toBe(false);
      expect(armedEvents).toEqual([]);

      coreOf(lifecycle).shutdownEscalation.handleShutdownRequest('SIGTERM');
      await sleep(testMS(10));
      coreOf(lifecycle).shutdownEscalation.handleShutdownRequest('SIGTERM');
      await sleep(testMS(10));
      coreOf(lifecycle).shutdownEscalation.handleShutdownRequest('SIGTERM');

      expect(forceShutdownCalls).toEqual([]);
      expect(lifecycle.getShutdownEscalationStatus()).toMatchObject({
        firstMethod: 'SIGTERM',
        latestMethod: 'SIGTERM',
        requestCount: 0,
        hasTriggeredForceShutdown: false,
      });
    });

    test('should honor a custom armedAfterFailureMS override for post-failure escalation timing and refresh', async () => {
      const lifecycle = new LifecycleManager({
        logger,
        repeatedShutdownRequestPolicy: {
          forceAfterCount: 3,
          withinMS: testMS(20),
          armedAfterFailureMS: testMS(400),
          onForceShutdown: () => {},
        },
      });

      await lifecycle.registerComponent(
        new FailingStopComponent(
          logger,
          'failing-stop',
          'Custom armedAfterFailureMS should stay armed',
        ),
      );
      await lifecycle.startAllComponents();

      const failedShutdown = await lifecycle.stopAllComponents();
      expect(failedShutdown.success).toBe(false);
      const armedStatus = lifecycle.getShutdownEscalationStatus();
      const initialArmedUntil = requireDefined(
        armedStatus.armedUntil,
        'initialArmedUntil',
      );

      // The derived default would only arm for `testMS(20) * 3` here. Waiting
      // past that proves later requests are using the explicit override.
      await sleep(testMS(120));
      expect(lifecycle.getShutdownEscalationStatus().isArmed).toBe(true);

      coreOf(lifecycle).shutdownEscalation.handleShutdownRequest('SIGTERM');
      await sleep(testMS(10));
      const refreshedStatus = lifecycle.getShutdownEscalationStatus();

      expect(refreshedStatus.isArmed).toBe(true);
      expect(refreshedStatus.firstMethod).toBe('manual');
      expect(refreshedStatus.latestMethod).toBe('SIGTERM');
      expect(refreshedStatus.requestCount).toBe(1);
      expect(refreshedStatus.armedUntil).toBeGreaterThan(initialArmedUntil);
    });

    test('should retry shutdown when a signal arrives during the armed post-failure window', async () => {
      class RecoverableFailingStopComponent extends TestComponent {
        public started = true;
        private forceShouldSucceed = false;

        public stop(): void {
          throw new Error('Initial stop failed');
        }

        public onShutdownForce(): Promise<void> {
          if (!this.forceShouldSucceed) {
            throw new Error('Force retry still failing');
          }

          this.started = false;
          return Promise.resolve();
        }

        public allowForceShutdownRetry(): void {
          this.forceShouldSucceed = true;
        }
      }

      const lifecycle = new LifecycleManager({
        logger,
        repeatedShutdownRequestPolicy: {
          forceAfterCount: 3,
          withinMS: testMS(100),
          armedAfterFailureMS: testMS(250),
          onForceShutdown: () => {},
        },
      });
      const component = new RecoverableFailingStopComponent(logger, {
        name: 'recoverable-failing-stop',
      });
      let shutdownInitiatedCount = 0;

      lifecycle.on('lifecycle-manager:shutdown-initiated', () => {
        shutdownInitiatedCount++;
      });

      await lifecycle.registerComponent(component);
      await lifecycle.startAllComponents();

      const failedShutdown = await lifecycle.stopAllComponents();
      expect(failedShutdown.success).toBe(false);
      expect(lifecycle.getShutdownEscalationStatus().isArmed).toBe(true);

      component.allowForceShutdownRetry();

      const retriedShutdown = new Promise<any>((resolve) => {
        lifecycle.once('lifecycle-manager:shutdown-completed', resolve);
      });

      coreOf(lifecycle).shutdownEscalation.handleShutdownRequest('SIGTERM');

      const retryResult = await retriedShutdown;
      expect(retryResult.success).toBe(true);
      expect(shutdownInitiatedCount).toBe(2);
      expect(lifecycle.getRunningComponentCount()).toBe(0);
      expect(lifecycle.getShutdownEscalationStatus().isArmed).toBe(false);
    });

    test('should preserve repeated shutdown escalation across signal retries that skip stalled components', async () => {
      const forceShutdownCalls: Array<{
        requestCount: number;
        firstMethod: string;
        latestMethod: string;
        isShuttingDown: boolean;
        wasArmedAfterFailure: boolean;
      }> = [];
      const lifecycle = new LifecycleManager({
        logger,
        shutdownOptions: {
          retryStalled: false,
          keepStuckDependencies: false,
        },
        repeatedShutdownRequestPolicy: {
          forceAfterCount: 3,
          withinMS: testMS(200),
          armedAfterFailureMS: testMS(400),
          onForceShutdown: (context) => {
            forceShutdownCalls.push({
              requestCount: context.requestCount,
              firstMethod: context.firstMethod,
              latestMethod: context.latestMethod,
              isShuttingDown: context.isShuttingDown,
              wasArmedAfterFailure: context.wasArmedAfterFailure,
            });
          },
        },
      });

      await lifecycle.registerComponent(
        new FailingStopComponent(
          logger,
          'failing-stop',
          'Signal retries that skip stalled components should stay unsuccessful',
        ),
      );
      await lifecycle.startAllComponents();

      coreOf(lifecycle).shutdownEscalation.handleShutdownRequest('SIGINT');
      await sleep(testMS(10));
      expect(lifecycle.getShutdownEscalationStatus()).toMatchObject({
        isShuttingDown: false,
        isArmed: true,
        requestCount: 0,
        firstMethod: 'SIGINT',
        latestMethod: 'SIGINT',
      });

      coreOf(lifecycle).shutdownEscalation.handleShutdownRequest('SIGTERM');
      await sleep(testMS(10));
      expect(lifecycle.getShutdownEscalationStatus()).toMatchObject({
        isShuttingDown: false,
        isArmed: true,
        requestCount: 1,
        firstMethod: 'SIGINT',
        latestMethod: 'SIGTERM',
      });

      coreOf(lifecycle).shutdownEscalation.handleShutdownRequest('SIGTERM');
      await sleep(testMS(10));
      coreOf(lifecycle).shutdownEscalation.handleShutdownRequest('SIGTERM');
      await sleep(testMS(10));

      expect(forceShutdownCalls).toEqual([
        {
          requestCount: 3,
          firstMethod: 'SIGINT',
          latestMethod: 'SIGTERM',
          isShuttingDown: false,
          wasArmedAfterFailure: true,
        },
      ]);
      expect(lifecycle.getComponentStatus('failing-stop')?.state).toBe(
        'stalled',
      );
    });

    test('should seed escalation state for manual stopAllComponents shutdowns', async () => {
      const forceShutdownCalls: Array<{
        requestCount: number;
        firstMethod: string;
        latestMethod: string;
      }> = [];
      const lifecycle = new LifecycleManager({
        logger,
        repeatedShutdownRequestPolicy: {
          forceAfterCount: 3,
          withinMS: testMS(100),
          onForceShutdown: (context) => {
            forceShutdownCalls.push({
              requestCount: context.requestCount,
              firstMethod: context.firstMethod,
              latestMethod: context.latestMethod,
            });
          },
        },
      });

      await lifecycle.registerComponent(
        new FailingStopComponent(logger, 'failing-stop', 'Manual stop failed'),
      );
      await lifecycle.startAllComponents();

      const shutdownResult = await lifecycle.stopAllComponents();
      expect(shutdownResult.success).toBe(false);

      coreOf(lifecycle).shutdownEscalation.handleShutdownRequest('SIGTERM');
      await sleep(testMS(10));
      coreOf(lifecycle).shutdownEscalation.handleShutdownRequest('SIGTERM');
      await sleep(testMS(10));
      coreOf(lifecycle).shutdownEscalation.handleShutdownRequest('SIGTERM');

      expect(forceShutdownCalls).toEqual([
        {
          requestCount: 3,
          firstMethod: 'manual',
          latestMethod: 'SIGTERM',
        },
      ]);
    });

    test('should reset escalation state across manual stopAllComponents retries while armed by default', async () => {
      const lifecycle = new LifecycleManager({
        logger,
        repeatedShutdownRequestPolicy: {
          forceAfterCount: 3,
          withinMS: testMS(100),
          armedAfterFailureMS: testMS(400),
          onForceShutdown: () => {},
        },
      });

      await lifecycle.registerComponent(
        new FailingStopComponent(
          logger,
          'failing-stop',
          'Manual retry should continue armed escalation state',
        ),
      );
      await lifecycle.startAllComponents();

      const firstShutdown = await lifecycle.stopAllComponents();
      expect(firstShutdown.success).toBe(false);

      coreOf(lifecycle).shutdownEscalation.handleShutdownRequest('SIGTERM');
      await sleep(testMS(10));
      const statusAfterSignal = lifecycle.getShutdownEscalationStatus();
      expect(statusAfterSignal.requestCount).toBe(1);
      expect(statusAfterSignal.firstMethod).toBe('manual');
      expect(statusAfterSignal.latestMethod).toBe('SIGTERM');
      const firstRequestAt = requireDefined(
        statusAfterSignal.firstRequestAt,
        'firstRequestAt',
      );

      const secondShutdown = await lifecycle.stopAllComponents({
        retryStalled: true,
        keepStuckDependencies: false,
      });
      expect(secondShutdown.success).toBe(false);

      const statusAfterManualRetry = lifecycle.getShutdownEscalationStatus();
      expect(statusAfterManualRetry.isArmed).toBe(true);
      expect(statusAfterManualRetry.requestCount).toBe(0);
      expect(statusAfterManualRetry.firstMethod).toBe('manual');
      expect(statusAfterManualRetry.latestMethod).toBe('manual');
      expect(statusAfterManualRetry.firstRequestAt).toBeGreaterThanOrEqual(
        firstRequestAt,
      );
      expect(statusAfterManualRetry.latestRequestAt).toBeGreaterThanOrEqual(
        firstRequestAt,
      );
    });

    test('should preserve escalation state across manual stopAllComponents retries when opted in', async () => {
      const lifecycle = new LifecycleManager({
        logger,
        repeatedShutdownRequestPolicy: {
          forceAfterCount: 3,
          withinMS: testMS(100),
          armedAfterFailureMS: testMS(400),
          countManualRetriesTowardEscalation: true,
          onForceShutdown: () => {},
        },
      });

      await lifecycle.registerComponent(
        new FailingStopComponent(
          logger,
          'failing-stop',
          'Manual retry should continue armed escalation state when opted in',
        ),
      );
      await lifecycle.startAllComponents();

      const firstShutdown = await lifecycle.stopAllComponents();
      expect(firstShutdown.success).toBe(false);

      coreOf(lifecycle).shutdownEscalation.handleShutdownRequest('SIGTERM');
      await sleep(testMS(10));
      const statusAfterSignal = lifecycle.getShutdownEscalationStatus();
      expect(statusAfterSignal.requestCount).toBe(1);
      expect(statusAfterSignal.firstMethod).toBe('manual');
      expect(statusAfterSignal.latestMethod).toBe('SIGTERM');
      const firstRequestAt = requireDefined(
        statusAfterSignal.firstRequestAt,
        'firstRequestAt',
      );

      const secondShutdown = await lifecycle.stopAllComponents({
        retryStalled: true,
        keepStuckDependencies: false,
      });
      expect(secondShutdown.success).toBe(false);

      const statusAfterManualRetry = lifecycle.getShutdownEscalationStatus();
      expect(statusAfterManualRetry.isArmed).toBe(true);
      expect(statusAfterManualRetry.requestCount).toBe(2);
      expect(statusAfterManualRetry.firstMethod).toBe('manual');
      expect(statusAfterManualRetry.latestMethod).toBe('manual');
      expect(statusAfterManualRetry.firstRequestAt).toBe(firstRequestAt);
    });

    test('should not reach force escalation through manual retries alone by default', async () => {
      const forceShutdownCalls: Array<{
        requestCount: number;
        firstMethod: string;
        latestMethod: string;
      }> = [];
      const lifecycle = new LifecycleManager({
        logger,
        repeatedShutdownRequestPolicy: {
          forceAfterCount: 2,
          withinMS: testMS(100),
          armedAfterFailureMS: testMS(400),
          onForceShutdown: (context) => {
            forceShutdownCalls.push({
              requestCount: context.requestCount,
              firstMethod: context.firstMethod,
              latestMethod: context.latestMethod,
            });
          },
        },
      });

      await lifecycle.registerComponent(
        new FailingStopComponent(
          logger,
          'failing-stop',
          'Default manual retries should not force escalate',
        ),
      );
      await lifecycle.startAllComponents();

      const firstShutdown = await lifecycle.stopAllComponents();
      expect(firstShutdown.success).toBe(false);
      expect(lifecycle.getShutdownEscalationStatus().isArmed).toBe(true);

      const secondShutdown = await lifecycle.stopAllComponents({
        retryStalled: true,
        keepStuckDependencies: false,
      });
      expect(secondShutdown.success).toBe(false);

      const thirdShutdown = await lifecycle.stopAllComponents({
        retryStalled: true,
        keepStuckDependencies: false,
      });
      expect(thirdShutdown.success).toBe(false);

      expect(forceShutdownCalls).toEqual([]);
      expect(lifecycle.getShutdownEscalationStatus()).toMatchObject({
        configured: true,
        requestCount: 0,
        firstMethod: 'manual',
        latestMethod: 'manual',
        hasTriggeredForceShutdown: false,
      });
    });

    test('should reach force escalation through manual retries alone when opted in', async () => {
      const forceShutdownCalls: Array<{
        requestCount: number;
        firstMethod: string;
        latestMethod: string;
        isShuttingDown: boolean;
        wasArmedAfterFailure: boolean;
      }> = [];
      const lifecycle = new LifecycleManager({
        logger,
        repeatedShutdownRequestPolicy: {
          forceAfterCount: 2,
          withinMS: testMS(100),
          armedAfterFailureMS: testMS(400),
          countManualRetriesTowardEscalation: true,
          onForceShutdown: (context) => {
            forceShutdownCalls.push({
              requestCount: context.requestCount,
              firstMethod: context.firstMethod,
              latestMethod: context.latestMethod,
              isShuttingDown: context.isShuttingDown,
              wasArmedAfterFailure: context.wasArmedAfterFailure,
            });
          },
        },
      });

      await lifecycle.registerComponent(
        new FailingStopComponent(
          logger,
          'failing-stop',
          'Opted-in manual retries should force escalate',
        ),
      );
      await lifecycle.startAllComponents();

      const firstShutdown = await lifecycle.stopAllComponents();
      expect(firstShutdown.success).toBe(false);
      expect(lifecycle.getShutdownEscalationStatus().isArmed).toBe(true);

      const secondShutdown = await lifecycle.stopAllComponents({
        retryStalled: true,
        keepStuckDependencies: false,
      });
      expect(secondShutdown.success).toBe(false);

      const thirdShutdown = await lifecycle.stopAllComponents({
        retryStalled: true,
        keepStuckDependencies: false,
      });
      expect(thirdShutdown.success).toBe(false);

      expect(forceShutdownCalls).toEqual([
        {
          requestCount: 2,
          firstMethod: 'manual',
          latestMethod: 'manual',
          isShuttingDown: false,
          wasArmedAfterFailure: true,
        },
      ]);
      expect(lifecycle.getShutdownEscalationStatus()).toMatchObject({
        configured: true,
        requestCount: 2,
        firstMethod: 'manual',
        latestMethod: 'manual',
        hasTriggeredForceShutdown: true,
      });
    });

    test('should keep escalation state live during a long manual retry after the armed window would have expired', async () => {
      const forceShutdownCalls: Array<{
        requestCount: number;
        firstMethod: string;
        latestMethod: string;
        isShuttingDown: boolean;
        wasArmedAfterFailure: boolean;
      }> = [];

      // The retry's force stop is held until the signals below have been handled, rather
      // than for a fixed time they would have to land within: on a slow runner the timers
      // between them can run late enough for the retry to finish first.
      let forceStopCalls = 0;
      let releaseRetryForceStop: () => void = () => undefined;
      const retryForceStopReleased = new Promise<void>((resolve) => {
        releaseRetryForceStop = resolve;
      });

      class SlowFailingStopComponent extends TestComponent {
        public stop(): void {
          throw new Error('Slow stop failed');
        }

        public async onShutdownForce(): Promise<void> {
          forceStopCalls++;
          if (forceStopCalls > 1) {
            await retryForceStopReleased;
          }
          throw new Error('Slow force stop failed');
        }
      }

      const lifecycle = new LifecycleManager({
        logger,
        repeatedShutdownRequestPolicy: {
          forceAfterCount: 3,
          withinMS: testMS(50),
          armedAfterFailureMS: testMS(80),
          onForceShutdown: (context) => {
            forceShutdownCalls.push({
              requestCount: context.requestCount,
              firstMethod: context.firstMethod,
              latestMethod: context.latestMethod,
              isShuttingDown: context.isShuttingDown,
              wasArmedAfterFailure: context.wasArmedAfterFailure,
            });
          },
        },
      });

      const component = new SlowFailingStopComponent(logger, {
        name: 'slow-failing-stop',
      });
      // Only the release below ends the retry's force stop, not its own limit.
      Object.defineProperty(component, 'shutdownForceTimeoutMS', { value: 0 });
      await lifecycle.registerComponent(component);
      await lifecycle.startAllComponents();

      const firstShutdown = await lifecycle.stopAllComponents();
      expect(firstShutdown.success).toBe(false);
      expect(lifecycle.getShutdownEscalationStatus().isArmed).toBe(true);

      const retryPromise = lifecycle.stopAllComponents({
        retryStalled: true,
        keepStuckDependencies: false,
      });

      try {
        await sleep(testMS(100));
        expect(coreOf(lifecycle).shutdownPass.isShuttingDown).toBe(true);
        expect(lifecycle.getShutdownEscalationStatus().firstMethod).toBe(
          'manual',
        );

        // Back to back: they have to land within `withinMS`, which a slow runner can overrun
        // with timers between them.
        coreOf(lifecycle).shutdownEscalation.handleShutdownRequest('SIGTERM');
        coreOf(lifecycle).shutdownEscalation.handleShutdownRequest('SIGTERM');
        coreOf(lifecycle).shutdownEscalation.handleShutdownRequest('SIGTERM');
      } finally {
        // Also when a check above fails, so the retry ends with this test.
        releaseRetryForceStop();
        await retryPromise;
      }

      const secondShutdown = await retryPromise;
      expect(secondShutdown.success).toBe(false);
      expect(forceShutdownCalls).toEqual([
        {
          requestCount: 3,
          firstMethod: 'manual',
          latestMethod: 'SIGTERM',
          isShuttingDown: true,
          wasArmedAfterFailure: false,
        },
      ]);
    });

    test('should clear armed escalation state after a later successful shutdown', async () => {
      const forceShutdownCalls: Array<{
        requestCount: number;
        firstMethod: string;
        latestMethod: string;
      }> = [];
      const lifecycle = new LifecycleManager({
        logger,
        repeatedShutdownRequestPolicy: {
          forceAfterCount: 3,
          withinMS: testMS(100),
          onForceShutdown: (context) => {
            forceShutdownCalls.push({
              requestCount: context.requestCount,
              firstMethod: context.firstMethod,
              latestMethod: context.latestMethod,
            });
          },
        },
      });

      const failing = new FailingStopComponent(
        logger,
        'failing-stop',
        'First shutdown failed',
      );

      await lifecycle.registerComponent(failing);
      await lifecycle.startAllComponents();

      const failedShutdown = await lifecycle.stopAllComponents();
      expect(failedShutdown.success).toBe(false);

      // Simulate an external fix for the retry path. Stalled component retries
      // go through onShutdownForce(), not back through stop().
      failing.onShutdownForce = (): void => {
        failing.started = false;
      };

      const successfulShutdown = await lifecycle.stopAllComponents({
        retryStalled: true,
        keepStuckDependencies: false,
      });
      expect(successfulShutdown.success).toBe(true);
      expect(lifecycle.getRunningComponentCount()).toBe(0);

      coreOf(lifecycle).shutdownEscalation.handleShutdownRequest('SIGTERM');
      await sleep(testMS(10));
      coreOf(lifecycle).shutdownEscalation.handleShutdownRequest('SIGTERM');
      await sleep(testMS(10));
      coreOf(lifecycle).shutdownEscalation.handleShutdownRequest('SIGTERM');

      expect(forceShutdownCalls).toEqual([]);
    });

    test('should expire armed escalation state and fall back to a fresh shutdown attempt', async () => {
      let expiredEventPayload: any = null;
      let shutdownInitiatedCount = 0;
      let lastShutdownMethod: any = null;
      const lifecycle = new LifecycleManager({
        logger,
        repeatedShutdownRequestPolicy: {
          forceAfterCount: 3,
          withinMS: testMS(20),
          onForceShutdown: () => {},
        },
      });

      lifecycle.on(
        'lifecycle-manager:shutdown-escalation-expired',
        (data: any) => {
          expiredEventPayload = data;
        },
      );
      lifecycle.on('lifecycle-manager:shutdown-initiated', (data: any) => {
        shutdownInitiatedCount++;
        lastShutdownMethod = data.method;
      });

      await lifecycle.registerComponent(
        new FailingStopComponent(
          logger,
          'failing-stop',
          'Expiry fallback failed',
        ),
      );
      await lifecycle.startAllComponents();

      const failedShutdown = await lifecycle.stopAllComponents();
      expect(failedShutdown.success).toBe(false);

      await sleep(testMS(80));

      coreOf(lifecycle).shutdownEscalation.handleShutdownRequest('SIGTERM');
      await sleep(testMS(10));

      expect(expiredEventPayload).not.toBeNull();
      expect(expiredEventPayload).toMatchObject({
        firstMethod: 'manual',
        latestMethod: 'manual',
        requestCount: 0,
      });
      expect(typeof expiredEventPayload.armedUntil).toBe('number');
      expect(shutdownInitiatedCount).toBe(2);
      expect(lastShutdownMethod).toBe('SIGTERM');
    });

    test('should not refresh a stale armed escalation window when the expiry timer is delayed', async () => {
      let expiredEventPayload: any = null;
      let shutdownInitiatedCount = 0;
      const forceShutdownCalls: Array<{ requestCount: number }> = [];
      const lifecycle = new LifecycleManager({
        logger,
        repeatedShutdownRequestPolicy: {
          forceAfterCount: 3,
          withinMS: testMS(100),
          armedAfterFailureMS: testMS(400),
          onForceShutdown: (context) => {
            forceShutdownCalls.push({
              requestCount: context.requestCount,
            });
          },
        },
      });

      lifecycle.on(
        'lifecycle-manager:shutdown-escalation-expired',
        (data: any) => {
          expiredEventPayload = data;
        },
      );
      lifecycle.on('lifecycle-manager:shutdown-initiated', () => {
        shutdownInitiatedCount++;
      });

      await lifecycle.registerComponent(
        new FailingStopComponent(
          logger,
          'failing-stop',
          'Delayed expiry fallback failed',
        ),
      );
      await lifecycle.startAllComponents();

      const failedShutdown = await lifecycle.stopAllComponents();
      expect(failedShutdown.success).toBe(false);
      expect(shutdownInitiatedCount).toBe(1);

      const repeatedState = (lifecycle as any).state
        .repeatedShutdownRequestState;
      repeatedState.remainsArmedUntil = Date.now() - 1;

      coreOf(lifecycle).shutdownEscalation.handleShutdownRequest('SIGTERM');
      await sleep(testMS(10));

      expect(expiredEventPayload).not.toBeNull();
      expect(shutdownInitiatedCount).toBe(2);
      expect(forceShutdownCalls).toEqual([]);
      expect(lifecycle.getShutdownEscalationStatus()).toMatchObject({
        firstMethod: 'SIGTERM',
        latestMethod: 'SIGTERM',
        requestCount: 0,
        hasTriggeredForceShutdown: false,
      });
    });

    test('should emit signal:shutdown only once when a stale armed window falls back to a fresh shutdown', async () => {
      const shutdownSignals: Array<{
        method: string;
        isAlreadyShuttingDown: boolean;
      }> = [];
      const lifecycle = new LifecycleManager({
        logger,
        repeatedShutdownRequestPolicy: {
          forceAfterCount: 3,
          withinMS: testMS(100),
          armedAfterFailureMS: testMS(400),
          onForceShutdown: () => {},
        },
      });

      lifecycle.on(
        'signal:shutdown',
        (data: LifecycleManagerEventMap['signal:shutdown']) => {
          shutdownSignals.push({
            method: data.method,
            isAlreadyShuttingDown: data.isAlreadyShuttingDown,
          });
        },
      );

      await lifecycle.registerComponent(
        new FailingStopComponent(
          logger,
          'failing-stop',
          'Single event after stale armed window fallback',
        ),
      );
      await lifecycle.startAllComponents();

      const failedShutdown = await lifecycle.stopAllComponents();
      expect(failedShutdown.success).toBe(false);

      const repeatedState = (lifecycle as any).state
        .repeatedShutdownRequestState;
      repeatedState.remainsArmedUntil = Date.now() - 1;

      coreOf(lifecycle).shutdownEscalation.handleShutdownRequest('SIGTERM');
      await sleep(testMS(10));

      expect(shutdownSignals).toEqual([
        {
          method: 'SIGTERM',
          isAlreadyShuttingDown: false,
        },
      ]);
    });

    test('should reset expired armed escalation state before a later manual shutdown retry', async () => {
      let expiredEventPayload: any = null;
      const lifecycle = new LifecycleManager({
        logger,
        repeatedShutdownRequestPolicy: {
          forceAfterCount: 3,
          withinMS: testMS(20),
          onForceShutdown: () => {},
        },
      });

      lifecycle.on(
        'lifecycle-manager:shutdown-escalation-expired',
        (data: any) => {
          expiredEventPayload = data;
        },
      );

      await lifecycle.registerComponent(
        new FailingStopComponent(
          logger,
          'failing-stop',
          'Manual expiry reset failed',
        ),
      );
      await lifecycle.startAllComponents();

      const firstShutdown = await lifecycle.stopAllComponents();
      expect(firstShutdown.success).toBe(false);
      const firstStatus = lifecycle.getShutdownEscalationStatus();
      const firstRequestAt = requireDefined(
        firstStatus.firstRequestAt,
        'firstRequestAt',
      );

      await sleep(testMS(80));
      expect(lifecycle.getShutdownEscalationStatus().isArmed).toBe(false);

      const retriedShutdown = await lifecycle.stopAllComponents({
        retryStalled: true,
        keepStuckDependencies: false,
      });
      expect(retriedShutdown.success).toBe(false);

      const statusAfterRetry = lifecycle.getShutdownEscalationStatus();
      expect(statusAfterRetry.firstMethod).toBe('manual');
      expect(statusAfterRetry.latestMethod).toBe('manual');
      expect(statusAfterRetry.requestCount).toBe(0);
      // The retry seeds a fresh escalation cycle, but the two shutdown attempts
      // can still land in the same clock millisecond on fast test runs.
      expect(statusAfterRetry.firstRequestAt).toBeGreaterThanOrEqual(
        firstRequestAt,
      );
      expect(statusAfterRetry.latestRequestAt).toBeGreaterThanOrEqual(
        firstRequestAt,
      );
      expect(statusAfterRetry.isArmed).toBe(true);

      expect(expiredEventPayload).not.toBeNull();
      expect(expiredEventPayload).toMatchObject({
        firstMethod: 'manual',
        latestMethod: 'manual',
        requestCount: 0,
      });
    });

    test('should reset stale armed escalation state before a manual retry even if status was never queried', async () => {
      let expiredEventPayload: any = null;
      const lifecycle = new LifecycleManager({
        logger,
        repeatedShutdownRequestPolicy: {
          forceAfterCount: 3,
          withinMS: testMS(100),
          armedAfterFailureMS: testMS(400),
          onForceShutdown: () => {},
        },
      });

      lifecycle.on(
        'lifecycle-manager:shutdown-escalation-expired',
        (data: any) => {
          expiredEventPayload = data;
        },
      );

      await lifecycle.registerComponent(
        new FailingStopComponent(
          logger,
          'failing-stop',
          'Manual stale retry reset failed',
        ),
      );
      await lifecycle.startAllComponents();

      const firstShutdown = await lifecycle.stopAllComponents();
      expect(firstShutdown.success).toBe(false);

      const repeatedState = (lifecycle as any).state
        .repeatedShutdownRequestState;
      const firstRequestAt = requireDefined(
        repeatedState.firstRequestAt,
        'firstRequestAt',
      );
      repeatedState.remainsArmedUntil = Date.now() - 1;

      const retriedShutdown = await lifecycle.stopAllComponents({
        retryStalled: true,
        keepStuckDependencies: false,
      });
      expect(retriedShutdown.success).toBe(false);

      const statusAfterRetry = lifecycle.getShutdownEscalationStatus();
      expect(statusAfterRetry.firstMethod).toBe('manual');
      expect(statusAfterRetry.latestMethod).toBe('manual');
      expect(statusAfterRetry.requestCount).toBe(0);
      // The retry seeds a fresh escalation cycle, but the two shutdown attempts
      // can still land in the same clock millisecond on fast test runs.
      expect(statusAfterRetry.firstRequestAt).toBeGreaterThanOrEqual(
        firstRequestAt,
      );
      expect(statusAfterRetry.latestRequestAt).toBeGreaterThanOrEqual(
        firstRequestAt,
      );
      expect(statusAfterRetry.isArmed).toBe(true);

      expect(expiredEventPayload).not.toBeNull();
      expect(expiredEventPayload).toMatchObject({
        firstMethod: 'manual',
        latestMethod: 'manual',
        requestCount: 0,
      });
    });
  });

  describe('enableLoggerExitHook()', () => {
    test('should set up logger exit hook to trigger shutdown', async () => {
      const lifecycle = new LifecycleManager({ logger });

      // Register and start components
      await lifecycle.registerComponent(
        new TestComponent(logger, { name: 'comp1' }),
      );
      await lifecycle.startAllComponents();

      // Enable logger exit hook
      lifecycle.enableLoggerExitHook();

      // Set up shutdown completion listener
      let shutdownCompletedPayload: any;
      const shutdownCompleted = new Promise<void>((resolve) => {
        lifecycle.on('lifecycle-manager:shutdown-completed', (data) => {
          shutdownCompletedPayload = data;
          resolve();
        });
      });

      // Trigger logger exit
      logger.exit(0);

      // Wait for shutdown to complete
      await shutdownCompleted;

      // Give logger's exit flow time to complete
      await sleep(1);

      // Verify components were stopped
      expect(lifecycle.getRunningComponentCount()).toBe(0);
      expect(logger.didExit).toBe(true);
      expect(logger.exitCode).toBe(0);
      expect(shutdownCompletedPayload?.method).toBe('manual');
      expect(shutdownCompletedPayload?.success).toBe(true);
    });

    test('should handle multiple exit calls gracefully', async () => {
      const lifecycle = new LifecycleManager({ logger });

      await lifecycle.registerComponent(
        new TestComponent(logger, { name: 'comp1' }),
      );
      await lifecycle.startAllComponents();

      lifecycle.enableLoggerExitHook();

      let shutdownCount = 0;
      lifecycle.on('lifecycle-manager:shutdown-initiated', () => {
        shutdownCount++;
      });

      const output = spyOn(console, 'error').mockImplementation(() => {});
      try {
        // First exit
        logger.exit(0);

        // Second exit while the first is still being handled: the lifecycle manager
        // makes it wait, but the logger settles its failure code on the first exit.
        logger.exit(1);
        await sleep(50);

        // Should only trigger shutdown once
        expect(shutdownCount).toBe(1);
        expect(logger.exitCode).toBe(1);
        expect(output.mock.calls.map((call) => String(call[0]))).toEqual([
          'Logger exit(1) replaces the pending exit code 0',
        ]);
      } finally {
        output.mockRestore();
      }
    });

    test('logs the code the pending exit will use beside the requested one', async () => {
      const lifecycle = new LifecycleManager({ logger });
      await lifecycle.registerComponent(
        new TestComponent(logger, { name: 'comp1' }),
      );
      await lifecycle.startAllComponents();

      // A failure already pending before the hook runs: an exit(3) whose callback never
      // answers. The hook then handles a request for 0 that exits 3.
      logger.setBeforeExitCallback(() => new Promise(() => {}));
      logger.exit(3);
      lifecycle.enableLoggerExitHook();

      const output = spyOn(console, 'error').mockImplementation(() => {});
      try {
        logger.exit(0);
        await sleep(50);
      } finally {
        output.mockRestore();
      }

      const triggered = arraySink.logs.find((entry) =>
        entry.message.startsWith('Logger exit triggered'),
      );
      expect(triggered?.params).toMatchObject({
        exitCode: 0,
        pendingExitCode: 3,
      });
      expect(logger.exitCode).toBe(3);
    });

    test('logs the pending exit code for an exit that waits on a running shutdown', async () => {
      const lifecycle = new LifecycleManager({ logger });
      const component = new TestComponent(logger, { name: 'comp1' });
      let releaseStop!: () => void;
      const stopGate = new Promise<void>((resolve) => {
        releaseStop = resolve;
      });
      component.stop = (): Promise<void> => stopGate;
      await lifecycle.registerComponent(component);
      await lifecycle.startAllComponents();
      lifecycle.enableLoggerExitHook();

      const shutdown = lifecycle.stopAllComponents();
      logger.exit(2);
      releaseStop();
      await shutdown;
      await sleep(20);

      const waiting = arraySink.logs.find((entry) =>
        entry.message.startsWith('Logger exit called during shutdown'),
      );
      expect(waiting?.params).toEqual({ exitCode: 2, pendingExitCode: 2 });
      expect(logger.exitCode).toBe(2);
    });

    test('ignores an exit a sink makes from the exit log line, before the shutdown starts', async () => {
      let hasReentered = false;
      const sinkLogger = new Logger({
        callProcessExit: false,
        sinks: [
          {
            write(entry): void {
              if (
                !hasReentered &&
                entry.message.startsWith('Logger exit triggered')
              ) {
                hasReentered = true;
                sinkLogger.exit(1);
              }
            },
          },
        ],
      });
      const lifecycle = new LifecycleManager({ logger: sinkLogger });

      await lifecycle.registerComponent(
        new TestComponent(sinkLogger, { name: 'comp1' }),
      );
      await lifecycle.startAllComponents();
      lifecycle.enableLoggerExitHook();

      let runningAtExit: number | undefined;
      sinkLogger.on('logger', (event) => {
        if ((event as { eventType: string }).eventType === 'exit-process') {
          runningAtExit ??= lifecycle.getRunningComponentCount();
        }
      });

      const output = spyOn(console, 'error').mockImplementation(() => {});
      try {
        sinkLogger.exit(0);
        await sleep(50);

        // The sink's exit waits rather than proceeding with components still running,
        // but its failure code still settles on the exit it waited for.
        expect(hasReentered).toBe(true);
        expect(runningAtExit).toBe(0);
        expect(sinkLogger.exitCode).toBe(1);
        expect(output.mock.calls.map((call) => String(call[0]))).toEqual([
          'Logger exit(1) replaces the pending exit code 0',
        ]);
      } finally {
        output.mockRestore();
      }
    });

    test('should stop components again on an exit after a finished simulated exit', async () => {
      const lifecycle = new LifecycleManager({ logger });

      await lifecycle.registerComponent(
        new TestComponent(logger, { name: 'comp1' }),
      );
      await lifecycle.startAllComponents();

      lifecycle.enableLoggerExitHook();

      logger.exit(0);
      await sleep(50);
      expect(lifecycle.getRunningComponentCount()).toBe(0);

      // The logger did not end the process, so the app carries on and starts again.
      await lifecycle.startAllComponents();
      expect(lifecycle.getRunningComponentCount()).toBe(1);

      // A later exit is a repeat to the logger, but no earlier exit is still in hand.
      logger.exit(1);
      await sleep(50);

      expect(lifecycle.getRunningComponentCount()).toBe(0);
      expect(logger.exitCode).toBe(1);
    });

    test('should work with logger.error exitCode', async () => {
      const lifecycle = new LifecycleManager({ logger });

      await lifecycle.registerComponent(
        new TestComponent(logger, { name: 'comp1' }),
      );
      await lifecycle.startAllComponents();

      lifecycle.enableLoggerExitHook();

      let shutdownCompletedPayload: any;
      const shutdownCompleted = new Promise<void>((resolve) => {
        lifecycle.on('lifecycle-manager:shutdown-completed', (data) => {
          shutdownCompletedPayload = data;
          resolve();
        });
      });

      // Trigger exit via logger.error with exitCode
      logger.error('Fatal error', { exitCode: 1 });

      await shutdownCompleted;

      // Give logger's exit flow time to complete
      await sleep(1);

      expect(lifecycle.getRunningComponentCount()).toBe(0);
      expect(logger.didExit).toBe(true);
      expect(logger.exitCode).toBe(1);
      expect(shutdownCompletedPayload?.method).toBe('manual');
      expect(shutdownCompletedPayload?.success).toBe(true);
    });

    test('should overwrite existing beforeExit callback', async () => {
      const customCallbackCalls: number[] = [];

      const customLogger = new Logger({
        callProcessExit: false,
        beforeExitCallback: ({ requestedCode: exitCode }) => {
          customCallbackCalls.push(exitCode);
          return { action: 'proceed' };
        },
      });

      const lifecycle = new LifecycleManager({ logger: customLogger });

      await lifecycle.registerComponent(
        new TestComponent(customLogger, { name: 'comp1' }),
      );
      await lifecycle.startAllComponents();

      // Enable hook (overwrites custom callback)
      lifecycle.enableLoggerExitHook();

      let shutdownCompletedPayload: any;
      const shutdownCompleted = new Promise<void>((resolve) => {
        lifecycle.on('lifecycle-manager:shutdown-completed', (data) => {
          shutdownCompletedPayload = data;
          resolve();
        });
      });

      customLogger.exit(0);
      await shutdownCompleted;

      // Original callback should not have been called
      expect(customCallbackCalls.length).toBe(0);
      // Components should have been stopped
      expect(lifecycle.getRunningComponentCount()).toBe(0);
      expect(shutdownCompletedPayload?.method).toBe('manual');
      expect(shutdownCompletedPayload?.success).toBe(true);
    });

    test('should finish the first deferred logger exit after manual shutdown completes', async () => {
      const lifecycle = new LifecycleManager({ logger });

      await lifecycle.registerComponent(
        new SlowStopComponent(logger, 'slow', 50),
      );
      await lifecycle.startAllComponents();

      lifecycle.enableLoggerExitHook();

      const stopPromise = lifecycle.stopAllComponents();

      await sleep(5);

      const output = spyOn(console, 'error').mockImplementation(() => {});
      try {
        // The first exit is the one deferred; the second waits, but the last failure
        // code is the one the deferred exit settles on.
        logger.exit(7);
        logger.exit(8);

        await stopPromise;
        await sleep(5);

        expect(lifecycle.getRunningComponentCount()).toBe(0);
        expect(logger.didExit).toBe(true);
        expect(logger.exitCode).toBe(8);
        expect(logger.isPendingExit).toBe(false);
        expect(output.mock.calls.map((call) => String(call[0]))).toEqual([
          'Logger exit(8) replaces the pending exit code 7',
        ]);
      } finally {
        output.mockRestore();
      }
    });

    test('releases a logger exit when a manual shutdown times out on a never-settling stop', async () => {
      class NeverSettlingStopComponent extends BaseComponent {
        public start(): void {}
        public stop(): Promise<void> {
          return new Promise(() => {});
        }
      }

      const lifecycle = new LifecycleManager({ logger });
      await lifecycle.registerComponent(
        new NeverSettlingStopComponent(logger, { name: 'never-settles' }),
      );
      await lifecycle.startAllComponents();
      lifecycle.enableLoggerExitHook();
      lifecycle.on('lifecycle-manager:shutdown-completed', () => {
        logger.exit(7);
      });

      const result = await lifecycle.stopAllComponents({
        timeoutMS: testMS(20),
      });
      await sleep(5);

      expect(result.timedOut).toBe(true);
      expect(logger.didExit).toBe(true);
      expect(logger.exitCode).toBe(7);
      expect(logger.isPendingExit).toBe(false);
      expect(lifecycle.getComponentStatus('never-settles')?.state).toBe(
        'stopping',
      );
      const startResult = await lifecycle.startComponent('never-settles');
      expect(startResult.success).toBe(false);
      expect(startResult.code).toBe('component_already_stopping');
    });
  });

  describe('stopAllComponents() with timeout parameter', () => {
    test('should respect timeout parameter when stopping components', async () => {
      const lifecycle = new LifecycleManager({
        logger,
        shutdownOptions: { timeoutMS: 30000 }, // Constructor default
      });

      const component = new SlowStopComponent(logger, 'slow', 2000);
      // The component's own graceful timeout aborts its stop's signal with a
      // ComponentStopTimeoutError; each is counted.
      let gracefulTimeouts = 0;
      const stop = component.stop.bind(component);
      component.stop = (signal?: AbortSignal) => {
        signal?.addEventListener('abort', () => {
          if (signal.reason instanceof ComponentStopTimeoutError) {
            gracefulTimeouts++;
          }
        });
        return stop();
      };
      await lifecycle.registerComponent(component);
      await lifecycle.startAllComponents();

      const startTime = Date.now();

      // Call with short timeout (should timeout before 2000ms)
      const result = await lifecycle.stopAllComponents({ timeoutMS: 500 });

      const duration = Date.now() - startTime;

      // Timed out by the 500 ms call timeout, not the constructor's 30000 ms, and settled
      // before the component's own 1000 ms graceful timeout fired
      expect(result.timedOut).toBe(true);
      expect(result.reason).toBe('Shutdown timeout exceeded (500ms)');
      expect(gracefulTimeouts).toBe(0);
      expect(duration).toBeGreaterThanOrEqual(490);
    });

    test('should use constructor default when no timeout parameter provided', async () => {
      const lifecycle = new LifecycleManager({
        logger,
        shutdownOptions: { timeoutMS: 500 }, // Short default
      });

      const component = new SlowStopComponent(logger, 'slow', 2000);
      // The component's own graceful timeout aborts its stop's signal with a
      // ComponentStopTimeoutError; each is counted.
      let gracefulTimeouts = 0;
      const stop = component.stop.bind(component);
      component.stop = (signal?: AbortSignal) => {
        signal?.addEventListener('abort', () => {
          if (signal.reason instanceof ComponentStopTimeoutError) {
            gracefulTimeouts++;
          }
        });
        return stop();
      };
      await lifecycle.registerComponent(component);
      await lifecycle.startAllComponents();

      const startTime = Date.now();

      // Call without timeout parameter - should use constructor's 500ms default
      const result = await lifecycle.stopAllComponents();

      const duration = Date.now() - startTime;

      // Timed out by the 500 ms default, before the component's own 1000 ms graceful
      // timeout fired
      expect(result.timedOut).toBe(true);
      expect(result.reason).toBe('Shutdown timeout exceeded (500ms)');
      expect(gracefulTimeouts).toBe(0);
      expect(duration).toBeGreaterThanOrEqual(490);
    });

    test('should allow override of constructor default with parameter', async () => {
      const lifecycle = new LifecycleManager({
        logger,
        shutdownOptions: { timeoutMS: testMS(20) }, // Short constructor default
      });

      const component = new SlowStopComponent(logger, 'slow', testMS(60));
      // Its own limit is off, so only the shutdown's applies.
      Object.defineProperty(component, 'shutdownGracefulTimeoutMS', {
        value: 0,
      });
      await lifecycle.registerComponent(component);
      await lifecycle.startAllComponents();

      const startTime = Date.now();

      // Override with longer timeout - should wait longer than the constructor's
      const result = await lifecycle.stopAllComponents({
        timeoutMS: testMS(600),
      });

      const duration = Date.now() - startTime;

      // Should have waited for the component to stop, not timed out at the constructor's
      // limit, and returned once it stopped, before the override's timer fired
      expect(duration).toBeGreaterThanOrEqual(testMS(50));
      expect(result.success).toBe(true);
      expect(result.timedOut).toBeUndefined();

      // Component should have stopped successfully
      expect(lifecycle.getRunningComponentCount()).toBe(0);
    });

    test('NaN bulk shutdown constructor timeout is rejected', () => {
      expect(
        () =>
          new LifecycleManager({
            logger,
            shutdownOptions: { timeoutMS: Number.NaN },
          }),
      ).toThrow(TypeError);
    });

    test('should return shutdown_timeout code when bulk shutdown times out', async () => {
      const lifecycle = new LifecycleManager({ logger });

      const component = new SlowStopComponent(logger, 'slow', 5000);
      // The component's own graceful timeout aborts its stop's signal with a
      // ComponentStopTimeoutError; each is counted.
      let gracefulTimeouts = 0;
      const stop = component.stop.bind(component);
      component.stop = (signal?: AbortSignal) => {
        signal?.addEventListener('abort', () => {
          if (signal.reason instanceof ComponentStopTimeoutError) {
            gracefulTimeouts++;
          }
        });
        return stop();
      };
      await lifecycle.registerComponent(component);
      await lifecycle.startAllComponents();

      // Call with timeout that will expire during shutdown
      const callStartedAt = Date.now();
      const result = await lifecycle.stopAllComponents({ timeoutMS: 50 });
      const callElapsedMS = Date.now() - callStartedAt;

      // Should return shutdown_timeout code and timedOut flag
      // Note: success can be true if timeout expires before components stall
      expect(result.code).toBe('shutdown_timeout');
      expect(result.timedOut).toBe(true);
      expect(result.reason).toContain('Shutdown timeout exceeded');
      // Settled by the 50 ms timer, before the component's own 1000 ms graceful timeout
      // fired, and durationMS is the time this call took
      expect(gracefulTimeouts).toBe(0);
      expect(result.durationMS).toBeGreaterThanOrEqual(50);
      expect(result.durationMS).toBeLessThanOrEqual(callElapsedMS);
    });

    test.each(['stopping', 'force-stopping'] as const)(
      'keeps component overlap blocked in %s after the global timeout while allowing another shutdown',
      async (phase) => {
        const lifecycle = new LifecycleManager({ logger });

        // Held until the second pass, so the first one's deadline finds it unfinished.
        const finishStop = deferred();
        let warningCalls = 0;
        let messageCalls = 0;
        let healthCalls = 0;
        let valueCalls = 0;

        class SlowStopWithWarningComponent extends TestComponent {
          public async stop(): Promise<void> {
            if (phase === 'force-stopping') {
              throw new Error('enter force phase');
            }
            await finishStop.promise;
          }
          public async onShutdownForce(): Promise<void> {
            await finishStop.promise;
          }
          public getValue<T>() {
            valueCalls++;
            return { found: true, value: 'resource' as T };
          }
          public onShutdownWarning(): void {
            warningCalls++;
          }
          public onMessage<TData>(): TData {
            messageCalls++;
            return undefined as TData;
          }
          public healthCheck() {
            healthCalls++;
            return { healthy: true };
          }
        }

        const slow = new SlowStopWithWarningComponent(logger, { name: 'slow' });
        // Its own limits are off, so neither can end the held stop first.
        for (const limit of [
          'shutdownGracefulTimeoutMS',
          'shutdownForceTimeoutMS',
        ]) {
          Object.defineProperty(slow, limit, { value: 0 });
        }
        await lifecycle.registerComponent(slow);
        await lifecycle.startAllComponents();

        let secondStopping: Promise<unknown> | undefined;
        try {
          const result = await lifecycle.stopAllComponents({
            timeoutMS: testMS(20),
          });

          expect(result.code).toBe('shutdown_timeout');
          expect(lifecycle.getComponentStatus('slow')?.state).toBe(phase);
          const startResult = await lifecycle.startComponent('slow');
          expect(startResult.success).toBe(false);
          expect(startResult.code).toBe('component_already_stopping');
          for (const options of [
            undefined,
            { includeStopped: true, includeStalled: true },
          ]) {
            const message = await lifecycle.sendMessageToComponent(
              'slow',
              {},
              options,
            );
            expect(message.sent).toBe(false);
            expect(message.code).toBe('stopped');
            expect(message.error).toBeNull();
            expect(
              lifecycle.getValue('slow', 'resource', options),
            ).toMatchObject({
              found: false,
              componentRunning: false,
              handlerImplemented: false,
              code: 'stopped',
            });
          }
          expect(valueCalls).toBe(0);
          const health = await lifecycle.checkComponentHealth('slow');
          expect(health.healthy).toBe(false);
          expect(health.code).toBe('stopped');
          expect(messageCalls).toBe(0);
          expect(healthCalls).toBe(0);

          // A second pass is allowed, and waits for the stop still in flight.
          const second = lifecycle.stopAllComponents();
          secondStopping = second;
          let hasSecondSettled = false;
          void second.then(() => {
            hasSecondSettled = true;
          });
          // Time for a pass that did not wait to answer.
          await sleep(20);
          expect(hasSecondSettled).toBe(false);
          finishStop.resolve();
          const secondShutdown = await second;
          expect(secondShutdown.success).toBe(true);
          expect(lifecycle.getComponentStatus('slow')?.state).toBe('stopped');
          expect(warningCalls).toBe(1);

          expect((await lifecycle.startAllComponents()).success).toBe(true);
        } finally {
          // Also when a check above fails, so the held stop ends with this test.
          finishStop.resolve();
          await secondStopping;
          await lifecycle.stopAllComponents();
        }
      },
    );
  });
});

describe('LifecycleManager - Messaging, Health & Values', () => {
  let logger: Logger;

  beforeEach(() => {
    logger = new Logger({ callProcessExit: false });
  });

  describe('Component Messaging - sendMessageToComponent()', () => {
    test('should send message to running component with handler', async () => {
      const lifecycle = new LifecycleManager({ logger });

      class ComponentWithHandler extends BaseComponent {
        public receivedMessages: Array<{
          payload: unknown;
          from: string | null;
        }> = [];

        constructor(logger: Logger) {
          super(logger, { name: 'receiver', dependencies: [] });
        }

        public async start() {}
        public async stop() {}

        public onMessage<TData = { response: string }>(
          payload: unknown,
          from: string | null,
        ): TData | Promise<TData> {
          this.receivedMessages.push({ payload, from });
          return { response: 'acknowledged' } as unknown as TData;
        }
      }

      const component = new ComponentWithHandler(logger);
      await lifecycle.registerComponent(component);
      await lifecycle.startAllComponents();

      const result = await lifecycle.sendMessageToComponent('receiver', {
        test: 'data',
      });

      expect(result.sent).toBe(true);
      expect(result.componentFound).toBe(true);
      expect(result.componentRunning).toBe(true);
      expect(result.handlerImplemented).toBe(true);
      expect(result.data).toEqual({ response: 'acknowledged' });
      expect(result.error).toBeNull();
      expect(result.timedOut).toBe(false);
      expect(result.code).toBe('sent');
      expect(component.receivedMessages).toHaveLength(1);
      expect(component.receivedMessages[0].payload).toEqual({ test: 'data' });
      expect(component.receivedMessages[0].from).toBeNull(); // External call
    });

    test('should handle component not found', async () => {
      const lifecycle = new LifecycleManager({ logger });

      const result = await lifecycle.sendMessageToComponent('nonexistent', {
        test: 'data',
      });

      expect(result.sent).toBe(false);
      expect(result.componentFound).toBe(false);
      expect(result.componentRunning).toBe(false);
      expect(result.handlerImplemented).toBe(false);
      expect(result.data).toBeUndefined();
      expect(result.error).toBeNull();
      expect(result.timedOut).toBe(false);
      expect(result.code).toBe('not_found');
    });

    test('should handle component not running', async () => {
      const lifecycle = new LifecycleManager({ logger });

      class ComponentWithHandler extends BaseComponent {
        constructor(logger: Logger) {
          super(logger, { name: 'receiver', dependencies: [] });
        }

        public async start() {}
        public async stop() {}

        public onMessage<TData = { response: string }>(
          _payload: unknown,
          _from: string | null,
        ): TData | Promise<TData> {
          return { response: 'acknowledged' } as unknown as TData;
        }
      }

      await lifecycle.registerComponent(new ComponentWithHandler(logger));

      const result = await lifecycle.sendMessageToComponent('receiver', {
        test: 'data',
      });

      expect(result.sent).toBe(false);
      expect(result.componentFound).toBe(true);
      expect(result.componentRunning).toBe(false);
      expect(result.handlerImplemented).toBe(false);
      expect(result.data).toBeUndefined();
      expect(result.error).toBeNull();
      expect(result.timedOut).toBe(false);
      expect(result.code).toBe('stopped');
    });

    test('should allow message to stopped component when includeStopped is true', async () => {
      const lifecycle = new LifecycleManager({ logger });

      class ComponentWithHandler extends BaseComponent {
        public receivedMessages: unknown[] = [];

        constructor(logger: Logger) {
          super(logger, { name: 'receiver', dependencies: [] });
        }

        public async start() {}
        public async stop() {}

        public onMessage<TData = { response: string }>(
          payload: unknown,
          _from: string | null,
        ): TData | Promise<TData> {
          this.receivedMessages.push(payload);
          return { response: 'acknowledged' } as unknown as TData;
        }
      }

      const component = new ComponentWithHandler(logger);
      await lifecycle.registerComponent(component);

      const result = await lifecycle.sendMessageToComponent(
        'receiver',
        { test: 'data' },
        { includeStopped: true },
      );

      expect(result.sent).toBe(true);
      expect(result.componentFound).toBe(true);
      expect(result.componentRunning).toBe(false);
      expect(result.handlerImplemented).toBe(true);
      expect(result.data).toEqual({ response: 'acknowledged' });
      expect(result.error).toBeNull();
      expect(result.timedOut).toBe(false);
      expect(result.code).toBe('sent');
      expect(component.receivedMessages).toHaveLength(1);
    });

    test('should allow message to stalled component when includeStalled is true', async () => {
      const lifecycle = new LifecycleManager({ logger });

      class StallingComponent extends BaseComponent {
        public receivedMessages: unknown[] = [];

        constructor(logger: Logger) {
          super(logger, {
            name: 'stalled',
            dependencies: [],
            shutdownGracefulTimeoutMS: 10,
            shutdownForceTimeoutMS: 10,
          });
        }

        public async start() {}
        public async stop() {
          await new Promise(() => {});
        }

        public onMessage<TData = { response: string }>(
          payload: unknown,
          _from: string | null,
        ): TData | Promise<TData> {
          this.receivedMessages.push(payload);
          return { response: 'acknowledged' } as unknown as TData;
        }
      }

      const component = new StallingComponent(logger);
      await lifecycle.registerComponent(component);
      await lifecycle.startAllComponents();

      await lifecycle.stopComponent('stalled');
      expect(lifecycle.getStalledComponentNames()).toContain('stalled');

      const blockedResult = await lifecycle.sendMessageToComponent('stalled', {
        test: 'data',
      });

      expect(blockedResult.sent).toBe(false);
      expect(blockedResult.componentFound).toBe(true);
      expect(blockedResult.componentRunning).toBe(false);
      expect(blockedResult.handlerImplemented).toBe(false);
      expect(blockedResult.data).toBeUndefined();
      expect(blockedResult.error).toBeNull();
      expect(blockedResult.timedOut).toBe(false);
      expect(blockedResult.code).toBe('stalled');

      const result = await lifecycle.sendMessageToComponent(
        'stalled',
        { test: 'data' },
        { includeStalled: true },
      );

      expect(result.sent).toBe(true);
      expect(result.componentFound).toBe(true);
      expect(result.componentRunning).toBe(false);
      expect(result.handlerImplemented).toBe(true);
      expect(result.data).toEqual({ response: 'acknowledged' });
      expect(result.error).toBeNull();
      expect(result.timedOut).toBe(false);
      expect(result.code).toBe('sent');
      expect(component.receivedMessages).toHaveLength(1);
    });

    test('should handle component without handler', async () => {
      const lifecycle = new LifecycleManager({ logger });

      class ComponentWithoutHandler extends BaseComponent {
        constructor(logger: Logger) {
          super(logger, { name: 'receiver', dependencies: [] });
        }

        public async start() {}
        public async stop() {}
      }

      await lifecycle.registerComponent(new ComponentWithoutHandler(logger));
      await lifecycle.startAllComponents();

      const result = await lifecycle.sendMessageToComponent('receiver', {
        test: 'data',
      });

      expect(result.sent).toBe(false);
      expect(result.componentFound).toBe(true);
      expect(result.componentRunning).toBe(true);
      expect(result.handlerImplemented).toBe(false);
      expect(result.data).toBeUndefined();
      expect(result.error).toBeNull();
      expect(result.timedOut).toBe(false);
      expect(result.code).toBe('no_handler');
    });

    test('should handle handler throwing error', async () => {
      const lifecycle = new LifecycleManager({ logger });
      let failedPayload: any;

      class ComponentWithFailingHandler extends BaseComponent {
        constructor(logger: Logger) {
          super(logger, { name: 'receiver', dependencies: [] });
        }

        public async start() {}
        public async stop() {}

        public onMessage<TData = unknown>(
          _payload: unknown,
          _from: string | null,
        ): TData | Promise<TData> {
          throw new Error('Handler failed');
        }
      }

      await lifecycle.registerComponent(
        new ComponentWithFailingHandler(logger),
      );
      await lifecycle.startAllComponents();

      lifecycle.on('component:message-failed', (data) => {
        failedPayload = data;
      });

      const result = await lifecycle.sendMessageToComponent('receiver', {
        test: 'data',
      });

      expect(result.sent).toBe(true);
      expect(result.componentFound).toBe(true);
      expect(result.componentRunning).toBe(true);
      expect(result.handlerImplemented).toBe(true);
      expect(result.data).toBeUndefined();
      expect(result.error).toBeInstanceOf(Error);
      expect(result.error?.message).toBe('Handler failed');
      expect(result.timedOut).toBe(false);
      expect(result.code).toBe('error');
      expect(failedPayload?.componentName).toBe('receiver');
      expect(failedPayload?.code).toBe('error');
      expect(failedPayload?.timedOut).toBe(false);
    });

    test('should timeout when handler takes too long', async () => {
      const lifecycle = new LifecycleManager({
        logger,
        messageTimeoutMS: 20,
      });

      class SlowHandler extends BaseComponent {
        constructor(logger: Logger) {
          super(logger, { name: 'slow', dependencies: [] });
        }

        public async start() {}
        public async stop() {}

        // Never answers, so it cannot finish before the limit is set.
        public onMessage<TData = { response: string }>(
          _payload: unknown,
          _from: string | null,
        ): Promise<TData> {
          return new Promise<TData>(() => {});
        }
      }

      await lifecycle.registerComponent(new SlowHandler(logger));
      await lifecycle.startAllComponents();

      const result = await lifecycle.sendMessageToComponent('slow', {
        test: 'data',
      });

      expect(result.sent).toBe(true);
      expect(result.componentFound).toBe(true);
      expect(result.componentRunning).toBe(true);
      expect(result.handlerImplemented).toBe(true);
      expect(result.data).toBeUndefined();
      expect(result.error).toBeNull();
      expect(result.timedOut).toBe(true);
      expect(result.code).toBe('timeout');
    });

    test('should allow per-call timeout override', async () => {
      const lifecycle = new LifecycleManager({
        logger,
        messageTimeoutMS: 10,
      });

      class SlowHandler extends BaseComponent {
        constructor(logger: Logger) {
          super(logger, { name: 'slow', dependencies: [] });
        }

        public async start() {}
        public async stop() {}

        public async onMessage<TData = { response: string }>(
          _payload: unknown,
          _from: string | null,
        ): Promise<TData> {
          await sleep(30);
          return { response: 'ok' } as unknown as TData;
        }
      }

      await lifecycle.registerComponent(new SlowHandler(logger));
      await lifecycle.startAllComponents();

      const result = await lifecycle.sendMessageToComponent(
        'slow',
        { test: 'data' },
        { timeout: 100 },
      );

      expect(result.sent).toBe(true);
      expect(result.error).toBeNull();
      expect(result.timedOut).toBe(false);
      expect(result.data).toEqual({ response: 'ok' });
      expect(result.code).toBe('sent');
    });

    test.each(['stopping', 'force-stopping'] as const)(
      'reports stopped during a component-only %s without blocking other providers',
      async (phase) => {
        const lifecycle = new LifecycleManager({ logger });
        let releaseStop!: () => void;
        let notifyStopEntered!: () => void;
        const stopPending = new Promise<void>((resolve) => {
          releaseStop = resolve;
        });
        const stopEntered = new Promise<void>((resolve) => {
          notifyStopEntered = resolve;
        });
        let messageCalls = 0;
        let valueCalls = 0;

        class Provider extends BaseComponent {
          constructor(name: string) {
            super(logger, { name, dependencies: [] });
          }
          public async start() {}
          public async stop() {
            if (this.getName() !== 'target') {
              return;
            }
            if (phase === 'force-stopping') {
              throw new Error('enter force phase');
            }
            notifyStopEntered();
            await stopPending;
          }
          public async onShutdownForce() {
            notifyStopEntered();
            await stopPending;
          }
          public onMessage<T>() {
            if (this.getName() === 'target') {
              messageCalls++;
            }
            return 'available' as T;
          }
          public getValue<T>() {
            if (this.getName() === 'target') {
              valueCalls++;
            }
            return { found: true, value: 'available' as T };
          }
        }

        await lifecycle.registerComponent(new Provider('target'));
        await lifecycle.registerComponent(new Provider('other'));
        await lifecycle.startAllComponents();
        const stopping = lifecycle.stopComponent('target');
        try {
          await stopEntered;
          expect(lifecycle.getComponentStatus('target')?.state).toBe(phase);
          expect(lifecycle.getShutdownEscalationStatus().isShuttingDown).toBe(
            false,
          );
          for (const options of [
            undefined,
            { includeStopped: true, includeStalled: true },
          ]) {
            expect(
              await lifecycle.sendMessageToComponent('target', {}, options),
            ).toEqual({
              sent: false,
              componentFound: true,
              componentRunning: false,
              handlerImplemented: false,
              data: undefined,
              error: null,
              timedOut: false,
              code: 'stopped',
            });
            expect(
              lifecycle.getValue('target', 'resource', options),
            ).toMatchObject({
              found: false,
              componentRunning: false,
              handlerImplemented: false,
              code: 'stopped',
            });
          }
          expect(messageCalls).toBe(0);
          expect(valueCalls).toBe(0);
          expect(
            await lifecycle.sendMessageToComponent('other', {}),
          ).toMatchObject({ sent: true, code: 'sent', error: null });
          expect(lifecycle.getValue('other', 'resource')).toMatchObject({
            found: true,
            value: 'available',
          });
        } finally {
          releaseStop();
          await stopping;
          await lifecycle.stopAllComponents();
        }
      },
    );

    test('should reject messages during shutdown', async () => {
      const lifecycle = new LifecycleManager({ logger });
      const enteredStop = Promise.withResolvers<void>();

      class SlowComponent extends BaseComponent {
        constructor(logger: Logger) {
          super(logger, { name: 'slow', dependencies: [] });
        }

        public async start() {}
        public async stop() {
          enteredStop.resolve();
          await sleep(100);
        }

        public onMessage<TData = { response: string }>(
          _payload: unknown,
          _from: string | null,
        ): TData | Promise<TData> {
          return { response: 'ok' } as unknown as TData;
        }
      }

      await lifecycle.registerComponent(new SlowComponent(logger));
      await lifecycle.startAllComponents();

      const shutdownPromise = lifecycle.stopAllComponents();
      await enteredStop.promise;

      const result = await lifecycle.sendMessageToComponent('slow', {
        test: 'data',
      });

      expect(result.sent).toBe(false);
      expect(result.error).toBeNull();
      expect(result.timedOut).toBe(false);
      expect(result.code).toBe('stopped');
      expect(
        await lifecycle.sendMessageToComponent('missing', {}),
      ).toMatchObject({
        componentFound: false,
        code: 'not_found',
        error: null,
      });

      await shutdownPromise;
    });

    test('should track sender when called from component', async () => {
      const lifecycle = new LifecycleManager({ logger });

      class SenderComponent extends BaseComponent {
        constructor(logger: Logger) {
          super(logger, { name: 'sender', dependencies: [] });
        }

        public async start() {
          await this.lifecycle.sendMessageToComponent('receiver', {
            from: 'sender',
          });
        }

        public async stop() {}
      }

      class ReceiverComponent extends BaseComponent {
        public receivedFrom: string | null = null;

        constructor(logger: Logger) {
          super(logger, { name: 'receiver', dependencies: [] });
        }

        public async start() {}
        public async stop() {}

        public onMessage<TData = unknown>(
          _payload: unknown,
          from: string | null,
        ): TData | Promise<TData> {
          this.receivedFrom = from;
          return undefined as TData;
        }
      }

      const sender = new SenderComponent(logger);
      const receiver = new ReceiverComponent(logger);

      await lifecycle.registerComponent(receiver);
      await lifecycle.registerComponent(sender);

      await lifecycle.startAllComponents();

      expect(receiver.receivedFrom).toBe('sender');
    });
  });

  describe('Broadcast Messaging - broadcastMessage()', () => {
    test('should broadcast to all running components', async () => {
      const lifecycle = new LifecycleManager({ logger });
      let broadcastPayload: any;

      class MessageReceiver extends BaseComponent {
        public messages: unknown[] = [];

        constructor(logger: Logger, name: string) {
          super(logger, { name, dependencies: [] });
        }

        public async start() {}
        public async stop() {}

        public onMessage<TData = { received: boolean }>(
          payload: unknown,
          _from: string | null,
        ): TData | Promise<TData> {
          this.messages.push(payload);
          return { received: true } as unknown as TData;
        }
      }

      const comp1 = new MessageReceiver(logger, 'comp1');
      const comp2 = new MessageReceiver(logger, 'comp2');
      const comp3 = new MessageReceiver(logger, 'comp3');

      await lifecycle.registerComponent(comp1);
      await lifecycle.registerComponent(comp2);
      await lifecycle.registerComponent(comp3);

      await lifecycle.startAllComponents();

      lifecycle.on('component:broadcast-completed', (data) => {
        broadcastPayload = data;
      });

      const results = await lifecycle.broadcastMessage({ broadcast: 'test' });

      expect(results).toHaveLength(3);
      expect(results.every((r) => r.sent)).toBe(true);
      expect(results.every((r) => r.running)).toBe(true);
      expect(results.every((r) => r.timedOut === false)).toBe(true);
      expect(results.every((r) => r.code === 'sent')).toBe(true);
      expect(comp1.messages).toHaveLength(1);
      expect(comp2.messages).toHaveLength(1);
      expect(comp3.messages).toHaveLength(1);
      expect(broadcastPayload?.resultsCount).toBe(3);
      expect(Array.isArray(broadcastPayload?.results)).toBe(true);
      expect(
        broadcastPayload?.results?.every((r: any) => r.code === 'sent'),
      ).toBe(true);
    });

    test('should timeout broadcast when handler takes too long', async () => {
      const lifecycle = new LifecycleManager({
        logger,
        messageTimeoutMS: 10,
      });

      class SlowReceiver extends BaseComponent {
        constructor(logger: Logger, name: string) {
          super(logger, { name, dependencies: [] });
        }

        public async start() {}
        public async stop() {}

        // Never answers, so it cannot finish before the limit is set.
        public onMessage<TData = { received: boolean }>(
          _payload: unknown,
          _from: string | null,
        ): Promise<TData> {
          return new Promise<TData>(() => {});
        }
      }

      const comp1 = new SlowReceiver(logger, 'comp1');
      await lifecycle.registerComponent(comp1);
      await lifecycle.startAllComponents();

      const results = await lifecycle.broadcastMessage({ broadcast: 'test' });

      expect(results).toHaveLength(1);
      expect(results[0].sent).toBe(true);
      expect(results[0].timedOut).toBe(true);
      expect(results[0].error).toBeNull();
      expect(results[0].code).toBe('timeout');
    });

    test('should skip non-running components by default', async () => {
      const lifecycle = new LifecycleManager({ logger });

      class MessageReceiver extends BaseComponent {
        public messages: unknown[] = [];

        constructor(logger: Logger, name: string) {
          super(logger, { name, dependencies: [] });
        }

        public async start() {}
        public async stop() {}

        public onMessage<TData = unknown>(
          payload: unknown,
          _from: string | null,
        ): TData | Promise<TData> {
          this.messages.push(payload);
          return undefined as TData;
        }
      }

      const comp1 = new MessageReceiver(logger, 'comp1');
      const comp2 = new MessageReceiver(logger, 'comp2');

      await lifecycle.registerComponent(comp1);
      await lifecycle.registerComponent(comp2);

      await lifecycle.startComponent('comp1');

      const results = await lifecycle.broadcastMessage({ broadcast: 'test' });

      expect(results).toHaveLength(1);
      expect(results[0].name).toBe('comp1');
      expect(results[0].sent).toBe(true);
      expect(results[0].code).toBe('sent');
      expect(comp1.messages).toHaveLength(1);
      expect(comp2.messages).toHaveLength(0);
    });

    test('should include non-running components when requested', async () => {
      const lifecycle = new LifecycleManager({ logger });

      class MessageReceiver extends BaseComponent {
        public messages: unknown[] = [];

        constructor(logger: Logger, name: string) {
          super(logger, { name, dependencies: [] });
        }

        public async start() {}
        public async stop() {}

        public onMessage<TData = unknown>(
          payload: unknown,
          _from: string | null,
        ): TData | Promise<TData> {
          this.messages.push(payload);
          return undefined as TData;
        }
      }

      const comp1 = new MessageReceiver(logger, 'comp1');
      const comp2 = new MessageReceiver(logger, 'comp2');
      const comp3 = new (class StallingReceiver extends BaseComponent {
        public messages: unknown[] = [];

        constructor(logger: Logger) {
          super(logger, {
            name: 'comp3',
            dependencies: [],
            shutdownGracefulTimeoutMS: 10,
            shutdownForceTimeoutMS: 10,
          });
        }

        public async start() {}
        public async stop() {
          await new Promise(() => {});
        }

        public onMessage<TData = unknown>(
          payload: unknown,
          _from: string | null,
        ): TData | Promise<TData> {
          this.messages.push(payload);
          return undefined as TData;
        }
      })(logger);

      await lifecycle.registerComponent(comp1);
      await lifecycle.registerComponent(comp2);
      await lifecycle.registerComponent(comp3);

      await lifecycle.startComponent('comp1');
      await lifecycle.startComponent('comp3');
      await lifecycle.stopComponent('comp3');
      expect(lifecycle.getStalledComponentNames()).toContain('comp3');

      const results = await lifecycle.broadcastMessage(
        { broadcast: 'test' },
        { includeStopped: true, includeStalled: true },
      );

      expect(results).toHaveLength(3);
      expect(results.find((r) => r.name === 'comp1')?.sent).toBe(true);
      const comp2Result = results.find((r) => r.name === 'comp2');
      expect(comp2Result?.sent).toBe(true);
      expect(comp2Result?.running).toBe(false);
      expect(comp2Result?.code).toBe('sent');
      const comp3Result = results.find((r) => r.name === 'comp3');
      expect(comp3Result?.sent).toBe(true);
      expect(comp3Result?.running).toBe(false);
      expect(comp3Result?.code).toBe('sent');
      expect(comp1.messages).toHaveLength(1);
      expect(comp2.messages).toHaveLength(1);
      expect(comp3.messages).toHaveLength(1);
    });

    test('should filter by component names', async () => {
      const lifecycle = new LifecycleManager({ logger });

      class MessageReceiver extends BaseComponent {
        public messages: unknown[] = [];

        constructor(logger: Logger, name: string) {
          super(logger, { name, dependencies: [] });
        }

        public async start() {}
        public async stop() {}

        public onMessage<TData = unknown>(
          payload: unknown,
          _from: string | null,
        ): TData | Promise<TData> {
          this.messages.push(payload);
          return undefined as TData;
        }
      }

      const comp1 = new MessageReceiver(logger, 'comp1');
      const comp2 = new MessageReceiver(logger, 'comp2');
      const comp3 = new MessageReceiver(logger, 'comp3');

      await lifecycle.registerComponent(comp1);
      await lifecycle.registerComponent(comp2);
      await lifecycle.registerComponent(comp3);

      await lifecycle.startAllComponents();

      const results = await lifecycle.broadcastMessage(
        { broadcast: 'test' },
        { componentNames: ['comp1', 'comp3'] },
      );

      expect(results).toHaveLength(2);
      expect(results.find((r) => r.name === 'comp1')).toBeDefined();
      expect(results.find((r) => r.name === 'comp3')).toBeDefined();
      expect(comp1.messages).toHaveLength(1);
      expect(comp2.messages).toHaveLength(0);
      expect(comp3.messages).toHaveLength(1);
    });

    test('should report stopped/stalled codes for explicit targets when not allowed', async () => {
      const lifecycle = new LifecycleManager({ logger });

      class MessageReceiver extends BaseComponent {
        public messages: unknown[] = [];

        constructor(logger: Logger, name: string) {
          super(logger, { name, dependencies: [] });
        }

        public async start() {}
        public async stop() {}

        public onMessage<TData = unknown>(
          payload: unknown,
          _from: string | null,
        ): TData | Promise<TData> {
          this.messages.push(payload);
          return undefined as TData;
        }
      }

      class StallingReceiver extends BaseComponent {
        public messages: unknown[] = [];

        constructor(logger: Logger, name: string) {
          super(logger, {
            name,
            dependencies: [],
            shutdownGracefulTimeoutMS: 10,
            shutdownForceTimeoutMS: 10,
          });
        }

        public async start() {}
        public async stop() {
          await new Promise(() => {});
        }

        public onMessage<TData = unknown>(
          payload: unknown,
          _from: string | null,
        ): TData | Promise<TData> {
          this.messages.push(payload);
          return undefined as TData;
        }
      }

      const running = new MessageReceiver(logger, 'running');
      const stopped = new MessageReceiver(logger, 'stopped');
      const stalled = new StallingReceiver(logger, 'stalled');

      await lifecycle.registerComponent(running);
      await lifecycle.registerComponent(stopped);
      await lifecycle.registerComponent(stalled);

      await lifecycle.startComponent('running');
      await lifecycle.startComponent('stalled');
      await lifecycle.stopComponent('stalled');

      const results = await lifecycle.broadcastMessage(
        { broadcast: 'test' },
        { componentNames: ['running', 'stopped', 'stalled'] },
      );

      const runningResult = results.find((r) => r.name === 'running');
      const stoppedResult = results.find((r) => r.name === 'stopped');
      const stalledResult = results.find((r) => r.name === 'stalled');

      expect(runningResult?.sent).toBe(true);
      expect(runningResult?.code).toBe('sent');

      expect(stoppedResult?.sent).toBe(false);
      expect(stoppedResult?.running).toBe(false);
      expect(stoppedResult?.code).toBe('stopped');

      expect(stalledResult?.sent).toBe(false);
      expect(stalledResult?.running).toBe(false);
      expect(stalledResult?.code).toBe('stalled');

      expect(running.messages).toHaveLength(1);
      expect(stopped.messages).toHaveLength(0);
      expect(stalled.messages).toHaveLength(0);
    });

    test('should handle broadcast with some handlers failing', async () => {
      const lifecycle = new LifecycleManager({ logger });

      class GoodReceiver extends BaseComponent {
        constructor(logger: Logger) {
          super(logger, { name: 'good', dependencies: [] });
        }

        public async start() {}
        public async stop() {}

        public onMessage<TData = { status: string }>(
          _payload: unknown,
          _from: string | null,
        ): TData | Promise<TData> {
          return { status: 'ok' } as unknown as TData;
        }
      }

      class BadReceiver extends BaseComponent {
        constructor(logger: Logger) {
          super(logger, { name: 'bad', dependencies: [] });
        }

        public async start() {}
        public async stop() {}

        public onMessage<TData = unknown>(
          _payload: unknown,
          _from: string | null,
        ): TData | Promise<TData> {
          throw new Error('Handler failed');
        }
      }

      await lifecycle.registerComponent(new GoodReceiver(logger));
      await lifecycle.registerComponent(new BadReceiver(logger));

      await lifecycle.startAllComponents();

      const results = await lifecycle.broadcastMessage({ test: 'data' });

      expect(results).toHaveLength(2);

      const goodResult = results.find((r) => r.name === 'good');
      expect(goodResult?.sent).toBe(true);
      expect(goodResult?.error).toBeNull();
      expect(goodResult?.data).toEqual({ status: 'ok' });
      expect(goodResult?.code).toBe('sent');

      const badResult = results.find((r) => r.name === 'bad');
      expect(badResult?.sent).toBe(true);
      expect(badResult?.error).toBeInstanceOf(Error);
      expect(badResult?.error?.message).toBe('Handler failed');
      expect(badResult?.code).toBe('error');
    });

    test('should track sender when called from component', async () => {
      const lifecycle = new LifecycleManager({ logger });

      class BroadcasterComponent extends BaseComponent {
        constructor(logger: Logger) {
          super(logger, { name: 'broadcaster', dependencies: [] });
        }

        public async start() {
          await this.lifecycle.broadcastMessage({ announcement: 'hello' });
        }

        public async stop() {}
      }

      class ReceiverComponent extends BaseComponent {
        public receivedFrom: string | null = null;

        constructor(logger: Logger, name: string) {
          super(logger, { name, dependencies: [] });
        }

        public async start() {}
        public async stop() {}

        public onMessage<TData = unknown>(
          _payload: unknown,
          from: string | null,
        ): TData | Promise<TData> {
          this.receivedFrom = from;
          return undefined as TData;
        }
      }

      const broadcaster = new BroadcasterComponent(logger);
      const receiver1 = new ReceiverComponent(logger, 'receiver1');
      const receiver2 = new ReceiverComponent(logger, 'receiver2');

      await lifecycle.registerComponent(receiver1);
      await lifecycle.registerComponent(receiver2);
      await lifecycle.registerComponent(broadcaster);

      await lifecycle.startAllComponents();

      expect(receiver1.receivedFrom).toBe('broadcaster');
      expect(receiver2.receivedFrom).toBe('broadcaster');
    });
  });

  describe('Health Checks - checkComponentHealth()', () => {
    test('should check health of component with boolean result', async () => {
      const lifecycle = new LifecycleManager({ logger });

      await lifecycle.registerComponent(new HealthyComponent(logger));
      await lifecycle.startAllComponents();

      const result = await lifecycle.checkComponentHealth('healthy');

      expect(result.name).toBe('healthy');
      expect(result.healthy).toBe(true);
      expect(result.checkedAt).toBeGreaterThan(0);
      expect(result.durationMS).toBeGreaterThanOrEqual(0);
      expect(result.error).toBeNull();
    });

    test('should check health of component with rich result', async () => {
      const lifecycle = new LifecycleManager({ logger });

      class ComponentWithDetails extends BaseComponent {
        constructor(logger: Logger) {
          super(logger, { name: 'detailed', dependencies: [] });
        }

        public async start() {}
        public async stop() {}

        public healthCheck() {
          return {
            healthy: true,
            message: 'All systems operational',
            details: { connections: 5, uptime: 1000 },
          };
        }
      }

      await lifecycle.registerComponent(new ComponentWithDetails(logger));
      await lifecycle.startAllComponents();

      const result = await lifecycle.checkComponentHealth('detailed');

      expect(result.name).toBe('detailed');
      expect(result.healthy).toBe(true);
      expect(result.message).toBe('All systems operational');
      expect(result.details).toEqual({ connections: 5, uptime: 1000 });
    });

    test('should handle component not found', async () => {
      const lifecycle = new LifecycleManager({ logger });

      const result = await lifecycle.checkComponentHealth('nonexistent');

      expect(result.name).toBe('nonexistent');
      expect(result.healthy).toBe(false);
      expect(result.message).toBe('Component not found');
      expect(result.error).toBeNull();
      expect(result.code).toBe('not_found');
    });

    test('should handle component not running', async () => {
      const lifecycle = new LifecycleManager({ logger });

      await lifecycle.registerComponent(new HealthyComponent(logger));

      const result = await lifecycle.checkComponentHealth('healthy');

      expect(result.name).toBe('healthy');
      expect(result.healthy).toBe(false);
      expect(result.message).toBe('Component not running');
      expect(result.error).toBeNull();
      expect(result.code).toBe('stopped');
    });

    test('should handle component stalled', async () => {
      const lifecycle = new LifecycleManager({ logger });

      class StallingComponent extends BaseComponent {
        constructor(logger: Logger) {
          super(logger, {
            name: 'stalled',
            dependencies: [],
            shutdownGracefulTimeoutMS: 10,
            shutdownForceTimeoutMS: 10,
          });
        }

        public async start() {}
        public async stop() {
          await new Promise(() => {});
        }
      }

      await lifecycle.registerComponent(new StallingComponent(logger));
      await lifecycle.startAllComponents();
      await lifecycle.stopComponent('stalled');

      const result = await lifecycle.checkComponentHealth('stalled');

      expect(result.name).toBe('stalled');
      expect(result.healthy).toBe(false);
      expect(result.message).toBe('Component is stalled');
      expect(result.error).toBeNull();
      expect(result.code).toBe('stalled');
    });

    test('should handle component without healthCheck handler', async () => {
      const lifecycle = new LifecycleManager({ logger });

      class ComponentWithoutHealth extends BaseComponent {
        constructor(logger: Logger) {
          super(logger, { name: 'no-health', dependencies: [] });
        }

        public async start() {}
        public async stop() {}
      }

      await lifecycle.registerComponent(new ComponentWithoutHealth(logger));
      await lifecycle.startAllComponents();

      const result = await lifecycle.checkComponentHealth('no-health');

      expect(result.name).toBe('no-health');
      expect(result.healthy).toBe(true); // No health check = assume healthy
      expect(result.message).toBe('No health check implemented');
      expect(result.error).toBeNull();
      expect(result.code).toBe('no_handler');
    });

    test('should handle healthCheck throwing error', async () => {
      const lifecycle = new LifecycleManager({ logger });

      class UnhealthyComponent extends BaseComponent {
        constructor(logger: Logger) {
          super(logger, { name: 'unhealthy', dependencies: [] });
        }

        public async start() {}
        public async stop() {}

        public healthCheck(): boolean {
          throw new Error('Connection lost');
        }
      }

      await lifecycle.registerComponent(new UnhealthyComponent(logger));
      await lifecycle.startAllComponents();

      const result = await lifecycle.checkComponentHealth('unhealthy');

      expect(result.name).toBe('unhealthy');
      expect(result.healthy).toBe(false);
      expect(result.error).toBeInstanceOf(Error);
      expect(result.error?.message).toBe('Connection lost');
    });

    test('should handle healthCheck timeout', async () => {
      const lifecycle = new LifecycleManager({ logger });

      class SlowHealthCheck extends BaseComponent {
        constructor(logger: Logger) {
          super(logger, {
            name: 'slow-health',
            dependencies: [],
            healthCheckTimeoutMS: 100,
          });
        }

        public async start() {}
        public async stop() {}

        public async healthCheck() {
          await sleep(500);
          return true;
        }
      }

      await lifecycle.registerComponent(new SlowHealthCheck(logger));
      await lifecycle.startAllComponents();

      const result = await lifecycle.checkComponentHealth('slow-health');

      expect(result.name).toBe('slow-health');
      expect(result.healthy).toBe(false);
      expect(result.message).toBe('Health check timed out');
      expect(result.timedOut).toBe(true);
      expect(result.error).toBeNull();
      expect(result.code).toBe('timeout');
    });

    test('healthCheckTimeoutMS 0 disables the timeout', async () => {
      const lifecycle = new LifecycleManager({ logger });

      class HealthCheckWithoutTimeout extends BaseComponent {
        constructor(logger: Logger) {
          super(logger, {
            name: 'untimed-health',
            dependencies: [],
            healthCheckTimeoutMS: 0,
          });
        }

        public async start() {}
        public async stop() {}

        public async healthCheck() {
          await sleep(20);
          return { healthy: true, message: 'Completed after an async turn' };
        }
      }

      await lifecycle.registerComponent(new HealthCheckWithoutTimeout(logger));
      await lifecycle.startAllComponents();

      const result = await lifecycle.checkComponentHealth('untimed-health');

      expect(result.healthy).toBe(true);
      expect(result.timedOut).toBe(false);
      expect(result.code).toBe('ok');
      expect(result.message).toBe('Completed after an async turn');
    });

    test('should normalize boolean false to unhealthy', async () => {
      const lifecycle = new LifecycleManager({ logger });

      await lifecycle.registerComponent(new UnhealthyComponent(logger));
      await lifecycle.startAllComponents();

      const result = await lifecycle.checkComponentHealth('unhealthy');

      expect(result.name).toBe('unhealthy');
      expect(result.healthy).toBe(false);
    });
  });

  describe('Health Checks - checkAllHealth()', () => {
    test('should check health of all running components', async () => {
      const lifecycle = new LifecycleManager({ logger });

      await lifecycle.registerComponent(new HealthyComponent(logger, 'comp1'));
      await lifecycle.registerComponent(new HealthyComponent(logger, 'comp2'));
      await lifecycle.registerComponent(new HealthyComponent(logger, 'comp3'));

      await lifecycle.startAllComponents();

      const report = await lifecycle.checkAllHealth();

      expect(report.components).toHaveLength(3);
      expect(report.healthy).toBe(true);
      expect(report.components).toHaveLength(3);
      expect(report.components.every((r) => r.healthy)).toBe(true);
      expect(report.timedOut).toBe(false);
      expect(report.code).toBe('ok');
    });

    test('should report mixed health status', async () => {
      const lifecycle = new LifecycleManager({ logger });

      await lifecycle.registerComponent(new HealthyComponent(logger));
      await lifecycle.registerComponent(new UnhealthyComponent(logger));

      await lifecycle.startAllComponents();

      const report = await lifecycle.checkAllHealth();

      expect(report.components).toHaveLength(2);
      expect(report.healthy).toBe(false);
      expect(report.timedOut).toBe(false);
      expect(report.code).toBe('degraded');
    });

    test('should only check running components', async () => {
      const lifecycle = new LifecycleManager({ logger });

      await lifecycle.registerComponent(new HealthyComponent(logger, 'comp1'));
      await lifecycle.registerComponent(new HealthyComponent(logger, 'comp2'));

      await lifecycle.startComponent('comp1');

      const report = await lifecycle.checkAllHealth();

      expect(report.components).toHaveLength(1);
      expect(report.components).toHaveLength(1);
      expect(report.components[0].name).toBe('comp1');
      expect(report.timedOut).toBe(false);
      expect(report.code).toBe('ok');
    });

    test('should handle components without health check', async () => {
      const lifecycle = new LifecycleManager({ logger });

      class ComponentWithoutHealth extends BaseComponent {
        constructor(logger: Logger) {
          super(logger, { name: 'without-health', dependencies: [] });
        }

        public async start() {}
        public async stop() {}
      }

      await lifecycle.registerComponent(
        new HealthyComponent(logger, 'with-health'),
      );
      await lifecycle.registerComponent(new ComponentWithoutHealth(logger));

      await lifecycle.startAllComponents();

      const report = await lifecycle.checkAllHealth();

      expect(report.components).toHaveLength(2);
      expect(
        report.components.find((r) => r.name === 'with-health')?.healthy,
      ).toBe(true);
      expect(
        report.components.find((r) => r.name === 'without-health')?.healthy,
      ).toBe(true); // Assumes healthy
      expect(report.timedOut).toBe(false);
      expect(report.code).toBe('ok');
    });
  });

  describe('Shared Values - getValue()', () => {
    test('should get value from component', async () => {
      const lifecycle = new LifecycleManager({ logger });
      let valuePayload: any;

      class ComponentWithValues extends BaseComponent {
        constructor(logger: Logger) {
          super(logger, { name: 'provider', dependencies: [] });
        }

        public async start() {}
        public async stop() {}

        public getValue<T = unknown>(key: string, _from: string | null) {
          if (key === 'config') {
            return { found: true, value: { setting: 'value' } as T };
          }
          if (key === 'status') {
            return { found: true, value: 'ready' as T };
          }
          return { found: false, value: undefined };
        }
      }

      await lifecycle.registerComponent(new ComponentWithValues(logger));
      await lifecycle.startAllComponents();

      lifecycle.on('component:value-returned', (data) => {
        valuePayload = data;
      });

      const result1 = lifecycle.getValue('provider', 'config');
      expect(result1.found).toBe(true);
      expect(result1.value).toEqual({ setting: 'value' });
      expect(result1.componentFound).toBe(true);
      expect(result1.componentRunning).toBe(true);
      expect(result1.handlerImplemented).toBe(true);
      expect(result1.code).toBe('found');
      expect(valuePayload?.componentName).toBe('provider');
      expect(valuePayload?.key).toBe('config');
      expect(valuePayload?.code).toBe('found');
      expect(valuePayload?.componentFound).toBe(true);
      expect(valuePayload?.componentRunning).toBe(true);
      expect(valuePayload?.handlerImplemented).toBe(true);

      const result2 = lifecycle.getValue('provider', 'status');
      expect(result2.found).toBe(true);
      expect(result2.value).toBe('ready');

      const result3 = lifecycle.getValue('provider', 'nonexistent');
      expect(result3.found).toBe(false);
      expect(result3.value).toBeUndefined();
      expect(result3.code).toBe('not_found');
    });

    test('should handle component not found', () => {
      const lifecycle = new LifecycleManager({ logger });

      const result = lifecycle.getValue('nonexistent', 'key');

      expect(result.found).toBe(false);
      expect(result.componentFound).toBe(false);
      expect(result.handlerImplemented).toBe(false);
      expect(result.value).toBeUndefined();
      expect(result.code).toBe('not_found');
    });

    test('should handle component not running', async () => {
      const lifecycle = new LifecycleManager({ logger });

      class ComponentWithValues extends BaseComponent {
        constructor(logger: Logger) {
          super(logger, { name: 'provider', dependencies: [] });
        }

        public async start() {}
        public async stop() {}

        public getValue<T = unknown>(_key: string, _from: string | null) {
          return { found: true, value: { data: 'value' } as T };
        }
      }

      await lifecycle.registerComponent(new ComponentWithValues(logger));

      const result = lifecycle.getValue('provider', 'key');

      expect(result.found).toBe(false);
      expect(result.componentFound).toBe(true);
      expect(result.componentRunning).toBe(false);
      expect(result.handlerImplemented).toBe(false);
      expect(result.value).toBeUndefined();
      expect(result.code).toBe('stopped');
    });

    test('should handle component stalled', async () => {
      const lifecycle = new LifecycleManager({ logger });

      class StallingComponent extends BaseComponent {
        constructor(logger: Logger) {
          super(logger, {
            name: 'provider',
            dependencies: [],
            shutdownGracefulTimeoutMS: 10,
            shutdownForceTimeoutMS: 10,
          });
        }

        public async start() {}
        public async stop() {
          await new Promise(() => {});
        }

        public getValue<T = unknown>(_key: string, _from: string | null) {
          return { found: true, value: { data: 'value' } as T };
        }
      }

      await lifecycle.registerComponent(new StallingComponent(logger));
      await lifecycle.startAllComponents();
      await lifecycle.stopComponent('provider');

      const result = lifecycle.getValue('provider', 'key');

      expect(result.found).toBe(false);
      expect(result.componentFound).toBe(true);
      expect(result.componentRunning).toBe(false);
      expect(result.handlerImplemented).toBe(false);
      expect(result.value).toBeUndefined();
      expect(result.code).toBe('stalled');
    });

    test('should allow getValue from stopped component when includeStopped is true', async () => {
      const lifecycle = new LifecycleManager({ logger });

      class ComponentWithValues extends BaseComponent {
        constructor(logger: Logger) {
          super(logger, { name: 'provider', dependencies: [] });
        }

        public async start() {}
        public async stop() {}

        public getValue<T = unknown>(_key: string, _from: string | null) {
          return { found: true, value: { data: 'value' } as T };
        }
      }

      await lifecycle.registerComponent(new ComponentWithValues(logger));

      const result = lifecycle.getValue('provider', 'key', {
        includeStopped: true,
      });

      expect(result.found).toBe(true);
      expect(result.componentFound).toBe(true);
      expect(result.componentRunning).toBe(false);
      expect(result.handlerImplemented).toBe(true);
      expect(result.value).toEqual({ data: 'value' });
      expect(result.code).toBe('found');
    });

    test('should allow getValue from stalled component when includeStalled is true', async () => {
      const lifecycle = new LifecycleManager({ logger });

      class StallingComponent extends BaseComponent {
        constructor(logger: Logger) {
          super(logger, {
            name: 'provider',
            dependencies: [],
            shutdownGracefulTimeoutMS: 10,
            shutdownForceTimeoutMS: 10,
          });
        }

        public async start() {}
        public async stop() {
          await new Promise(() => {});
        }

        public getValue<T = unknown>(_key: string, _from: string | null) {
          return { found: true, value: { data: 'value' } as T };
        }
      }

      await lifecycle.registerComponent(new StallingComponent(logger));
      await lifecycle.startAllComponents();
      await lifecycle.stopComponent('provider');

      const result = lifecycle.getValue('provider', 'key', {
        includeStalled: true,
      });

      expect(result.found).toBe(true);
      expect(result.componentFound).toBe(true);
      expect(result.componentRunning).toBe(false);
      expect(result.handlerImplemented).toBe(true);
      expect(result.value).toEqual({ data: 'value' });
      expect(result.code).toBe('found');
    });

    test('should handle component without getValue handler', async () => {
      const lifecycle = new LifecycleManager({ logger });

      class ComponentWithoutGetValue extends BaseComponent {
        constructor(logger: Logger) {
          super(logger, { name: 'provider', dependencies: [] });
        }

        public async start() {}
        public async stop() {}
      }

      await lifecycle.registerComponent(new ComponentWithoutGetValue(logger));
      await lifecycle.startAllComponents();

      const result = lifecycle.getValue('provider', 'key');

      expect(result.found).toBe(false);
      expect(result.componentFound).toBe(true);
      expect(result.componentRunning).toBe(true);
      expect(result.handlerImplemented).toBe(false);
      expect(result.value).toBeUndefined();
      expect(result.code).toBe('no_handler');
    });

    test('should track requester when called from component', async () => {
      const lifecycle = new LifecycleManager({ logger });

      class ProviderComponent extends BaseComponent {
        public lastRequester: string | null = null;

        constructor(logger: Logger) {
          super(logger, { name: 'provider', dependencies: [] });
        }

        public async start() {}
        public async stop() {}

        public getValue<T = unknown>(_key: string, from: string | null) {
          this.lastRequester = from;
          return { found: true, value: { data: 'value' } as T };
        }
      }

      class RequesterComponent extends BaseComponent {
        public retrievedValue: unknown;

        constructor(logger: Logger) {
          super(logger, { name: 'requester', dependencies: [] });
        }

        public start() {
          const result = this.lifecycle.getValue('provider', 'some-key');
          this.retrievedValue = result.value;
        }

        public async stop() {}
      }

      const provider = new ProviderComponent(logger);
      const requester = new RequesterComponent(logger);

      await lifecycle.registerComponent(provider);
      await lifecycle.registerComponent(requester);

      await lifecycle.startAllComponents();

      expect(provider.lastRequester).toBe('requester');
      expect(requester.retrievedValue).toEqual({ data: 'value' });
    });

    test('should handle getValue returning various types', async () => {
      const lifecycle = new LifecycleManager({ logger });

      class MultiTypeProvider extends BaseComponent {
        constructor(logger: Logger) {
          super(logger, { name: 'provider', dependencies: [] });
        }

        public async start() {}
        public async stop() {}

        public getValue<T = unknown>(key: string, _from: string | null) {
          if (key === 'string') {
            return { found: true, value: 'text' as T };
          }
          if (key === 'number') {
            return { found: true, value: 42 as T };
          }
          if (key === 'boolean') {
            return { found: true, value: true as T };
          }
          if (key === 'null') {
            return { found: true, value: null as T };
          }
          if (key === 'array') {
            return { found: true, value: [1, 2, 3] as T };
          }
          if (key === 'object') {
            return { found: true, value: { nested: { value: 'deep' } } as T };
          }
          return { found: false, value: undefined };
        }
      }

      await lifecycle.registerComponent(new MultiTypeProvider(logger));
      await lifecycle.startAllComponents();

      expect(lifecycle.getValue('provider', 'string').value).toBe('text');
      expect(lifecycle.getValue('provider', 'number').value).toBe(42);
      expect(lifecycle.getValue('provider', 'boolean').value).toBe(true);
      expect(lifecycle.getValue('provider', 'null').value).toBeNull();
      expect(lifecycle.getValue('provider', 'array').value).toEqual([1, 2, 3]);
      expect(lifecycle.getValue('provider', 'object').value).toEqual({
        nested: { value: 'deep' },
      });
      expect(lifecycle.getValue('provider', 'undefined').found).toBe(false);
    });
  });

  describe('Component-scoped lifecycle reference', () => {
    test('should provide component-scoped lifecycle to components', async () => {
      const lifecycle = new LifecycleManager({ logger });

      class TestComponent extends BaseComponent {
        public lifecycleRef: any;

        constructor(logger: Logger) {
          super(logger, { name: 'test-comp', dependencies: [] });
        }

        public start() {
          this.lifecycleRef = this.lifecycle;
        }

        public async stop() {}
      }

      const component = new TestComponent(logger);
      await lifecycle.registerComponent(component);
      await lifecycle.startAllComponents();

      expect(component.lifecycleRef).toBeDefined();
      expect(component.lifecycleRef).not.toBe(lifecycle); // Different object
      expect(typeof component.lifecycleRef.sendMessageToComponent).toBe(
        'function',
      );
      expect(typeof component.lifecycleRef.broadcastMessage).toBe('function');
      expect(typeof component.lifecycleRef.checkComponentHealth).toBe(
        'function',
      );
      expect(typeof component.lifecycleRef.getValue).toBe('function');
    });
  });
});

describe('LifecycleManager - AutoStart & Registration Metadata', () => {
  let logger: Logger;
  let arraySink: ArraySink;

  beforeEach(() => {
    arraySink = new ArraySink();
    logger = new Logger({ sinks: [arraySink] });
  });

  describe('AutoStart on registration', () => {
    test('should not auto-start when autoStart is false (default)', async () => {
      const lifecycle = new LifecycleManager({ logger });

      class TestComponent extends BaseComponent {
        public startCount = 0;

        constructor(logger: Logger) {
          super(logger, { name: 'test-comp', dependencies: [] });
        }

        public start() {
          this.startCount++;
        }

        public async stop() {}
      }

      const component = new TestComponent(logger);
      const result = await lifecycle.registerComponent(component);

      expect(result.success).toBe(true);
      expect(result.autoStartAttempted).toBe(false);
      expect(result.autoStartSucceeded).toBeUndefined();
      expect(result.startResult).toBeUndefined();
      expect(component.startCount).toBe(0);
      expect(lifecycle.isComponentRunning('test-comp')).toBe(false);
    });

    test('should auto-start when manager has no components', async () => {
      const lifecycle = new LifecycleManager({ logger });

      class TestComponent extends BaseComponent {
        public startCount = 0;

        constructor(logger: Logger) {
          super(logger, { name: 'test-comp', dependencies: [] });
        }

        public start() {
          this.startCount++;
        }

        public async stop() {}
      }

      const component = new TestComponent(logger);
      const result = await lifecycle.registerComponent(component, {
        autoStart: true,
      });

      expect(result.success).toBe(true);
      expect(result.autoStartAttempted).toBe(true);
      expect(result.autoStartSucceeded).toBe(true);
      expect(result.startResult?.success).toBe(true);
      expect(component.startCount).toBe(1);
      expect(lifecycle.isComponentRunning('test-comp')).toBe(true);
    });

    test('should auto-start when manager is not running', async () => {
      const lifecycle = new LifecycleManager({ logger });

      class TestComponent extends BaseComponent {
        public startCount = 0;

        constructor(logger: Logger, name: string) {
          super(logger, { name, dependencies: [] });
        }

        public start() {
          this.startCount++;
        }

        public async stop() {}
      }

      await lifecycle.registerComponent(new TestComponent(logger, 'base'));

      const component = new TestComponent(logger, 'late-comp');
      const result = await lifecycle.registerComponent(component, {
        autoStart: true,
      });

      expect(result.success).toBe(true);
      expect(result.autoStartAttempted).toBe(true);
      expect(result.autoStartSucceeded).toBe(true);
      expect(result.startResult?.success).toBe(true);
      expect(component.startCount).toBe(1);
      expect(lifecycle.isComponentRunning('late-comp')).toBe(true);
    });

    test('should auto-start when manager is running', async () => {
      const lifecycle = new LifecycleManager({ logger });

      class TestComponent extends BaseComponent {
        public startCount = 0;

        constructor(logger: Logger, name: string) {
          super(logger, { name, dependencies: [] });
        }

        public start() {
          this.startCount++;
        }

        public async stop() {}
      }

      // Register and start a dummy component to get manager into running state
      await lifecycle.registerComponent(new TestComponent(logger, 'dummy'));
      await lifecycle.startAllComponents();
      expect(lifecycle.getSystemState()).toBe('running');

      // Register with autoStart
      const component = new TestComponent(logger, 'test-comp');
      const result = await lifecycle.registerComponent(component, {
        autoStart: true,
      });

      expect(result.success).toBe(true);
      expect(result.autoStartAttempted).toBe(true);
      expect(result.autoStartSucceeded).toBe(true);
      expect(result.duringStartup).toBe(false);
      expect(result.startResult?.success).toBe(true);
      expect(result.startResult?.componentName).toBe('test-comp');

      // Wait for auto-start to complete (it's fire-and-forget)
      await sleep(50);

      expect(component.startCount).toBe(1);
      expect(lifecycle.isComponentRunning('test-comp')).toBe(true);
    });

    test('should auto-start during bulk startup', async () => {
      const lifecycle = new LifecycleManager({ logger });
      let autoStartResult:
        Awaited<ReturnType<LifecycleManager['registerComponent']>> | undefined;

      class Component1 extends BaseComponent {
        constructor(logger: Logger) {
          super(logger, { name: 'comp1', dependencies: [] });
        }

        public async start() {
          // During this start, register another component with autoStart
          const comp2 = new Component2(logger);
          autoStartResult = await lifecycle.registerComponent(comp2, {
            autoStart: true,
          });
        }

        public async stop() {}
      }

      class Component2 extends BaseComponent {
        public startCount = 0;

        constructor(logger: Logger) {
          super(logger, { name: 'comp2', dependencies: [] });
        }

        public start() {
          this.startCount++;
        }

        public async stop() {}
      }

      await lifecycle.registerComponent(new Component1(logger));

      // Start all components (during comp1 start, comp2 will be registered with autoStart)
      await lifecycle.startAllComponents();

      // The registration resolves in comp1's hook; the pass starts comp2 afterward.
      expect(autoStartResult?.autoStartAttempted).toBe(false);
      expect(autoStartResult?.autoStartDeferred).toBe(true);
      expect(autoStartResult?.duringStartup).toBe(true);
      expect(autoStartResult?.startResult).toBeUndefined();

      expect(lifecycle.isComponentRunning('comp2')).toBe(true);
    });

    test('should emit registration event with autoStartAttempted metadata', async () => {
      const lifecycle = new LifecycleManager({ logger });
      const events: any[] = [];

      lifecycle.on('component:registered', (data) => {
        events.push(data);
      });

      class TestComponent extends BaseComponent {
        constructor(logger: Logger, name: string) {
          super(logger, { name, dependencies: [] });
        }

        public async start() {}
        public async stop() {}
      }

      // Register without autoStart (before startup)
      await lifecycle.registerComponent(new TestComponent(logger, 'comp1'));
      expect(events[0].autoStartAttempted).toBe(false);
      expect(events[0].autoStartSucceeded).toBeUndefined();
      expect(events[0].duringStartup).toBe(false);

      // Register with autoStart (before startup - should auto-start)
      await lifecycle.registerComponent(new TestComponent(logger, 'comp2'), {
        autoStart: true,
      });
      expect(events[1].autoStartAttempted).toBe(true);
      expect(events[1].autoStartSucceeded).toBe(true);
      expect(events[1].duringStartup).toBe(false);

      // Register with autoStart while running
      await lifecycle.registerComponent(new TestComponent(logger, 'comp3'), {
        autoStart: true,
      });
      expect(events[2].autoStartAttempted).toBe(true);
      expect(events[2].autoStartSucceeded).toBe(true);
      expect(events[2].duringStartup).toBe(false);
    });

    test('should handle auto-start failures gracefully', async () => {
      const lifecycle = new LifecycleManager({ logger });

      class FailingComponent extends BaseComponent {
        constructor(logger: Logger) {
          super(logger, { name: 'failing', dependencies: [] });
        }

        public start() {
          throw new Error('Start failed');
        }

        public async stop() {}
      }

      // Start the manager first (needs at least one component)
      await lifecycle.registerComponent(
        new TestComponent(logger, { name: 'base' }),
      );
      await lifecycle.startComponent('base');

      // Register with autoStart - should not throw, just log error
      const result = await lifecycle.registerComponent(
        new FailingComponent(logger),
        {
          autoStart: true,
        },
      );

      expect(result.success).toBe(true);
      expect(result.autoStartAttempted).toBe(true);
      expect(result.autoStartSucceeded).toBe(false);
      expect(result.startResult?.success).toBe(false);

      // Wait for auto-start to fail
      await sleep(50);

      // Component should not be running
      expect(lifecycle.isComponentRunning('failing')).toBe(false);
    });

    test('should handle missing dependencies during auto-start', async () => {
      const lifecycle = new LifecycleManager({ logger });

      class DependentComponent extends BaseComponent {
        constructor(logger: Logger) {
          super(logger, {
            name: 'dependent',
            dependencies: ['missing-dep'],
          });
        }

        public async start() {}
        public async stop() {}
      }

      // Start the manager first (needs at least one component)
      await lifecycle.registerComponent(
        new TestComponent(logger, { name: 'base' }),
      );
      await lifecycle.startComponent('base');

      // Register with autoStart - should fail due to missing dependency
      const result = await lifecycle.registerComponent(
        new DependentComponent(logger),
        { autoStart: true },
      );

      expect(result.success).toBe(true);
      expect(result.autoStartAttempted).toBe(true);
      expect(result.autoStartSucceeded).toBe(false);
      expect(result.startResult?.success).toBe(false);

      // Wait for auto-start to fail
      await sleep(50);

      // Component should not be running
      expect(lifecycle.isComponentRunning('dependent')).toBe(false);
    });
  });

  describe('Unregistration during shutdown event', () => {
    test('should emit duringShutdown flag when unregistering during shutdown', async () => {
      const lifecycle = new LifecycleManager({ logger });
      const events: any[] = [];

      lifecycle.on('component:unregistered', (data) => {
        events.push(data);
      });

      class TestComponent extends BaseComponent {
        constructor(logger: Logger) {
          super(logger, { name: 'test-comp', dependencies: [] });
        }

        public async start() {}
        public async stop() {}
      }

      await lifecycle.registerComponent(new TestComponent(logger));
      await lifecycle.startAllComponents();

      // Normal unregistration
      await lifecycle.unregisterComponent('test-comp');
      expect(events[0].name).toBe('test-comp');
      expect(events[0].duringShutdown).toBe(false);
    });

    test('should not allow unregistration during shutdown', async () => {
      const lifecycle = new LifecycleManager({ logger });

      class SlowComponent extends BaseComponent {
        constructor(logger: Logger) {
          super(logger, { name: 'slow', dependencies: [] });
        }

        public async start() {}

        public async stop() {
          // Try to unregister during stop (which happens during shutdown)
          const result = await lifecycle.unregisterComponent('slow');
          expect(result.success).toBe(false);
          expect(result.code).toBe('bulk_operation_in_progress');
        }
      }

      await lifecycle.registerComponent(new SlowComponent(logger));
      await lifecycle.startAllComponents();

      // Trigger shutdown
      await lifecycle.stopAllComponents();
    });
  });

  describe('Registration metadata', () => {
    test('should include duringStartup flag in registration events', async () => {
      const lifecycle = new LifecycleManager({ logger });
      const events: any[] = [];

      lifecycle.on('component:registered', (data) => {
        events.push(data);
      });

      class TestComponent extends BaseComponent {
        constructor(logger: Logger, name: string) {
          super(logger, { name, dependencies: [] });
        }

        public async start() {
          // Register during startup
          await lifecycle.registerComponent(new TestComponent(logger, 'comp2'));
        }
        public async stop() {}
      }

      // Register before startup
      await lifecycle.registerComponent(new TestComponent(logger, 'comp1'));
      expect(events[0].duringStartup).toBe(false);

      // Start (comp1 will register comp2 during its start)
      await lifecycle.startAllComponents();

      // comp2 was registered during startup
      expect(events[1].name).toBe('comp2');
      expect(events[1].duringStartup).toBe(true);
    });

    test('should include metadata in result objects', async () => {
      const lifecycle = new LifecycleManager({ logger });

      class TestComponent extends BaseComponent {
        constructor(logger: Logger) {
          super(logger, { name: 'test-comp', dependencies: [] });
        }

        public async start() {}
        public async stop() {}
      }

      const result = await lifecycle.registerComponent(
        new TestComponent(logger),
      );

      expect(result.duringStartup).toBe(false);
      expect(result.autoStartAttempted).toBe(false);
    });
  });

  describe('allowDuringBulkStartup option', () => {
    test('should block startComponent during bulk startup by default', async () => {
      const lifecycle = new LifecycleManager({ logger });

      class TestComponent extends BaseComponent {
        constructor(logger: Logger, name: string) {
          super(logger, { name, dependencies: [] });
        }

        public async start() {
          if (this.getName() === 'comp1') {
            // Try to start comp2 during bulk startup (without option)
            const result = await lifecycle.startComponent('comp2');
            expect(result.success).toBe(false);
            expect(result.code).toBe('startup_in_progress');
            expect(result.reason).toBe('Bulk startup in progress');
          }
        }
        public async stop() {}
      }

      await lifecycle.registerComponent(new TestComponent(logger, 'comp1'));
      await lifecycle.registerComponent(new TestComponent(logger, 'comp2'));

      await lifecycle.startAllComponents();
    });

    test('should allow startComponent during bulk startup with allowDuringBulkStartup', async () => {
      const lifecycle = new LifecycleManager({ logger });

      class TestComponent extends BaseComponent {
        constructor(logger: Logger, name: string) {
          super(logger, { name, dependencies: [] });
        }

        public async start() {
          if (this.getName() === 'comp1') {
            // Start comp2 during bulk startup with option
            const result = await lifecycle.startComponent('comp2', {
              allowDuringBulkStartup: true,
            });
            expect(result.success).toBe(true);
            expect(lifecycle.isComponentRunning('comp2')).toBe(true);
          }
        }
        public async stop() {}
      }

      await lifecycle.registerComponent(new TestComponent(logger, 'comp1'));
      await lifecycle.registerComponent(new TestComponent(logger, 'comp2'));

      await lifecycle.startAllComponents();

      // Both should be running
      expect(lifecycle.isComponentRunning('comp1')).toBe(true);
      expect(lifecycle.isComponentRunning('comp2')).toBe(true);
    });

    test('should fail if dependencies are not running even with allowDuringBulkStartup', async () => {
      const lifecycle = new LifecycleManager({ logger });

      class TestComponent extends BaseComponent {
        constructor(logger: Logger, name: string, deps: string[] = []) {
          super(logger, { name, dependencies: deps });
        }

        public async start() {
          if (this.getName() === 'comp1') {
            // Try to start comp3 which depends on comp2 (not running yet)
            const result = await lifecycle.startComponent('comp3', {
              allowDuringBulkStartup: true,
            });
            expect(result.success).toBe(false);
            expect(result.code).toBe('dependency_not_running');
          }
        }
        public async stop() {}
      }

      await lifecycle.registerComponent(new TestComponent(logger, 'comp1'));
      await lifecycle.registerComponent(new TestComponent(logger, 'comp2'));
      await lifecycle.registerComponent(
        new TestComponent(logger, 'comp3', ['comp2']),
      );

      await lifecycle.startAllComponents();
    });

    test('should NEVER allow starting during shutdown even with allowDuringBulkStartup', async () => {
      const lifecycle = new LifecycleManager({ logger });

      class TestComponent extends BaseComponent {
        constructor(logger: Logger, name: string) {
          super(logger, { name, dependencies: [] });
        }

        public async start() {}

        public async stop() {
          if (this.getName() === 'comp1') {
            // Try to start comp2 during shutdown (should always fail)
            const result = await lifecycle.startComponent('comp2', {
              allowDuringBulkStartup: true,
            });
            expect(result.success).toBe(false);
            expect(result.code).toBe('shutdown_in_progress');
            expect(result.reason).toBe('Shutdown in progress');
          }
        }
      }

      await lifecycle.registerComponent(new TestComponent(logger, 'comp1'));
      await lifecycle.registerComponent(new TestComponent(logger, 'comp2'));
      await lifecycle.startAllComponents();

      // Trigger shutdown
      await lifecycle.stopAllComponents();
    });

    test('should work normally when not in bulk mode', async () => {
      const lifecycle = new LifecycleManager({ logger });

      class TestComponent extends BaseComponent {
        constructor(logger: Logger, name: string) {
          super(logger, { name, dependencies: [] });
        }

        public async start() {}
        public async stop() {}
      }

      await lifecycle.registerComponent(new TestComponent(logger, 'comp1'));
      await lifecycle.registerComponent(new TestComponent(logger, 'comp2'));

      // Not in bulk mode - option should have no effect
      const result1 = await lifecycle.startComponent('comp1', {
        allowDuringBulkStartup: true,
      });
      expect(result1.success).toBe(true);

      const result2 = await lifecycle.startComponent('comp2');
      expect(result2.success).toBe(true);
    });
  });
});

test('a startup failure retains its result while rollback exceeds the startup deadline', async () => {
  const logger = new Logger({ sinks: [], callProcessExit: false });
  const manager = new LifecycleManager({ logger });
  const stopping = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  class Started extends BaseComponent {
    public start() {
      return Promise.resolve();
    }
    public stop() {
      stopping.resolve();
      return release.promise;
    }
  }
  const failure = new Error('original failure');
  class Failing extends BaseComponent {
    public start() {
      return Promise.reject(failure);
    }
    public stop() {
      return Promise.resolve();
    }
  }
  await manager.registerComponent(new Started(logger, { name: 'started' }));
  await manager.registerComponent(
    new Failing(logger, { name: 'failing', dependencies: ['started'] }),
  );
  const startup = manager.startAllComponents({ timeoutMS: testMS(100) });
  await stopping.promise;
  await sleep(testMS(150));
  release.resolve();
  const result = await startup;
  expect(result.code).toBe('required_component_failed');
  expect(result.error).toBeDefined();
  expect((await manager.startAllComponents()).code).not.toBe(
    'already_in_progress',
  );
  await manager.stopAllComponents();
});

test('completed shutdown between bulk starts prevents remaining components from starting', async () => {
  const logger = new Logger({ sinks: [], callProcessExit: false });
  const manager = new LifecycleManager({
    logger,
    shutdownWarningTimeoutMS: -1,
  });
  await manager.registerComponent(new TestComponent(logger, { name: 'first' }));
  await manager.registerComponent(new TestComponent(logger, { name: 'later' }));
  const internals = coreOf(manager).componentStart as unknown as {
    startComponentInternal: (
      name: string,
      ...args: unknown[]
    ) => Promise<{ success: boolean }>;
  };
  const start = internals.startComponentInternal.bind(internals);
  const calls: string[] = [];
  const spy = spyOn(internals, 'startComponentInternal').mockImplementation(
    async (name, ...args) => {
      calls.push(name);
      const result = await start(name, ...args);
      // Pause at the boundary between component completion and the next bulk iteration.
      if (name === 'first') {
        await manager.stopAllComponents();
      }
      return result;
    },
  );
  try {
    expect((await manager.startAllComponents()).code).toBe(
      'shutdown_in_progress',
    );
    expect(calls).toEqual(['first']);
    expect(manager.getRunningComponentCount()).toBe(0);
  } finally {
    spy.mockRestore();
    await manager.stopAllComponents();
  }
});

test('constructor Infinity timeouts use the maximum timer delay and NaN is rejected', () => {
  const logger = new Logger({ sinks: [], callProcessExit: false });
  for (const field of [
    'startupTimeoutMS',
    'messageTimeoutMS',
    'shutdownWarningTimeoutMS',
  ] as const) {
    const manager = new LifecycleManager({ logger, [field]: Infinity });
    expect(
      Reflect.get((manager as unknown as { config: object }).config, field),
    ).toBe(2_147_483_647);
    expect(() => new LifecycleManager({ logger, [field]: NaN })).toThrow(
      TypeError,
    );
  }
});

test('startup timeout settles bookkeeping before an immediate retry', async () => {
  const logger = new Logger({ sinks: [], callProcessExit: false });
  const manager = new LifecycleManager({ logger });
  class Pending extends BaseComponent {
    public start(): Promise<void> {
      // Separate the global timer from the per-component timer on Bun as well as Node.
      const until = Date.now() + 20;
      while (Date.now() < until) {
        /* synchronous component work */
      }
      return new Promise(() => {});
    }
    public stop(): Promise<void> {
      return Promise.resolve();
    }
  }
  await manager.registerComponent(
    new Pending(logger, { name: 'pending', startupTimeoutMS: 0 }),
  );
  expect((await manager.startAllComponents({ timeoutMS: 10 })).code).toBe(
    'startup_timeout',
  );
  expect(manager.getStatus().isStarting).toBe(false);
  expect((await manager.startAllComponents({ timeoutMS: 10 })).code).not.toBe(
    'already_in_progress',
  );
  await manager.stopAllComponents({ timeoutMS: 0 });
});

test('shutdown during startup reports survivors without bypassing keepStuckDependencies', async () => {
  const logger = new Logger({ sinks: [], callProcessExit: false });
  const manager = new LifecycleManager({
    logger,
    shutdownWarningTimeoutMS: -1,
  });
  let stops = 0;
  class Stalling extends BaseComponent {
    public start() {}
    public stop() {
      stops++;
      throw new Error('cannot stop');
    }
  }
  await manager.registerComponent(new TestComponent(logger, { name: 'first' }));
  await manager.registerComponent(
    new Stalling(logger, { name: 'second', dependencies: ['first'] }),
  );
  await manager.registerComponent(
    new TestComponent(logger, { name: 'later', dependencies: ['second'] }),
  );
  const internals = coreOf(manager).componentStart as unknown as {
    startComponentInternal: (
      name: string,
      ...args: unknown[]
    ) => Promise<{ success: boolean }>;
  };
  const start = internals.startComponentInternal.bind(internals);
  const spy = spyOn(internals, 'startComponentInternal').mockImplementation(
    async (name, ...args) => {
      const result = await start(name, ...args);
      if (name === 'second') {
        await manager.stopAllComponents();
      }
      return result;
    },
  );
  try {
    const result = await manager.startAllComponents();
    expect(result.code).toBe('shutdown_in_progress');
    expect(result.startedComponents).toEqual(['first']);
    expect(manager.isComponentRunning('first')).toBe(true);
    expect(manager.isComponentRunning('later')).toBe(false);
    expect(stops).toBe(1);
  } finally {
    spy.mockRestore();
    await manager.stopAllComponents({
      keepStuckDependencies: false,
      retryStalled: false,
    });
  }
});

test.each([false, true])(
  'a settled startup failure past the deadline retains its outcome (optional: %s)',
  async (isOptional) => {
    const logger = new Logger({ sinks: [], callProcessExit: false });
    const manager = new LifecycleManager({
      logger,
      shutdownWarningTimeoutMS: -1,
    });
    const failure = new Error('failure after blocking');
    let now = Date.now();
    const clock = spyOn(Date, 'now').mockImplementation(() => now);
    class Failing extends BaseComponent {
      public start() {
        now += 1000;
        throw failure;
      }
      public stop() {}
    }
    try {
      await manager.registerComponent(
        new TestComponent(logger, { name: 'started' }),
      );
      await manager.registerComponent(
        new Failing(logger, {
          name: 'failing',
          dependencies: ['started'],
          optional: isOptional,
        }),
      );
      const result = await manager.startAllComponents({ timeoutMS: 100 });
      expect(result.code).toBe(
        isOptional ? 'startup_timeout' : 'required_component_failed',
      );
      if (isOptional) {
        expect(result.failedOptionalComponents).toEqual([
          { name: 'failing', error: failure },
        ]);
        expect(result.startedComponents).toEqual(['started']);
      } else {
        expect(result.error).toBe(failure);
        expect(result.startedComponents).toEqual([]);
        expect(manager.isComponentRunning('started')).toBe(false);
      }
    } finally {
      clock.mockRestore();
      await manager.stopAllComponents();
    }
  },
);

test('an already-running result past the deadline remains in the startup snapshot', async () => {
  const logger = new Logger({ sinks: [], callProcessExit: false });
  const manager = new LifecycleManager({
    logger,
    shutdownWarningTimeoutMS: -1,
  });
  await manager.registerComponent(
    new TestComponent(logger, { name: 'running' }),
  );
  let now = Date.now();
  const clock = spyOn(Date, 'now').mockImplementation(() => now);
  const internals = coreOf(manager).componentStart as unknown as {
    startComponentInternal: (
      ...args: unknown[]
    ) => Promise<{ success: boolean; code?: string }>;
  };
  const start = internals.startComponentInternal.bind(internals);
  const spy = spyOn(internals, 'startComponentInternal').mockImplementation(
    async (...args) => {
      // Simulate a concurrent permitted start before the bulk call observes it.
      await start(...args);
      const result = await start(...args);
      expect(result.code).toBe('component_already_running');
      now += 1000;
      return result;
    },
  );
  try {
    const result = await manager.startAllComponents({ timeoutMS: 100 });
    expect(result.code).toBe('startup_timeout');
    expect(result.startedComponents).toEqual(['running']);
    expect(manager.isComponentRunning('running')).toBe(true);
  } finally {
    spy.mockRestore();
    clock.mockRestore();
    await manager.stopAllComponents();
  }
});

test.each([false, true])(
  'bulk timeout reconciles an earlier unexpected stop (optional: %s)',
  async (isOptional) => {
    const logger = new Logger({ sinks: [], callProcessExit: false });
    const manager = new LifecycleManager({ logger });
    const error = new Error('stopped while the next component was starting');
    let reportStop: (error: Error) => void = () => {};
    class First extends BaseComponent {
      public start() {
        reportStop = this.getUnexpectedStopReporter();
      }
      public stop() {}
    }
    class Pending extends BaseComponent {
      public start() {
        reportStop(error);
        return new Promise<void>(() => {});
      }
      public stop() {}
    }
    await manager.registerComponent(
      new First(logger, { name: 'first', optional: isOptional }),
    );
    await manager.registerComponent(
      new Pending(logger, {
        name: 'pending',
        dependencies: ['first'],
        startupTimeoutMS: 0,
      }),
    );
    const result = await manager.startAllComponents({ timeoutMS: testMS(40) });
    expect(result.startedComponents).toEqual([]);
    if (isOptional) {
      expect(result.code).toBe('startup_timeout');
      expect(result.failedOptionalComponents).toEqual([
        { name: 'first', error },
      ]);
    } else {
      expect(result.code).toBe('component_unexpected_stop');
      expect(result.error).toBe(error);
    }
    await manager.stopAllComponents({ timeoutMS: 0 });
  },
);

test('late startup clears its deadline before shutdown cleanup', async () => {
  const logger = new Logger({ sinks: [], callProcessExit: false });
  const manager = new LifecycleManager({ logger });
  const start = Promise.withResolvers<void>();
  const stopping = Promise.withResolvers<void>();
  const stop = Promise.withResolvers<void>();
  let aborted = 0;
  class Late extends BaseComponent {
    public start(signal: AbortSignal) {
      signal.addEventListener('abort', () => {
        aborted++;
      });
      return start.promise;
    }
    public stop() {
      stopping.resolve();
      return stop.promise;
    }
  }
  await manager.registerComponent(
    new Late(logger, { name: 'late', startupTimeoutMS: 50 }),
  );
  const starting = manager.startComponent('late');
  const shutdown = manager.stopAllComponents();
  start.resolve();
  try {
    await stopping.promise;
    await sleep(80);
    expect(aborted).toBe(0);
  } finally {
    stop.resolve();
    await starting;
    await shutdown;
  }
});

test('bulk shutdown leaves dependencies running until a concurrent stop of their dependent settles', async () => {
  const logger = new Logger({ sinks: [], callProcessExit: false });
  const manager = new LifecycleManager({ logger });
  const pending = Promise.withResolvers<void>();
  const stops: string[] = [];
  class Dependency extends BaseComponent {
    public start() {}
    public stop() {
      stops.push('dependency');
    }
  }
  class Dependent extends BaseComponent {
    public start() {}
    public async stop() {
      stops.push('dependent-start');
      await pending.promise;
      stops.push('dependent-end');
    }
  }
  await manager.registerComponent(
    new Dependency(logger, { name: 'dependency' }),
  );
  await manager.registerComponent(
    new Dependent(logger, { name: 'dependent', dependencies: ['dependency'] }),
  );
  await manager.startAllComponents();
  const individualStop = manager.stopComponent('dependent');
  const shutdown = manager.stopAllComponents();
  try {
    // The pass waits for the concurrent stop, keeping its dependency up meanwhile.
    await sleep(20);
    expect(stops).toEqual(['dependent-start']);
    expect(manager.isComponentRunning('dependency')).toBe(true);
  } finally {
    pending.resolve();
    await individualStop;
  }
  expect((await shutdown).success).toBe(true);
  expect(stops).toEqual(['dependent-start', 'dependent-end', 'dependency']);
});

test('review regression: bulk shutdown continues unrelated stops while protecting busy dependencies', async () => {
  const logger = new Logger({ sinks: [], callProcessExit: false });
  const manager = new LifecycleManager({ logger });
  const pending = Promise.withResolvers<void>();
  const stops: string[] = [];
  class Dependency extends BaseComponent {
    public start() {}
    public stop() {
      stops.push(this.getName());
    }
  }
  class Dependent extends BaseComponent {
    public start() {}
    public async stop() {
      stops.push('dependent-start');
      await pending.promise;
      stops.push('dependent-end');
    }
  }
  await manager.registerComponent(
    new Dependency(logger, { name: 'unrelated' }),
  );
  await manager.registerComponent(new Dependency(logger, { name: 'base' }));
  await manager.registerComponent(
    new Dependency(logger, { name: 'dependency', dependencies: ['base'] }),
  );
  await manager.registerComponent(
    new Dependent(logger, { name: 'dependent', dependencies: ['dependency'] }),
  );
  await manager.startAllComponents();
  const individualStop = manager.stopComponent('dependent');
  const shutdown = manager.stopAllComponents({ keepStuckDependencies: false });
  try {
    // Unrelated stops go ahead while the pass waits for the concurrent stop.
    expect(await waitFor(() => stops.includes('unrelated'))).toBe(true);
    expect(stops).toEqual(['dependent-start', 'unrelated']);
    expect(manager.isComponentRunning('dependency')).toBe(true);
    expect(manager.isComponentRunning('base')).toBe(true);
  } finally {
    pending.resolve();
    await individualStop;
  }
  expect((await shutdown).success).toBe(true);
  expect(stops).toEqual([
    'dependent-start',
    'unrelated',
    'dependent-end',
    'dependency',
    'base',
  ]);
});
