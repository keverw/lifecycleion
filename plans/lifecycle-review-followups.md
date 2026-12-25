# Plan: Lifecycle Manager Follow-Ups From the PR #35 Reviews

Status: not started. Do it after PR #35 has merged, on a new branch from main (for example `lifecycle-review-followups`). The first three are easier after the [state machine refactor](lifecycle-state-machine.md). One section, on the exit-hook branches, adds tests only.

## Stop Tokens Kept Across Failed Force Retries

Each force retry of a stalled component keeps the token of the attempt it continues (`stalledStopEarlierTokens` in `internal/component-stop.ts`), so a late success of any earlier attempt still clears the stall. A review counted 99 tokens after 100 failed retries of one component. An attempt whose hook has already settled cannot finish late, so its token can be dropped once its hook settles. Keep only the tokens of attempts whose hooks are still pending, and add a test that the set stays bounded under repeated failures.

## Timed-Out Shutdown Passes Kept by a Start That Never Settles

With `waitForAbandonedStarts: true` and a start that never settles, each shutdown pass that times out stays reachable through the reactions `waitWithinDeadline()` (in `internal/shutdown-pass.ts`) attached to that start's promise. A review kept 90 passes alive after 90 retries, and they were collected only once the start settled. Same retention problem as the stop tokens above: let an expired pass detach its waiter, or share one settlement subscription that releases each pass when it ends, and add a `WeakRef` test that an expired pass is collectible while the start is still pending.

## Protected Dependencies Rebuilt for Every Stop Candidate

`refreshProtectedDependencies()` in `internal/shutdown-pass.ts` rebuilds the whole protected set for each component the pass considers. With one abandoned start at the end of a long dependency chain, the reads grow with the square of the chain's length: a review measured about 322,000 dependency reads for 400 components, and a 600-component chain used up a 100 ms budget. Build the set once per pass and refresh it only when a start or a cleanup that owns dependencies changes, then add a test that counts the reads.

## Tests for the Rare Exit-Hook Branches

Several branches in `src/lib/lifecycle-manager/internal/logger-exit-hook.ts` have no test: the superseded-lead branches in `waitForRunningShutdown` and after the "stopping components" log line, and `proceedWithLoggerExit` for an exit already `completed`, along with its `'finishing'` arm. The escalation settlement retry in `internal/shutdown-pass.ts` has none either. Add a test for each.

## Requester Marks Tied to One Request

A handle request's requester marks (`requestingComponents`, and `invokingStarts` for a start's synchronous part) are global while they are set. Two cases let an unrelated pass read them: an override of `stopAllComponents()` or `restartAllComponents()` that awaits before forwarding keeps them until its request settles, and a getter, sink or `onForceShutdown` that begins a second shutdown while a handle call is still deciding lets that second pass capture the marks of a call that is then refused. Either way that pass neither joins nor aborts the start, and keeps its dependencies up. The logger exit hook's no-requester mark (`isLoggerExitShutdownCall`) has the same limits: an override of `stopAllComponents()` that awaits before forwarding misses it, so its pass can capture a handle request's marks, and a sink, `log` listener or `exit-called` listener that begins a shutdown before the hook runs begins a pass that counts the logging hook as its requester, which the hook then waits for. So does a plain `stopAllComponents()` from `onForceShutdown` or another callback reached inside the hook's own call: the mark went to that call, and the nested pass, which the exit then waits for, records the logging hook. Fix by handing the marks to the pass the request itself begins, rather than to whichever pass reads them first. Likely part of the state machine refactor, which tracks the operation that owns each component.

## Dependencies of a Stall That Arises During the Initial Yield

Under `keepStuckDependencies`, the stalls left as found are read before the pass yields for an immediately rejecting requester. A stall recorded during that yield is not warned, but its dependencies are: they get `onShutdownWarning()` and are then kept up. Read those stalls after the yield, or fold this into the state machine's warning rule.

## Logger "Settled On" Line Before Normalization

In simulated mode, when `process.exit` reappears before commit, the console can print `Logger exit code settled on 400` followed by a line correcting it to 1. Print the normalized code once.

