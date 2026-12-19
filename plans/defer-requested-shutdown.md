# Plan: Defer a Shutdown Requested From Inside `start()`

Status: not started. Do it after PR #35 has merged, on a new branch from main (for example `defer-requested-shutdown`), before the state machine refactor. Breaking, so it ships with 0.2.0.

## Problem

A component's `start()` can ask for a shutdown through its own handle:

```typescript
async start() {
  await this.db.connect();
  if (badConfig) {
    await this.lifecycle.stopAllComponents();
    await this.db.query('...'); // still uses db
  }
}
```

Today the shutdown runs while that start is still running. The pass cannot wait for the start, since the start is waiting for the pass, so the manager carries a set of special cases to avoid a deadlock:

- the requester exemption: the pass neither joins nor aborts the requesting start (`requestingStarts`, `requestingComponents`, `invokingStarts`)
- kept-up dependencies: the requesting component's dependencies stay running for the start to use
- late warnings for kept-up components released mid-pass
- the logger exit hook's no-requester mark (`isLoggerExitShutdownCall`)
- the guess that any handle call made while the start is pending, from a timer for example, is the start's own

The result also leaves things running, for example `Shutdown is still in progress for: app, db`, and nothing stops them afterward.

## Proposal

A shutdown requested from inside a component's `start()` does not run yet. It is queued and runs once that start settles, as one normal shutdown.

- If the start throws, startup rolls back as usual, then the queued shutdown stops everything else.
- If the start returns, the queued shutdown runs right after.
- The shutdown never overlaps a start that asked for it and settles. A start that times out instead is abandoned as today: its `start()` may still be running when the queued shutdown begins, which then reports `cleanup_incomplete` and keeps that start's dependencies up, as a pass does now for an abandoned start. Either way the special cases that exist only for a requesting start can be deleted. [What It Removes](#what-it-removes) lists which go and which stay, since a requesting `stop()` and other paths still need some of them.

The handle call returns at once with a new code, for example `shutdown_deferred`, and a `completion` promise that resolves with the final shutdown result. Like every public method, `completion` never rejects. The final result is also emitted as `lifecycle-manager:shutdown-completed` and kept in `getLastShutdownResult()`.

`start()` must not await `completion`: the shutdown waits for the start to settle, so the start would wait on itself until its own timeout gave up on it. From inside `start()`, request the shutdown, then return or throw. A start that wants to act on the result can attach `completion.then(...)` without awaiting it: the callback runs after the shutdown has finished. That does not mean everything stopped, since a shutdown can time out or leave a stall, so the callback checks the result before assuming teardown succeeded. The rule is the same for every lifecycle hook, not only the requesting start: never await `completion` inside a `start()`, `stop()`, `onShutdownForce()` or any other hook, because the shutdown may be waiting for that very component. Code the shutdown does not wait on (a listener, the application, a signal handler) can await it normally. A promise covers both uses, so there is no separate callback option.

The example above keeps working: nothing has stopped when the call returns, so `db` is still up for the rest of the start.

## `completion` on `already_in_progress`

A shutdown request made while a shutdown is already running is refused at once with `success: false` and `code: 'already_in_progress'`. That reply gets the same `completion` promise, resolving with the running shutdown's result once it finishes, so every shutdown request answers the same way: a reply right away, and `completion` for the real result. It is added to the result type only, so it is not breaking at runtime.

The same rule applies: never await `completion` inside a lifecycle hook, since the running shutdown may be waiting for that component. `completion.then(...)` is fine anywhere.

## Questions to Settle

