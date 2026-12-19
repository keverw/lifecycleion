# Plan: Let `startAllComponents()` Wait for Starts Already Running

Status: not started. A new option, not a fix. Do it after PR #35 has merged, on a new branch from main (for example `feat-start-all-wait`).

## What It Is Now

The manager runs one `start()` at a time per component instance. When `startAllComponents()` begins while a component's `start()` is still running - a `startComponent()` the application called itself, or a timed-out start that has not settled - it refuses up front with `partial_state` ("Components are still starting"), before starting anything. The caller has to wait and call it again.

## Goal

An opt-in option that waits instead:

```typescript
await manager.startAllComponents({ waitForPendingStarts: true });
```

- **It waits for each `start()` still running,** then carries on in dependency order: a component whose start brought it up counts as started, and its dependents start after it.
- **A pending start that fails** fails the bulk startup the way a failed required component does (rolling back what it started), or is recorded as an optional failure for an optional component.
- **The bulk deadline covers the wait.** `timeoutMS` (or `startupTimeoutMS`) bounds the whole call, the wait included. A start still pending when it passes ends the call as `startup_timeout`, as any member start would.
- **A start the manager already gave up on** (a timed-out one still running) is waited for too, but only within the deadline. Its late completion is still cleaned up as now, so the bulk startup starts the component afresh once that cleanup has ended.
- **The default stays as it is:** without the option, the call refuses up front.

## Behavior to Decide

- Whether `shutdownOptions`-style defaults apply (a constructor-level default), or the option is per call only.
- Whether `restartAllComponents()` takes it too, for its startup phase.
- How the result reports a component that came up through a start the call only waited on: in `startedComponents` like the rest, or listed separately.

## Tests

- A manual start in flight, then `startAllComponents({ waitForPendingStarts: true })`: the call waits, then starts the dependents in order.
- The waited-on start fails: required rolls back, optional is recorded.
- The deadline passes during the wait: `startup_timeout`, nothing left half-started.
- A timed-out start still running: waited for within the budget, then cleaned up and started afresh.
- Without the option: unchanged, refuses up front.