## `requestedCode` Leaves Out Getter-Folded Exit Codes

An `endsProcessOnExit` getter that calls `exit(5)` while `logger.exit(7)` reads it folds its request into the exit (`recordModeReadRequests()` in `src/lib/logger/index.ts`), and the exit settles on 5, but the `requestedCode` handed to the `beforeExit` callback stays 7: that path does not set `_absorbedExitCode` as the listener path does. Design Scope supports these getter requests, so set it there too, with a test asserting `requestedCode`.

## Exit Requested by a Getter While `exit()` Is Replaced

When a subclass replaces `exit()` with one that suppresses the request, a log entry's `exitCode` still reads `endsProcessOnExit`. If that getter calls `super.exit(5)`, `reserveEntryExit()` in `src/lib/logger/index.ts` folds the request into the pending exit, but no `exit()` follows to run it: `isPendingExit` stays `true`, `didExit` stays `false`, and a later exit takes on the leftover code. Run the getter's request as an exit of its own when the entry's is suppressed, with a test that the exit completes.

## Components Left Up After a Shutdown Runs Out of Budget

Two cases end with components up, no work pending and no follow-up shutdown to stop them. Another requested shutdown stops them.

- A `stop()`, or an `onShutdownForce()` that succeeds, blocks the event loop past the deadline. Its settlement is counted before the pass takes its last look, so nothing seems to have settled since. The docs describe this one.
- A follow-up that spends its own budget on such a blocking hook is not followed by another.

Consider arming a follow-up whenever a pass runs out of budget with components it could still stop, repeated only while each pass stops something. Failed stall retries are already not repeated by follow-ups, so they cannot keep one going.

## Narrower Cases From the Last Review Round

Reported by reviews and not reproduced by us yet. Confirm each with a failing test first, and drop any that does not reproduce.

- **Every stalled component scanned for each stop candidate:** `isProtectedByConcurrentOwner()` in `internal/shutdown-pass.ts` walks all stalled components for each candidate, so the work grows with the square of the component count. Fix it with the protected set above.
- **Warning beside a retry that cannot run yet:** a stall whose retry is blocked by a pending forced start, under `allowStopWithPendingStarts`, has its dependencies warned and then kept up. Same rule as the initial yield above.
- **A logger exit's own pass retries stalls:** when a component requests a shutdown through its handle with `retryStalled: false` and another component logs an exit meanwhile, the exit's own pass runs under the default options and retries the stall.
- **`checkAllHealth()` and a re-registered instance:** an instance registered again, under another name for example, from an earlier health hook is reported under its new registration. Record the name and registration with each selected instance.
- **Warning timeout naming a component without a hook:** once an earlier hook getter uses up the budget, the timeout event lists the remaining components without checking that they have an `onShutdownWarning()`.
- **Clearer messages:** a stop refused for an indirect dependent could name the link ("app (through bridge)"), `unregisterComponent()` should suggest `forceStop`, `restartComponent()` should suggest `stopOptions: { allowStopWithRunningDependents: true }` rather than the top-level option, and `healthCheck: true` could answer that it is not a function rather than that it could not be read.
- **Escalation callback outside a retry's budget:** a manual shutdown's time in `onForceShutdown()` is spent before the pass starts its clock, so neither its `timeoutMS` nor its `durationMS` counts it.
- **Dependency reads in a stop:** both dependent checks of one stop read every list. Reuse the first check's reads when the registry has not changed.
- **A warning hook that never settles keeps its shutdown pass:** the callback given to the warning phase captures the pass, so an `onShutdownWarning()` promise still pending after the warning deadline keeps the finished pass in memory. A review kept 12 passes alive after 12 start and stop cycles. Fix it with the other retained passes above.
- **Dependents behind a registry that keeps changing:** `checkIndividualStopDependents()` in `internal/component-stop.ts` does not check whether `readRegistry()` settled. If dependency getters keep registering components through both of a stop's checks (32 rounds), an unread component that is down could hide a running dependent behind it. Startup, `getStartupOrder()` and registration refuse in that case. A later review reproduced it with two components that are down and keep registering each other again.
