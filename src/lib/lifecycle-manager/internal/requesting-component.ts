import type { BaseComponent } from '../base-component';
import type { ManagerCore } from './manager-core';
import { isStartUnfinished, type StartSettlement } from './manager-state';

/**
 * Mark `component` as one that may be requesting a shutdown pass, until the returned
 * release runs: the component itself (`requestingComponents`), so a pass does not wait
 * for a stop of it that may be awaiting the pass, and each unfinished start of it
 * (`invokingStarts`), so a pass does not join a start that may be awaiting it - the start
 * that owns its automatic stop, say. A pass captures both as it is accepted. Used for a
 * request through the component's own `lifecycle` handle, and for the synchronous part of
 * its `stop()` and `onShutdownForce()`.
 */
export function markRequestingComponent(
  core: ManagerCore,
  component: BaseComponent,
): () => void {
  const requesting: StartSettlement[] = [];
  // Read for its name alone, through the by-name indexes: a stop hook runs this for
  // every component a pass stops, and a scan of every start would make a large pass
  // quadratic.
  const name = core.registry.nameOf(component);
  const heldClaim = core.state.componentClaims.get(name)?.claim;
  for (const settlement of core.state.startSettlementsByName.get(name) ?? []) {
    // An attempt records its instance only once its `component:starting` listeners
    // have run; from its claim on, the name's registered instance is the one it starts.
    const startingComponent =
      settlement.component ??
      (heldClaim !== undefined &&
      core.state.startSettlements.get(heldClaim) === settlement
        ? core.registry.getComponent(name)
        : undefined);
    if (startingComponent === component && isStartUnfinished(settlement)) {
      requesting.push(settlement);
      core.state.invokingStarts.add(settlement);
    }
  }
  // Any other `start()` call of it still running may be the requester too - one a newer
  // attempt replaced, no longer published by its claim (`runningStarts`).
  for (const settlement of core.state.runningStartsByName.get(name) ?? []) {
    if (
      settlement.component === component &&
      !requesting.includes(settlement)
    ) {
      requesting.push(settlement);
      core.state.invokingStarts.add(settlement);
    }
  }
  const { requestingComponents } = core.state;
  requestingComponents.set(
    component,
    (requestingComponents.get(component) ?? 0) + 1,
  );
  return (): void => {
    for (const settlement of requesting) {
      core.state.invokingStarts.delete(settlement);
    }
    const count = (requestingComponents.get(component) ?? 1) - 1;
    if (count > 0) {
      requestingComponents.set(component, count);
    } else {
      requestingComponents.delete(component);
    }
  };
}
