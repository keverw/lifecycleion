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

The pass's result also reports them as still running, for example `Shutdown is still in progress for: app, db`. A second pass has to clean up after it: once a requester still running as the pass ended settles, the manager runs one follow-up shutdown that stops what was kept up (`armFollowUpShutdown()` in `internal/shutdown-pass.ts`, armed by any pass that leaves components up for startup or stop work, run each time such work settles, and put off while a bulk startup runs), and a logger exit behind such a pass runs its own (`beginLoggerExitFollowUpPass()`). The caller still sees two shutdowns where it asked for one.

## Proposal

A shutdown requested from inside a component's `start()` does not run yet. It is queued and runs once that start settles, as one normal shutdown. Settling here means the start's settlement `promise` resolves: `start()` has returned or thrown, and the automatic stop that follows a failed start has finished, so the queued shutdown never runs beside that cleanup. A start that times out is the exception, below.

- If the start throws, startup rolls back as usual, then the queued shutdown stops everything else.
- If the start returns, the queued shutdown runs right after.
- The shutdown never overlaps the start whose request queued it, once that start settles. Any other start still pending when it begins, including another that also requested a shutdown, is an ordinary pending start (question 3). A start that times out instead is abandoned as today, and its `start()` may still be running when the queued shutdown begins. What happens then follows the shutdown's options, as for any abandoned start: by default the pass reports `cleanup_incomplete` and keeps that start's dependencies up, `waitForAbandonedStarts` makes it wait for the start, and `allowStopWithPendingStarts` lets it stop them.

