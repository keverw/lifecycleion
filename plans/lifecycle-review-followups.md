# Plan: Lifecycle Manager Follow-Ups From the PR #35 Reviews

Status: not started. Do it after PR #35 has merged, on a new branch from main (for example `lifecycle-review-followups`). The first three are easier after the [state machine refactor](lifecycle-state-machine.md). The last adds tests only.

## Stop Tokens Kept Across Failed Force Retries

Each force retry of a stalled component keeps the token of the attempt it continues (`stalledStopEarlierTokens` in `internal/component-stop.ts`), so a late success of any earlier attempt still clears the stall. A review counted 99 tokens after 100 failed retries of one component. An attempt whose hook has already settled cannot finish late, so its token can be dropped once its hook settles. Keep only the tokens of attempts whose hooks are still pending, and add a test that the set stays bounded under repeated failures.

## Timed-Out Shutdown Passes Kept by a Start That Never Settles

With `waitForAbandonedStarts: true` and a start that never settles, each shutdown pass that times out stays reachable through the reactions `waitUnlessHalted()` (in `internal/shutdown-pass.ts`) attached to that start's promise. A review kept 90 passes alive after 90 retries, and they were collected only once the start settled. Same retention problem as the stop tokens above: let an expired pass detach its waiter, or share one settlement subscription that releases each pass when it ends, and add a `WeakRef` test that an expired pass is collectible while the start is still pending.

## Protected Dependencies Rebuilt for Every Stop Candidate

`refreshProtectedDependencies()` in `internal/shutdown-pass.ts` rebuilds the whole protected set for each component the pass considers. With one abandoned start at the end of a long dependency chain, the reads grow with the square of the chain's length: a review measured about 322,000 dependency reads for 400 components, and a 600-component chain used up a 100 ms budget. Build the set once per pass and refresh it only when a start or a cleanup that owns dependencies changes, then add a test that counts the reads.

## Tests for the Rare Exit-Hook Branches

Several branches in `src/lib/lifecycle-manager/internal/logger-exit-hook.ts` have no test: the superseded-lead branches in `waitForRunningShutdown` and after the "stopping components" log line, and `proceedWithLoggerExit` for an exit already `completed`, along with its `'finishing'` arm. The escalation settlement retry in `internal/shutdown-pass.ts` has none either. Neither has the documented refusal of a start while the logger `isFinishingExit` without the hook, though a probe shows it works. Add a test for each, starting with the `isFinishingExit` refusal, since it is a documented rule.

## Requester Marks Tied to One Request

A handle request's requester marks (`requestingComponents`, and `invokingStarts` for a start's synchronous part) are global while they are set. Two cases let an unrelated pass read them: an override of `stopAllComponents()` or `restartAllComponents()` that awaits before forwarding keeps them until its request settles, and a getter, sink or `onForceShutdown` that begins a second shutdown while a handle call is still deciding lets that second pass capture the marks of a call that is then refused. Either way that pass neither joins nor aborts the start, and keeps its dependencies up. The logger exit hook's no-requester mark (`isLoggerExitShutdownCall`) has the same limits: an override of `stopAllComponents()` that awaits before forwarding misses it, so its pass can capture a handle request's marks, and a sink, `log` listener or `exit-called` listener that begins a shutdown before the hook runs begins a pass that counts the logging hook as its requester, which the hook then waits for. So does a plain `stopAllComponents()` from `onForceShutdown` or another callback reached inside the hook's own call: the mark went to that call, and the nested pass, which the exit then waits for, records the logging hook. Fix by handing the marks to the pass the request itself begins, rather than to whichever pass reads them first. Likely part of the state machine refactor, which tracks the operation that owns each component.

## Rollback of a Kept-Up Late Start Absent From the Startup Order

In `internal/startup-orchestration.ts`, a late start the rollback keeps up for a dependent, but that is not in this startup's order, sorts as the newest name, so the rollback tries it before its dependent. That stop is refused with `has_running_dependents`, the dependent then stops, and the round loop ends because `keptLateStarts` did not grow, leaving the late start running. Rerun a round when a refused stop's dependents have since stopped, or order kept-up names after their dependents. Needs a test that builds a kept-up late start outside the startup's order.

## Dependencies of a Stall That Arises During the Initial Yield

Under `haltOnStall`, `heldStalls` is built before the pass yields for an immediately rejecting requester. A stall recorded during that yield is not warned, but its dependencies are: they get `onShutdownWarning()` and are then held, as the loop adds the stall to `heldStalls`. Recompute the held stalls after the yield, or fold this into the state machine's warning rule.

## Logger "Settled On" Line Before Normalization

In simulated mode, when `process.exit` reappears before commit, the console can print `Logger exit code settled on 400` followed by a line correcting it to 1. Print the normalized code once.

## `requestedCode` Leaves Out Getter-Folded Exit Codes

An `endsProcessOnExit` getter that calls `exit(5)` while `logger.exit(7)` reads it folds its request into the exit (`recordModeReadRequests()` in `src/lib/logger/index.ts`), and the exit settles on 5, but the `requestedCode` handed to the `beforeExit` callback stays 7: that path does not set `_absorbedExitCode` as the listener path does. Design Scope supports these getter requests, so set it there too, with a test asserting `requestedCode`.
