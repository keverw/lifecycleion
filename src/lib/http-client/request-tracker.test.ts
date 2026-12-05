import { describe, expect, test } from 'bun:test';
import { RequestTracker } from './request-tracker';
import type { TrackedRequest } from './request-tracker';

function makeEntry(overrides?: Partial<TrackedRequest>): TrackedRequest {
  return {
    requestID: 'req-1',
    clientID: 'client-1',
    state: 'pending',
    abortController: new AbortController(),
    ...overrides,
  };
}

describe('RequestTracker', () => {
  test('list reads each filter field once, not once per entry', () => {
    const tracker = new RequestTracker();
    tracker.add(makeEntry({ requestID: 'a' }));
    tracker.add(makeEntry({ requestID: 'b' }));
    let reads = 0;
    // A value on its first read and none after: read again for the comparison, it
    // would be checked as one and compared as the other, and list nothing.
    const filter = {
      get clientID(): string | undefined {
        return reads++ === 0 ? 'client-1' : undefined;
      },
    };

    expect(tracker.list(filter).count).toBe(2);
    expect(reads).toBe(1);
  });

  test('a cancel the caller signal makes while it is read is the only one counted', () => {
    const tracker = new RequestTracker();
    let didCancelInside = false;
    let insideCount = -1;
    // An `aborted` getter that cancels the request through the tracker, then answers
    // `false`: the outer cancel must see that and count nothing.
    const callerSignal = {
      get aborted(): boolean {
        if (!didCancelInside) {
          didCancelInside = true;
          insideCount = tracker.cancel('req-1', 'inner');
        }
        return false;
      },
    } as unknown as AbortSignal;
    const entry = makeEntry({ callerSignal });
    tracker.add(entry);

    expect(tracker.cancelAll('outer')).toBe(0);
    expect(insideCount).toBe(1);
    expect(entry.state).toBe('cancelled');
    expect(entry.abortController.signal.reason).toBe('inner');
  });

  describe('add / remove', () => {
    const listedIDs = (tracker: RequestTracker): string[] =>
      tracker.list().requests.map((request) => request.requestID);

    test('an added entry is listed', () => {
      const tracker = new RequestTracker();
      tracker.add(makeEntry());
      expect(listedIDs(tracker)).toEqual(['req-1']);
    });

    test('remove deletes the entry', () => {
      const tracker = new RequestTracker();
      tracker.add(makeEntry());
      tracker.remove('req-1');
      expect(listedIDs(tracker)).toEqual([]);
    });

    test('remove is a no-op for unknown requestID', () => {
      expect(() => new RequestTracker().remove('nope')).not.toThrow();
    });
  });

  describe('cancel', () => {
    test('sets state to cancelled and aborts the signal', () => {
      const tracker = new RequestTracker();
      const entry = makeEntry();
      tracker.add(entry);
      expect(tracker.cancel('req-1')).toBe(1);
      expect(entry.state).toBe('cancelled');
      expect(entry.abortController.signal.aborted).toBe(true);
    });

    test('returns 0 for unknown requestID', () => {
      expect(new RequestTracker().cancel('nope')).toBe(0);
    });

    test('passes reason to signal.reason when provided', () => {
      const tracker = new RequestTracker();
      const entry = makeEntry();
      tracker.add(entry);
      tracker.cancel('req-1', 'user_navigated_away');
      expect(entry.abortController.signal.reason).toBe('user_navigated_away');
    });

    test('signal.reason is default AbortError when no reason given', () => {
      const tracker = new RequestTracker();
      const entry = makeEntry();
      tracker.add(entry);
      tracker.cancel('req-1');
      expect(entry.abortController.signal.reason).not.toBe(undefined);
      expect(typeof entry.abortController.signal.reason).not.toBe('string');
    });
  });

  describe('cancelAll', () => {
    test('cancels every tracked request and returns the count', () => {
      const tracker = new RequestTracker();
      const a = makeEntry({ requestID: 'a' });
      const b = makeEntry({ requestID: 'b' });
      tracker.add(a);
      tracker.add(b);
      expect(tracker.cancelAll()).toBe(2);
      expect(a.state).toBe('cancelled');
      expect(b.state).toBe('cancelled');
      expect(a.abortController.signal.aborted).toBe(true);
      expect(b.abortController.signal.aborted).toBe(true);
    });

    test('returns 0 when tracker is empty', () => {
      expect(new RequestTracker().cancelAll()).toBe(0);
    });

    test('passes reason to all signals when provided', () => {
      const tracker = new RequestTracker();
      const a = makeEntry({ requestID: 'a' });
      const b = makeEntry({ requestID: 'b' });
      tracker.add(a);
      tracker.add(b);
      tracker.cancelAll('app_shutdown');
      expect(a.abortController.signal.reason).toBe('app_shutdown');
      expect(b.abortController.signal.reason).toBe('app_shutdown');
    });
  });

  describe('cancelOwn', () => {
    test('cancels only requests belonging to the given clientID and returns the count', () => {
      const tracker = new RequestTracker();
      const mine = makeEntry({ requestID: 'mine', clientID: 'client-a' });
      const other = makeEntry({ requestID: 'other', clientID: 'client-b' });

      tracker.add(mine);
      tracker.add(other);

      expect(tracker.cancelOwn('client-a')).toBe(1);
      expect(mine.state).toBe('cancelled');
      expect(other.state).toBe('pending');
    });

    test('returns 0 when no requests match the clientID', () => {
      const tracker = new RequestTracker();
      tracker.add(makeEntry({ requestID: 'a', clientID: 'c1' }));
      expect(tracker.cancelOwn('nobody')).toBe(0);
    });

    test('passes reason to matching signals', () => {
      const tracker = new RequestTracker();
      const mine = makeEntry({ requestID: 'mine', clientID: 'client-a' });
      const other = makeEntry({ requestID: 'other', clientID: 'client-b' });
      tracker.add(mine);
      tracker.add(other);
      tracker.cancelOwn('client-a', 'component_unmounted');
      expect(mine.abortController.signal.reason).toBe('component_unmounted');
      expect(other.abortController.signal.aborted).toBe(false);
    });
  });

  describe('cancelAllWithLabel', () => {
    test('cancels requests with matching label across all clients and returns the count', () => {
      const tracker = new RequestTracker();
      const labeled = makeEntry({
        requestID: 'a',
        clientID: 'c1',
        label: 'search',
      });

      const other = makeEntry({ requestID: 'b', clientID: 'c2', label: 'nav' });
      tracker.add(labeled);
      tracker.add(other);

      expect(tracker.cancelAllWithLabel('search')).toBe(1);
      expect(labeled.state).toBe('cancelled');
      expect(other.state).toBe('pending');
    });

    test('does not cancel requests with no label and returns 0', () => {
      const tracker = new RequestTracker();
      const unlabeled = makeEntry({ requestID: 'a' });
      tracker.add(unlabeled);
      expect(tracker.cancelAllWithLabel('search')).toBe(0);
      expect(unlabeled.state).toBe('pending');
    });

    test('passes reason to matching signals', () => {
      const tracker = new RequestTracker();
      const labeled = makeEntry({ requestID: 'a', label: 'upload' });
      const other = makeEntry({ requestID: 'b', label: 'nav' });
      tracker.add(labeled);
      tracker.add(other);
      tracker.cancelAllWithLabel('upload', 'quota_exceeded');
      expect(labeled.abortController.signal.reason).toBe('quota_exceeded');
      expect(other.abortController.signal.aborted).toBe(false);
    });
  });

  describe('cancelOwnWithLabel', () => {
    test('cancels only requests matching both clientID and label and returns the count', () => {
      const tracker = new RequestTracker();
      const match = makeEntry({
        requestID: 'a',
        clientID: 'c1',
        label: 'search',
      });
      const wrongClient = makeEntry({
        requestID: 'b',
        clientID: 'c2',
        label: 'search',
      });
      const wrongLabel = makeEntry({
        requestID: 'c',
        clientID: 'c1',
        label: 'nav',
      });
      tracker.add(match);
      tracker.add(wrongClient);
      tracker.add(wrongLabel);
      expect(tracker.cancelOwnWithLabel('c1', 'search')).toBe(1);
      expect(match.state).toBe('cancelled');
      expect(wrongClient.state).toBe('pending');
      expect(wrongLabel.state).toBe('pending');
    });

    test('returns 0 when no requests match', () => {
      const tracker = new RequestTracker();
      tracker.add(makeEntry({ requestID: 'a', clientID: 'c1', label: 'nav' }));
      expect(tracker.cancelOwnWithLabel('c1', 'search')).toBe(0);
    });

    test('passes reason to matching signals', () => {
      const tracker = new RequestTracker();
      const match = makeEntry({
        requestID: 'a',
        clientID: 'c1',
        label: 'search',
      });
      const other = makeEntry({ requestID: 'b', clientID: 'c1', label: 'nav' });
      tracker.add(match);
      tracker.add(other);
      tracker.cancelOwnWithLabel('c1', 'search', 'stale_query');
      expect(match.abortController.signal.reason).toBe('stale_query');
      expect(other.abortController.signal.aborted).toBe(false);
    });
  });

  describe('list', () => {
    test('returns all requests with no filter', () => {
      const tracker = new RequestTracker();
      tracker.add(makeEntry({ requestID: 'a' }));
      tracker.add(makeEntry({ requestID: 'b' }));
      const result = tracker.list();
      expect(result.count).toBe(2);
      expect(result.requests.map((r) => r.requestID)).toEqual(
        expect.arrayContaining(['a', 'b']),
      );
    });

    test('filters by clientID', () => {
      const tracker = new RequestTracker();
      tracker.add(makeEntry({ requestID: 'a', clientID: 'c1' }));
      tracker.add(makeEntry({ requestID: 'b', clientID: 'c2' }));
      const result = tracker.list({ clientID: 'c1' });
      expect(result.count).toBe(1);
      expect(result.requests[0].requestID).toBe('a');
    });

    test('filters by label', () => {
      const tracker = new RequestTracker();
      tracker.add(makeEntry({ requestID: 'a', label: 'search' }));
      tracker.add(makeEntry({ requestID: 'b', label: 'nav' }));
      const result = tracker.list({ label: 'search' });
      expect(result.count).toBe(1);
      expect(result.requests[0].requestID).toBe('a');
    });

    test('an empty label or clientID filter matches only that value, as cancelAllWithLabel does', () => {
      const tracker = new RequestTracker();
      tracker.add(makeEntry({ requestID: 'a', clientID: '', label: '' }));
      tracker.add(makeEntry({ requestID: 'b', clientID: 'c1', label: 'nav' }));

      expect(
        tracker.list({ label: '' }).requests.map((r) => r.requestID),
      ).toEqual(['a']);
      expect(
        tracker.list({ clientID: '' }).requests.map((r) => r.requestID),
      ).toEqual(['a']);
    });

    test('a null label or clientID filter is no filter', () => {
      const tracker = new RequestTracker();
      tracker.add(makeEntry({ requestID: 'a', clientID: 'c1', label: 'nav' }));

      expect(tracker.list({ label: null } as never).count).toBe(1);
      expect(tracker.list({ clientID: null } as never).count).toBe(1);
    });

    test('filters by both clientID and label', () => {
      const tracker = new RequestTracker();
      tracker.add(
        makeEntry({ requestID: 'a', clientID: 'c1', label: 'search' }),
      );
      tracker.add(makeEntry({ requestID: 'b', clientID: 'c1', label: 'nav' }));
      tracker.add(
        makeEntry({ requestID: 'c', clientID: 'c2', label: 'search' }),
      );
      const result = tracker.list({ clientID: 'c1', label: 'search' });
      expect(result.count).toBe(1);
      expect(result.requests[0].requestID).toBe('a');
    });

    test('returns count 0 and empty array when nothing matches', () => {
      const tracker = new RequestTracker();
      const result = tracker.list({ clientID: 'nobody' });
      expect(result.count).toBe(0);
      expect(result.requests).toEqual([]);
    });

    test('exposed RequestInfo omits abortController', () => {
      const tracker = new RequestTracker();
      tracker.add(
        makeEntry({ requestID: 'a', clientID: 'client-x', label: 'x' }),
      );
      const [info] = tracker.list().requests;
      expect(info).toEqual({
        requestID: 'a',
        clientID: 'client-x',
        label: 'x',
        state: 'pending',
      });
      expect((info as any).abortController).toBeUndefined();
    });
  });
});
