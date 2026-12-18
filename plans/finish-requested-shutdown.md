# Plan: Finish a Shutdown Once the Start That Requested It Settles

Status: not started. Do it after PR #35 has merged, on a new branch from main (for example `finish-requested-shutdown`), before the state machine refactor.

## Problem

A component's `start()` can ask for a shutdown through its own handle and await it:

```typescript
async start() {
  await this.db.connect();
  if (badConfig) {
    await this.lifecycle.stopAllComponents();
    await this.db.query('...'); // still uses db
  }
}
```

The pass cannot wait for that start, since the start is waiting for the pass, so it leaves the requesting component alone and keeps its dependencies running for the start to use. It then answers with what it left, for example `Shutdown is still in progress for: app, db`, and nothing stops them afterward. The caller asked for everything to stop, and has to make a second call, or rely on the process exiting, to get it.

## Proposal

Once the requesting start settles, the manager finishes the shutdown by itself: it stops the requesting component if its start brought it up, then the dependencies the pass kept up for it, in dependency order, as the pass would have.

## Questions to Settle

1. **Which result reports it.** The pass's own result is already returned to the awaiting `start()` before the start settles. Decide whether the follow-up is a second pass with its own `lifecycle-manager:shutdown-completed` event and `getLastShutdownResult()`, or whether the first pass's result says the rest is deferred (a new field or code) and the follow-up reports under the same pass.
2. **Budget.** Whether the follow-up gets a fresh `timeoutMS` from the manager's `shutdownOptions`, or what was left of the original pass's budget.
3. **A start that never settles.** The follow-up waits on the start, so it needs a bound: the start's own timeout, or the shutdown budget. Decide what is reported when that bound passes.
4. **Things that happen in between.** A new `startAllComponents()`, another shutdown, an unregister of the component or a dependency, or a restart, between the pass answering and the start settling. The simplest rule is that any later bulk operation or shutdown supersedes the follow-up. Write down the rule and test each case.
5. **Restart.** Whether `restartAllComponents()` requested from `start()` gets the same treatment, finishing its stop phase and then starting again.
6. **Warnings.** The dependencies kept up for the start were not sent `onShutdownWarning()`, unless they were released during the pass. The follow-up warns each one it stops that has not been warned yet, just before its stop, as the pass's late warning does. Decide whether those warnings share one phase and timeout or get one each.
7. **Opt-out.** Whether a caller who wants today's behavior (keep them up, decide later) needs an option, or whether the follow-up is always right.

## Docs

- In `docs/lifecycle-manager.md`, where a shutdown requested from `start()` is described, say the shutdown is finished once the start settles, and how that is reported.
- Recommend throwing from `start()` as the way to abort startup: startup fails and rolls back what it started. Requesting a shutdown is for when the whole application must stop.

## Tests

- The `app` and `db` example above ends with both stopped, by the follow-up, with the reporting chosen in question 1.
- The same when the request is made synchronously and after an `await`.
- A start that throws after the request, and one that returns normally.
- A start that never settles, bounded as chosen in question 3.
- Each in-between operation from question 4.
- A kept-up dependency is warned once, just before the follow-up stops it, and one already warned during the pass is not warned again.