Either way the special cases that exist only for a requesting start can be deleted. [What It Removes](#what-it-removes) lists which go and which stay, since a requesting `stop()` and other paths still need some of them.

The handle call returns at once with a new code, for example `shutdown_deferred`. Awaiting the call is safe, since it does not wait for the shutdown. The example above keeps working: nothing has stopped when the call returns, so `db` is still up for the rest of the start.

## `onSettled`

`stopAllComponents()` and `restartAllComponents()` take a new option, `onSettled`, a callback the manager runs once with the final result of the operation the request ended up in:

```typescript
async start() {
  if (badConfig) {
    this.lifecycle.stopAllComponents({
      onSettled: (result) => {
        if (!result.success) {
          console.error(result.reason);
        }
      },
    });

    return;
  }
}
```

| Reply | When `onSettled` runs |
| --- | --- |
| `shutdown_deferred` (requested inside `start()`) | Once the queued shutdown finishes |
| `already_in_progress` (a shutdown already running) | Once that running shutdown finishes, with its result |
| A normal call that runs now | When it finishes, with the same result the call returns |
| A refusal that begins nothing (`invalid_options`, `partial_state` and the like), when `onSettled` is a function | Once, with that refusal, in a microtask the manager queues just before the call returns. There is no operation to hold it, so it runs after the call has returned and before code awaiting the call resumes. |

- **Nothing to await or return.** A callback cannot be awaited by accident, so a hook cannot deadlock on the shutdown it asked for. It is safe from any hook, including a `stop()` that asks while a shutdown is already running.
- **Tied to the request.** The manager keeps the callbacks in a list on the running or queued operation, calls each once when it finishes, and drops the list. There is no unsubscribe and nothing left behind.
- **Runs after the operation is done.** Callbacks run once the operation has finished and released its latch, so one that requests another shutdown begins a new one rather than joining the old. The manager does not wait on a callback that returns a promise.
- **Its own copy.** Each callback gets its own copy of the result in which every plain object and array is new, at every level: the result itself, a restart result's nested `shutdownResult` and `startupResult`, their lists such as `stoppedComponents` and `startedComponents`, and the entries in them such as stall records. Only error objects are shared, since errors are not cloned. One callback cannot change what another callback, the caller or `getLastShutdownResult()` sees, apart from mutating a shared error. A small helper beside `copyShutdownResult()` does it by walking every plain object and array it finds rather than naming fields, so a field added later is not missed. Results hold only plain objects, arrays, primitives and errors, built by the manager with no cycles, getters or proxies, so the walk needs no other rules.
- **Typed by the request.** Several requests can share one queued operation, but each callback gets its own request's result type: a shutdown result for `stopAllComponents()`, a restart result for `restartAllComponents()`.
- **Errors are contained.** A callback that throws or rejects is caught and reported through the library's safe-callback helper, as other callbacks are. It cannot change the result or end the process.
- **Not a success signal.** It runs for a shutdown that failed, timed out or left a stall too, so it checks `result.success` before assuming teardown succeeded.

A normal call still returns the final result, so code outside the hooks can await it. A caller refused with `already_in_progress` that passed no `onSettled` has only the event and `getLastShutdownResult()`: the final result is emitted as `lifecycle-manager:shutdown-completed` and kept in `getLastShutdownResult()`.

## Questions to Settle

1. **What counts as inside `start()`.** One rule, by the component's state: a request through the component's handle is deferred while that component's start is pending and its automatic `stop()` has not begun, wherever in the component's code it came from. Once a late start's automatic `stop()` has begun, the component is stopping, so its requests run at once like any stop's, before or after an `await` in that stop. Deferring a timer's request is harmless: it waits a little longer. A call to the manager's own `stopAllComponents()` has no handle to go by, so only one from the start's synchronous part is recognized, through `invokingStarts`, whose marks record whether `start()` or the automatic `stop()` made them, and only a `start()` mark defers. After an `await` a manager call cannot be recognized, so the docs say to use the handle from `start()`. Decide whether an unrecognized manager call from a start is left to wait on that start (bounded by its timeout) or refused.
2. **Several requests.** Every request made while a shutdown is queued folds into it. Each caller gets the deferred reply (`shutdown_deferred` for a stop, the restart's own deferred code for a restart, question 7), and each `onSettled` runs once the shared operation finishes. The first request's options win. Later requests' options, apart from their `onSettled`, are ignored, as they are today for a request refused with `already_in_progress`. A stop folded into a queued restart turns it into a stop, so the application stays down. A restart folded into a queued stop is a stop.
3. **Which start it waits for.** The queued shutdown runs once the start that requested it settles. Another start that also requested one, or is otherwise still pending, is then an ordinary pending start, waited for or not by the usual options. Confirm this is enough.
4. **A start that never settles.** The start's own timeout bounds the wait. Once it passes, the start is abandoned as usual and the queued shutdown runs. Decide what a start with no timeout does.
5. **A running `startAllComponents()`.** Queuing a shutdown should stop the startup from starting more components after the requesting start settles, then roll it back or let the shutdown stop what started. Pick one and say how the startup result reports it.
6. **Requests from outside while one is queued.** A shutdown requested by the manager's `stopAllComponents()`, a signal or the logger exit hook while one is queued begins at once as today, and the queued request joins it: its `onSettled` runs with that shutdown's result. Check that this cannot reintroduce the deadlock with the requesting start.
7. **Restart.** `restartAllComponents()` requested from inside `start()` is deferred the same way and runs its stop phase, then starts again. Its `onSettled` gets a restart result, carrying the startup outcome as today. A restart turned into a stop (question 2) gives its callers a restart result whose startup was skipped, with a code saying a stop request canceled it. Name that code. A deferred restart answers with its own deferred code on a restart result, since a restart does not return a shutdown result. Name it too. A restart refused with `already_in_progress` still returns at once, as today. Its `onSettled` runs once the running shutdown finishes, with a restart result saying its startup was skipped.
8. **Logger exit hook.** An exit logged from the synchronous part of `start()` can be recognized and deferred. The hook waits internally for the queued shutdown before the exit commits, which is safe because the start is not waiting for the hook. After an `await`, the logger cannot tell the start's exit from any other, so the hook's shutdown runs as an outside shutdown: it waits for the start like any pending start (or not, under `allowStopWithPendingStarts`), and there is no deadlock because the start is not waiting for the exit. Test both, and `stop()` and `onShutdownForce()` callers, which are not deferred.
9. **Budget.** The queued shutdown uses the winning request's options, falling back to the manager's `shutdownOptions` as today. Its `timeoutMS` is counted from when the queued shutdown begins, not from the request.
10. **Types and changelog.** Add `shutdown_deferred` to the stop result codes, the restart's own deferred code and the stop-canceled startup code (question 7) to the restart codes, and `onSettled` to the stop and restart options. The deferral is a behavior change and the new codes widen the result types, so the changelog marks it `**BREAKING:**`. `onSettled` itself is additive. A restart result has no top-level `code` today, only those of its nested shutdown and startup results, so decide whether deferral adds a top-level `code` (the lean) or answers with placeholder nested results that say neither phase has run.
11. **Validating and reading `onSettled`.** On the ordinary path `onSettled` is read first, before the other options are validated, so a valid callback is told about an `invalid_options` refusal of, say, `{ timeoutMS: NaN, onSettled }`. A non-function `onSettled` is itself refused as `invalid_options`, as other mistyped options are. The `already_in_progress` reply is decided before any options are read, and that stays: for a refused `stopAllComponents()`, record the stay-down request and capture the running pass first, then read `onSettled` alone, so a throwing getter cannot lose the request. A refused `restartAllComponents()` records no stay-down request, as today, so the running restart may still start again. On that path a non-function `onSettled` is reported and ignored, and a getter that throws is reported too, while the caller still gets `already_in_progress` rather than `operation_crashed`, since the reply is already decided. On the ordinary path an `onSettled` getter that throws is answered `operation_crashed`, as other throwing option getters are, and no callback runs.
12. **`onSettled` in `shutdownOptions`.** Whether the manager-wide defaults may carry one, or it stays per call. Per call is simpler and keeps it tied to the request.

## What It Removes

Only the parts that exist for a request made from `start()` itself go. Once it lands, delete the pass's exemption for such a request (the requesting start is no longer joined around, since the pass begins only after it settles), the dependencies kept up for it, the pass's initial yield for an immediately rejecting requesting start, and their tests and docs. In [lifecycle-review-followups.md](lifecycle-review-followups.md), "Dependencies of a Stall That Arises During the Initial Yield" then goes away, and "Requester Marks Tied to One Request" shrinks to the stop requester marks.

These stay, because other paths still need them:

- `invokingStarts`, which recognizes a request from a start's synchronous part. Its marks now record whether `start()` or the start's automatic `stop()` made them, and a mark from `start()` defers the request rather than exempting it.
- `requestingStarts` for a start whose automatic `stop()` requests a shutdown while that start is unfinished. That request comes from a stop, so it is not deferred, and the pass must still not wait on the start that owns the stop (`stop-hook-requests-shutdown.test.ts` covers it).
- The requester exemption for a `stop()` or `onShutdownForce()` that requests its own shutdown, and the dependencies kept up for it. Deferring does not apply there: the request comes from a stop the pass would otherwise wait for.
- Late warnings, which also cover dependencies released mid-pass by a held stall or an abandoned start, and the kept-up dependencies of a requesting stop.
- The logger exit hook's `isLoggerExitShutdownCall` mark, which still keeps an exit logged from `stop()` or `onShutdownForce()` from counting that hook as its requester.
- The requester side of the follow-up shutdown (`armFollowUpShutdown()`) and the logger exit's follow-up (`beginLoggerExitFollowUpPass()`), for a requesting `stop()` or `onShutdownForce()`, which still keeps its dependencies up. For a request from `start()` neither is needed any more: the deferred shutdown runs once that start has settled, so it stops everything itself. Drop the `start()` cases from their tests (`requester-follow-up.test.ts`, `requester-follow-up.integration.test.ts`, `logger-exit-from-hook.test.ts`).

## Docs

- In `docs/lifecycle-manager.md`, replace the section on shutdowns requested from `start()` with the deferred behavior and `onSettled`, and document `onSettled` under `stopAllComponents(options?)` and `restartAllComponents(options?)`.
- Recommend throwing from `start()` as the way to abort startup: startup fails and rolls back what it started. Requesting a shutdown is for when the whole application must stop.

## Tests

- The `app` and `db` example ends with both stopped, by one shutdown that begins after the start settles, and the start's later `db.query` still runs.
- The same when the request is made synchronously and after an `await`, and when the start throws after the request or returns normally.
- Two requests from the same start, and from two starts, share one shutdown, and each `onSettled` runs once with the final result.
- A stop and a restart folded into one queued operation each get their own result type.
- A request refused with `already_in_progress`, from outside and from a `stop()` the pass is running, gets its `onSettled` once the running shutdown finishes.
- A normal call's `onSettled` gets the same result the call returns.
- A throwing and a rejecting `onSettled` are reported and change nothing else.
- A refusal that begins nothing runs `onSettled` once with that refusal. A non-function `onSettled` is refused as `invalid_options`, and on the `already_in_progress` path is reported and ignored, with the stay-down request still recorded for a refused stop. A throwing `onSettled` getter there still answers `already_in_progress`. A refused restart leaves the running restart free to start again. `{ timeoutMS: NaN, onSettled }` runs the callback with the `invalid_options` refusal.
- One callback that modifies its result, including pushing to one of its arrays or a stall record, or to a restart result's `startupResult` arrays or an entry of `failedOptionalComponents`, does not change what another callback, the caller or `getLastShutdownResult()` sees. Only a change to a shared error object is seen by all of them.
- A callback that requests a shutdown begins a new one.
- A start that never settles, bounded as chosen in question 4, and a timed-out requesting start under the default options, `waitForAbandonedStarts` and `allowStopWithPendingStarts`.
- A queued request joined by an outside shutdown, a signal and the logger exit hook (question 6).
- A deferred restart, and one turned into a stop (question 7).
- A manager call from the synchronous part of a start's automatic `stop()` is not deferred.
