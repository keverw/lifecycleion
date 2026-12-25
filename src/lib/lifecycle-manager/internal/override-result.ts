import {
  adoptPromise,
  containDeferredResult,
  type PromiseResultBox,
} from '../../internal/adopt-promise';
import { isObjectLike } from '../../internal/is-object-like';
import type { LoggerService } from '../../logger/logger-service';

/**
 * Adopt what an overridable public method of the manager answered - `stopComponent()`,
 * `startAllComponents()`, `checkComponentHealth()` and the rest the manager calls on
 * itself - through `adoptPromise()`, as every caller-supplied promise is: an override
 * may answer a promise with its own `then`, or another realm's, which a plain `await`
 * would follow into a hang or leave a rejection unobserved. The fulfilled value stays
 * boxed: unwrap `.value` after the `await`, never return it from an `async` function,
 * which would resolve it - reading its `then` - again.
 */
export function adoptOverrideResult(
  answer: unknown,
): Promise<PromiseResultBox<unknown>> {
  return adoptPromise(answer);
}

/**
 * For a value a synchronous method or property answered that the manager does not wait
 * for - a component's `getName()`, `getDependencies()`, `isOptional()`,
 * `_isRegisteredWithManager()`, a configuration or hook property, or the manager's own
 * overridable `getComponentStatus()` or `isComponentRunning()`: a promise or other
 * thenable there, from an accidentally `async` override or getter, has its rejection
 * observed and contained (`containDeferredResult()`), so refusing or ignoring the value
 * does not leave that rejection unhandled. Answers whether it was one - or a value whose
 * `then` could not be read - for a caller that reports it or refuses it. Anything else is left alone.
 */
export function containStrayPromise(value: unknown): boolean {
  // A `then` that cannot be read (an `UnreadableReturn`) counts too: it is no plain
  // value, and a caller refusing promises must not take it as one.
  if (!isObjectLike(value)) {
    return false;
  }
  return containDeferredResult(value) !== false;
}

/**
 * A component's configuration or hook property, read as it is (`value`), with a promise
 * there - from a getter that is accidentally `async` - contained (`containStrayPromise()`):
 * a non-function hook is ignored and a non-number setting refused, and neither may leave
 * that rejection unhandled. A function is handed back without being inspected.
 */
export function readComponentSetting<T>(value: T): T {
  if (typeof value !== 'function') {
    containStrayPromise(value);
  }
  return value;
}

/**
 * Call a caller object's method - `subject`'s `name` - reading the property once. One
 * that is not a function throws a `TypeError`, as calling it would, but a promise there -
 * from a getter that is accidentally `async` - has its rejection observed first.
 */
export function callMethodOnce(
  target: object,
  name: string,
  subject: string,
  ...args: unknown[]
): unknown {
  const method: unknown = Reflect.get(target, name);
  if (typeof method !== 'function') {
    containStrayPromise(method);
    throw new TypeError(`${subject} ${name} is not a function`);
  }
  return Reflect.apply(method, target, args);
}

/**
 * One of a component's synchronous metadata methods - `getName()`, `getDependencies()`,
 * `isOptional()` - called through {@link callMethodOnce}.
 */
export function callComponentMethod(
  component: object,
  name: 'getName' | 'getDependencies' | 'isOptional',
): unknown {
  return callMethodOnce(component, name, 'Component');
}

/**
 * A root logger's `service()`, read once - before the constructor reads anything else -
 * and checked to be a function, a promise there observed before refusing. Calling the
 * answer calls that method, and refuses what it returns unless it is an object that is no
 * promise: a promise has its rejection observed, rather than being kept as a logger.
 */
export function readLoggerServiceFactory(
  logger: object,
  subject: string,
): (serviceName: string) => LoggerService {
  const service: unknown = Reflect.get(logger, 'service');
  if (typeof service !== 'function') {
    containStrayPromise(service);
    throw new TypeError(`${subject} must be a Logger with a service() method`);
  }
  return (serviceName) => {
    const serviceLogger: unknown = Reflect.apply(service, logger, [
      serviceName,
    ]);
    if (!isObjectLike(serviceLogger)) {
      throw new TypeError(`${subject}.service() must return a logger`);
    }
    if (containStrayPromise(serviceLogger)) {
      throw new TypeError(
        `${subject}.service() must return a logger, not a promise`,
      );
    }
    return serviceLogger as LoggerService;
  };
}

/**
 * A component's `onShutdownForce`, as every stop reads it and a bulk restart checks it.
 *
 * A getter that throws is taken as a handler that throws: `stop()` is still called, and
 * the error counts as any force failure does, only once the force phase runs.
 */
export function readForceHandler(component: object): unknown {
  let handler: unknown;
  try {
    handler = Reflect.get(component, 'onShutdownForce');
  } catch (error) {
    return (): never => {
      throw error;
    };
  }
  return readComponentSetting(handler);
}
