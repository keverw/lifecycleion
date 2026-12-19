import type { BaseComponent } from '../base-component';
import type { StopComponentOptions } from '../types';
import type { ManagerCore } from './manager-core';

/*
 * `unregisterComponent()` stops a running component through the public
 * `stopComponent()`, so an override runs. An override can await before handing the call
 * on, and the name can hold another registration by then. The options object
 * unregister hands over carries the registration it checked, as a restart's does
 * (`restart-dispatch.ts`): the stop's body finds it by identity - no caller code runs -
 * and refuses rather than stop a registration unregister never approved. An override
 * that passes a new object gets a plain stop.
 */

interface BoundStop {
  readonly issuer: ManagerCore;
  readonly name: string;
  readonly component: BaseComponent;
  readonly registrationGeneration: number | undefined;
  /** Called each time the bound stop calls `stop()` or `onShutdownForce()`. */
  readonly onStopHookEntered?: () => void;
}

const bindings = new WeakMap<object, BoundStop>();

/** A frozen copy of `options` that carries the registration the stop is for. */
export function registrationBoundStopOptions(
  binding: BoundStop,
  options: StopComponentOptions,
): StopComponentOptions {
  const bound = Object.freeze({ ...options });
  bindings.set(bound, binding);
  return bound;
}

/** Ends the binding once the public call it was handed to has settled. */
export function revokeRegistrationBoundStop(options: object): void {
  bindings.delete(options);
}

/** The registration `options` binds the stop of `name` to, taken; `undefined` if none. */
export function takeRegistrationBoundStop(
  core: ManagerCore,
  name: string,
  options: unknown,
): BoundStop | undefined {
  const binding =
    typeof options === 'object' && options !== null
      ? bindings.get(options)
      : undefined;
  if (
    binding === undefined ||
    binding.issuer !== core ||
    binding.name !== name
  ) {
    return undefined;
  }
  bindings.delete(options as object);
  return binding;
}
