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
- The shutdown never overlaps the start that asked for it, so the special cases listed above can be deleted.

The handle call returns at once with a new code, for example `shutdown_deferred`, and a `completion` promise that resolves with the final shutdown result. Like every public method, `completion` never rejects. The final result is also emitted as `lifecycle-manager:shutdown-completed` and kept in `getLastShutdownResult()`.

`start()` must not await `completion`: the shutdown waits for the start to settle, so the start would wait on itself until its own timeout gave up on it. From inside `start()`, request the shutdown, then return or throw. A start that wants to act on the result can attach `completion.then(...)` without awaiting it: the callback runs after the shutdown, when the component has already stopped. Code outside the start (a listener, another component, the application) can await `completion` normally. A promise covers both uses, so there is no separate callback option.

The example above keeps working: nothing has stopped when the call returns, so `db` is still up for the rest of the start.

## Questions to Settle

1. **What counts as inside `start()`.** A handle request while that component's start is pending is deferred, wherever in the component's code it came from. That is harmless: a timer's request waits a little longer. A call to the manager's own `stopAllComponents()` from the start's synchronous part can be recognized as today. After an `await` it cannot, so the docs say to use the handle from `start()`. Decide whether an unrecognized manager call from a start is left to wait on that start (bounded by its timeout) or refused.
2. **Several requests.** Every request made while a shutdown is queued folds into it. Each caller gets `shutdown_deferred` and the same `completion`. The first request's options win, as with a call that joins a running shutdown.
3. **Which start it waits for.** The queued shutdown runs once the start that requested it settles. Another start that also requested one, or is otherwise still pending, is then an ordinary pending start, waited for or not by the usual options. Confirm this is enough.
4. **A start that never settles.** The start's own timeout bounds the wait. Once it passes, the start is abandoned as usual and the queued shutdown runs. Decide what a start with no timeout does.
5. **A running `startAllComponents()`.** Queuing a shutdown should stop the startup from starting more components after the requesting start settles, then roll it back or let the shutdown stop what started. Pick one and say how the startup result reports it.
6. **Requests from outside while one is queued.** A shutdown requested by the manager's `stopAllComponents()`, a signal or the logger exit hook while one is queued begins at once as today, and the queued request joins it: its `completion` resolves with that shutdown's result. Check that this cannot reintroduce the deadlock with the requesting start.
7. **Restart.** `restartAllComponents()` requested from inside `start()` is deferred the same way and runs its stop phase, then starts again.
8. **Logger exit hook.** An exit logged from inside `start()` reaches the hook's `stopAllComponents()`, which is deferred. The hook awaits `completion` before the exit commits, which is safe because the start is not waiting for the hook. Test it with the synchronous part of `start()`, after an `await`, and with `stop()` and `onShutdownForce()` callers, which are not deferred.
9. **Budget.** The queued shutdown gets a fresh `timeoutMS` from the manager's `shutdownOptions` when it begins.
10. **Result type.** Add `shutdown_deferred` to the result codes and `completion` to the result type, marked `**BREAKING (types):**` in the changelog along with the behavior change.

## What It Removes

Once it lands, delete the requester exemption, kept-up dependencies and late warnings from `internal/shutdown-pass.ts` and `internal/shutdown-warning.ts`, the `isLoggerExitShutdownCall` mark, and their tests and docs. In [lifecycle-review-followups.md](lifecycle-review-followups.md), the items "Requester Marks Tied to One Request" and "Dependencies of a Stall That Arises During the Initial Yield" then go away. The state machine refactor gets smaller for the same reason.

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
