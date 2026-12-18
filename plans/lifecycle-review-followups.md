# Plan: Lifecycle Manager Follow-Ups From the PR #35 Reviews

Status: not started. Do it after PR #35 has merged, on a new branch from main (for example `lifecycle-review-followups`). The first item needs the owner to decide the behavior. The next two are easier after the [state machine refactor](lifecycle-state-machine.md). The last adds tests only.

## Shutdown Warnings for Dependencies a Pass Keeps Running

When a component's `start()` awaits a shutdown through its `lifecycle` handle, the pass keeps that start's dependencies running, since the start may still use them. The warning phase still calls their `onShutdownWarning()` hooks. A hook that stops accepting work there can leave a dependency unusable while the start or its cleanup still needs it.

Decide whether the warning phase should skip a component the pass will keep running, and report it as skipped with a reason, or whether a warning still means "a shutdown has begun" for every component. Document the choice either way, and test it.

## Stop Tokens Kept Across Failed Force Retries

Each force retry of a stalled component keeps the token of the attempt it continues (`stalledStopEarlierTokens` in `internal/component-stop.ts`), so a late success of any earlier attempt still clears the stall. A review counted 99 tokens after 100 failed retries of one component. An attempt whose hook has already settled cannot finish late, so its token can be dropped once its hook settles. Keep only the tokens of attempts whose hooks are still pending, and add a test that the set stays bounded under repeated failures.

## Timed-Out Shutdown Passes Kept by a Start That Never Settles

With `waitForAbandonedStarts: true` and a start that never settles, each shutdown pass that times out stays reachable through the reactions `waitUnlessHalted()` (in `internal/shutdown-pass.ts`) attached to that start's promise. A review kept 90 passes alive after 90 retries, and they were collected only once the start settled. Same retention problem as the stop tokens above: let an expired pass detach its waiter, or share one settlement subscription that releases each pass when it ends, and add a `WeakRef` test that an expired pass is collectible while the start is still pending.

## Protected Dependencies Rebuilt for Every Stop Candidate

`refreshProtectedDependencies()` in `internal/shutdown-pass.ts` rebuilds the whole protected set for each component the pass considers. With one abandoned start at the end of a long dependency chain, the reads grow with the square of the chain's length: a review measured about 322,000 dependency reads for 400 components, and a 600-component chain used up a 100 ms budget. Build the set once per pass and refresh it only when a start or a cleanup that owns dependencies changes, then add a test that counts the reads.

## Tests for the Rare Exit-Hook Branches

Several branches in `src/lib/lifecycle-manager/internal/logger-exit-hook.ts` have no test: the superseded-lead branches in `waitForRunningShutdown` and after the "stopping components" log line, and `proceedWithLoggerExit` for an exit already `completed`, along with its `'finishing'` arm. The escalation settlement retry in `internal/shutdown-pass.ts` has none either. Neither has the documented refusal of a start while the logger `isFinishingExit` without the hook, though a probe shows it works. Add a test for each, starting with the `isFinishingExit` refusal, since it is a documented rule.