1. **What counts as inside `start()`.** A handle request while that component's start is pending is deferred, wherever in the component's code it came from. That is harmless: a timer's request waits a little longer. A call to the manager's own `stopAllComponents()` from the start's synchronous part can be recognized as today. After an `await` it cannot, so the docs say to use the handle from `start()`. Decide whether an unrecognized manager call from a start is left to wait on that start (bounded by its timeout) or refused.
2. **Several requests.** Every request made while a shutdown is queued folds into it. Each caller gets `shutdown_deferred` and the same `completion`. The first request's options win. Later requests' options are ignored, as they are today for a request refused with `already_in_progress`. A stop folded into a queued restart turns it into a stop, so the application stays down. A restart folded into a queued stop is a stop.
3. **Which start it waits for.** The queued shutdown runs once the start that requested it settles. Another start that also requested one, or is otherwise still pending, is then an ordinary pending start, waited for or not by the usual options. Confirm this is enough.
4. **A start that never settles.** The start's own timeout bounds the wait. Once it passes, the start is abandoned as usual and the queued shutdown runs. Decide what a start with no timeout does.
5. **A running `startAllComponents()`.** Queuing a shutdown should stop the startup from starting more components after the requesting start settles, then roll it back or let the shutdown stop what started. Pick one and say how the startup result reports it.
6. **Requests from outside while one is queued.** A shutdown requested by the manager's `stopAllComponents()`, a signal or the logger exit hook while one is queued begins at once as today, and the queued request joins it: its `completion` resolves with that shutdown's result. Check that this cannot reintroduce the deadlock with the requesting start.
7. **Restart.** `restartAllComponents()` requested from inside `start()` is deferred the same way and runs its stop phase, then starts again. Its `completion` resolves with a restart result, carrying the startup outcome as today, while a stop request's resolves with a shutdown result: `completion` matches the request, even when several share one queued operation. A restart turned into a stop (question 2) resolves its callers with a restart result whose startup was skipped, with a code saying a stop request canceled it. Name that code.
8. **Logger exit hook.** An exit logged from the synchronous part of `start()` can be recognized and deferred. The hook awaits `completion` before the exit commits, which is safe because the start is not waiting for the hook. After an `await`, the logger cannot tell the start's exit from any other, so the hook's shutdown runs as an outside shutdown: it waits for the start like any pending start (or not, under `allowStopWithPendingStarts`), and there is no deadlock because the start is not waiting for the exit. Test both, and `stop()` and `onShutdownForce()` callers, which are not deferred.
9. **Budget.** The queued shutdown uses the winning request's options, falling back to the manager's `shutdownOptions` as today. Its `timeoutMS` is counted from when the queued shutdown begins, not from the request.
10. **Result type.** Add `shutdown_deferred` to the result codes and `completion` to the result type, set on `shutdown_deferred` and `already_in_progress` replies, marked `**BREAKING (types):**` in the changelog along with the behavior change.
11. **Restart replies.** Whether a `restartAllComponents()` refused because a shutdown is running gets `completion` too, resolving with that shutdown's result.

## Possible Follow-Up: Warn When a Start Likely Awaited Its Own Shutdown

The manager cannot see an `await`, but it can catch the usual result of one. When a component's `start()` times out while a shutdown it requested is still queued waiting for that start, log a warning such as "app's start() timed out while its requested shutdown was waiting for it. Did it await `completion`?". The check runs once, at the start's timeout. Decide after the main change whether it is worth adding, and whether the same check fits a `stop()` that times out while a shutdown it requested is still running.

## What It Removes

Only the parts that exist for a request made from `start()` itself go. Once it lands, delete the pass's exemption for such a request (the requesting start is no longer joined around, since the pass begins only after it settles), the dependencies kept up for it, the pass's initial yield for an immediately rejecting requesting start, and their tests and docs. In [lifecycle-review-followups.md](lifecycle-review-followups.md), "Dependencies of a Stall That Arises During the Initial Yield" then goes away, and "Requester Marks Tied to One Request" shrinks to the stop requester marks.

These stay, because other paths still need them:

- `invokingStarts`, which recognizes a request from a start's synchronous part. It now marks that request to be deferred rather than exempted.
- `requestingStarts` for a start whose automatic `stop()` requests and awaits a shutdown while that start is unfinished. That request comes from a stop, so it is not deferred, and the pass must still not wait on the start that owns the stop (`stop-hook-requests-shutdown.test.ts` covers it).

- The requester exemption for a `stop()` or `onShutdownForce()` that requests and awaits its own shutdown, and the dependencies kept up for it. Deferring does not apply there: the request comes from a stop the pass would otherwise wait for.
- Late warnings, which also cover dependencies released mid-pass by a held stall or an abandoned start, and the kept-up dependencies of a requesting stop.
- The logger exit hook's `isLoggerExitShutdownCall` mark, which still keeps an exit logged from `stop()` or `onShutdownForce()` from counting that hook as its requester.

## Docs

- In `docs/lifecycle-manager.md`, replace the section on shutdowns requested from `start()` with the deferred behavior, the `completion` promise, and the rule not to await it inside `start()`.
- Recommend throwing from `start()` as the way to abort startup: startup fails and rolls back what it started. Requesting a shutdown is for when the whole application must stop.

## Tests

- The `app` and `db` example ends with both stopped, by one shutdown that begins after the start settles, and the start's later `db.query` still runs.
- The same when the request is made synchronously and after an `await`, and when the start throws after the request or returns normally.
- Two requests from the same start, and from two starts, share one shutdown and one `completion`.
- Awaiting `completion` from a listener resolves with the final result. A `completion.then(...)` attached inside `start()` runs once the shutdown has finished. Awaiting it inside `start()` waits until the start timeout, then the shutdown runs.
- A start that never settles, bounded as chosen in question 4.
- A queued request joined by an outside shutdown, a signal and the logger exit hook (question 6).
- A deferred restart (question 7).
- A request refused with `already_in_progress` gets a `completion` that resolves with the running shutdown's result, from outside and from a `stop()` the pass is running.
