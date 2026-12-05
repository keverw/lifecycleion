import { describeValue } from '../internal/describe-value';
import { isNullish } from '../internal/is-nullish';
import { isSignalAbortedQuietly } from './internal/request-fields';
import type { RequestCancelResult, RequestState } from './types';

export interface TrackedRequest {
  requestID: string;
  clientID: string;
  label?: string;
  state: RequestState;
  abortController: AbortController;
  /**
   * The caller's own signal for this request, when it gave one: a request it has aborted
   * is cancelled already, though this controller has not fired.
   */
  callerSignal?: AbortSignal;
}

/**
 * Shared in-flight request map. One instance is shared between a root HTTPClient and
 * all its sub-clients so that cancelAll() cancels across all of them.
 */
export class RequestTracker {
  private requests: Map<string, TrackedRequest> = new Map();

  public add(entry: TrackedRequest): void {
    this.requests.set(entry.requestID, entry);
  }

  public remove(requestID: string): void {
    this.requests.delete(requestID);
  }

  public updateState(requestID: string, state: RequestState): void {
    const entry = this.requests.get(requestID);

    if (entry) {
      entry.state = state;
    }
  }

  /**
   * Cancels a single request by ID. Returns 1 if this call cancelled it, 0 if it was not
   * found, was cancelled already, or had already settled.
   */
  public cancel(requestID: string, reason?: string): number {
    const entry = this.requests.get(requestID);

    return entry && cancelEntry(entry, reason) ? 1 : 0;
  }

  /**
   * Cancels ALL in-flight requests across the shared tracker (all clients).
   * Returns the number of requests cancelled.
   */
  public cancelAll(reason?: string): number {
    return this.cancelWhere(() => true, reason);
  }

  /**
   * Cancels all requests owned by a specific client.
   * Returns the number of requests cancelled.
   */
  public cancelOwn(clientID: string, reason?: string): number {
    return this.cancelWhere((entry) => entry.clientID === clientID, reason);
  }

  /**
   * Cancels all requests that have the given label (across all clients in the shared tracker).
   * Returns the number of requests cancelled.
   */
  public cancelAllWithLabel(label: string, reason?: string): number {
    return this.cancelWhere((entry) => entry.label === label, reason);
  }

  /**
   * Cancels requests owned by a specific client that also have the given label.
   * Returns the number of requests cancelled.
   */
  public cancelOwnWithLabel(
    clientID: string,
    label: string,
    reason?: string,
  ): number {
    return this.cancelWhere(
      (entry) => entry.clientID === clientID && entry.label === label,
      reason,
    );
  }

  /**
   * Returns a read-only view of tracked requests.
   *
   * Intentionally omits abortController,
   * callers cancel via cancel()/cancelAll()/etc. so that
   * the tracker remains the sole owner of state mutations.
   */
  public list(filter?: { clientID?: string; label?: string }): {
    count: number;
    requests: RequestInfo[];
  } {
    const requests: RequestInfo[] = [];
    // Each read once, not once per entry: a getter answering differently on a later read
    // would otherwise be checked as one value and compared as another.
    const clientID = filter?.clientID;
    const label = filter?.label;

    // A copy, as `cancelWhere` walks one: reading a caller's signal (`isEntryCancelled`)
    // runs its code, which can start a request, and the live map would list it too.
    for (const entry of [...this.requests.values()]) {
      if (!isNullish(clientID) && entry.clientID !== clientID) {
        continue;
      }

      if (!isNullish(label) && entry.label !== label) {
        continue;
      }

      requests.push({
        requestID: entry.requestID,
        clientID: entry.clientID,
        label: entry.label,
        // A request the caller's own signal aborted reads `cancelled` at once, as one
        // cancelled here or from its builder does, rather than its last in-flight state.
        state:
          !isEntrySettled(entry) && isEntryCancelled(entry)
            ? 'cancelled'
            : entry.state,
      });
    }

    return { count: requests.length, requests };
  }

  /**
   * Cancels each tracked request `isMatch` accepts. Returns the number this call
   * cancelled, not counting one that was cancelled already.
   */
  private cancelWhere(
    isMatch: (entry: TrackedRequest) => boolean,
    reason: string | undefined,
  ): number {
    let count = 0;

    // A copy: an abort listener can start a request, and walking the live map would
    // cancel and count it too.
    for (const entry of [...this.requests.values()]) {
      if (isMatch(entry) && cancelEntry(entry, reason)) {
        count++;
      }
    }

    return count;
  }
}

export interface RequestInfo {
  requestID: string;
  clientID: string;
  label?: string;
  state: RequestState;
}

/**
 * Refuses a cancel reason that is not a string, naming `method`: the request would be
 * cancelled with the reason dropped - `cancelReason` reads only a string - and nothing said.
 */
export function assertCancelReason(reason: unknown, method: string): void {
  if (reason !== undefined && typeof reason !== 'string') {
    throw new TypeError(
      `${method} reason must be a string (got ${describeValue(reason)})`,
    );
  }
}

/**
 * Cancel one tracked request, answering whether this call is what cancelled it. One
 * already settled or cancelled is left as it is and not counted, so the cancel methods
 * count requests they cancelled, not requests they saw.
 */
export function cancelEntry(
  entry: TrackedRequest,
  reason: string | undefined,
): boolean {
  return cancelTrackedRequest(entry, reason) === 'cancelled';
}

/** As {@link cancelEntry}, saying why nothing was cancelled when nothing was. */
export function cancelTrackedRequest(
  entry: TrackedRequest,
  reason: string | undefined,
): RequestCancelResult {
  if (isEntrySettled(entry)) {
    return 'already_settled';
  }
  if (isEntryCancelled(entry)) {
    return 'already_cancelled';
  }
  // Reading the caller's signal can run their code - an `aborted` getter that cancels this
  // request through the client, or settles it - so the request is read again after it:
  // the cancel that landed there is the one that cancelled it, and this one counts none.
  if (isEntrySettled(entry)) {
    return 'already_settled';
  }
  if (entry.state === 'cancelled' || entry.abortController.signal.aborted) {
    return 'already_cancelled';
  }
  entry.state = 'cancelled';
  entry.abortController.abort(reason);
  return 'cancelled';
}

/**
 * Whether a tracked request is settled: its outcome decided, though its final observers
 * may still be running.
 */
function isEntrySettled(entry: TrackedRequest): boolean {
  return entry.state === 'completed' || entry.state === 'failed';
}

/**
 * Whether a tracked request was cancelled: by its own controller (a cancel here or from its
 * builder) or by the caller's signal, whose `aborted` is read guarded - unreadable is not
 * aborted.
 */
function isEntryCancelled(entry: TrackedRequest): boolean {
  return (
    entry.state === 'cancelled' ||
    entry.abortController.signal.aborted ||
    isSignalAbortedQuietly(entry.callerSignal)
  );
}
