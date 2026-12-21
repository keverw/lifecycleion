# Plan: Let `startAllComponents()` Start What Is Not Running, With a Rollback Scope

Status: not started. Two new options, not fixes. Do it after PR #35 has merged, on a new branch from main (for example `feat-start-all-not-running`). It pairs well with [start-all-wait-for-pending-starts.md](start-all-wait-for-pending-starts.md), and is easier on top of the state machine.

## What It Is Now

`startAllComponents()` succeeds without starting anything when every component it would start is already running, and refuses with `partial_state` when only some are ("Call stopAllComponents() first to ensure clean state"). A component registered after startup is started on its own, through `registerComponent(component, { autoStart: true })` or `startComponent(name)`. There is no bulk call that starts only what is not running yet.

A failed bulk startup rolls back what that startup started. Since nothing else can be running when a bulk startup begins, "what this startup started" and "everything still running" are the same set today, apart from components something else starts while the startup runs.

## Goal

Two opt-in options on `StartupOptions` (and so on `restartAllComponents()`'s `startupOptions`):

1. **Start only what is not running.** For example `startAllComponents({ onlyNotRunning: true })`. Instead of refusing when some components are running, the startup starts every registered component that is not running, in dependency order, treating the ones already up as satisfied dependencies. Components that are stopping, starting or stalled still need a rule: refuse as today, skip them, or wait for them (see the wait-for-pending-starts plan).
2. **Rollback scope.** For example `rollbackScope: 'started' | 'all'`, default `'started'`. Once a startup can begin with components already running, a failed one can either stop only what it started (`'started'`, today's behavior) or everything still running (`'all'`). `'all'` would arm the follow-up shutdown after the rollback, under the manager's `shutdownOptions`, so it reuses that mechanism's checks (no shutdown running, no request to stay down or start since, no logger exit proceeded) and its protection of work still in flight.

## Notes From PR #35

- A first version of `rollbackScope` was written during PR #35 and reverted, because with the current refusal it changed nothing in practice. Its shape was: the option read like `ignoreStalledComponents` in `internal/operation-options.ts` (refused as `invalid_options` unless `'started'` or `'all'`), passed through the restart snapshot and dispatch, kept on the `StartupRun`, and acted on in `rollBackOnce()` by arming a shutdown after the rollback (`armShutdownAfterRollback()` on the shutdown pass runner, setting the pending follow-up record with the manager's resolved `shutdownOptions` and queueing its check).
- Under `'started'`, the rollback's own resume (stopping what it left up for work still running as that work settles) already exists. Under `'all'`, the follow-up shutdown replaces it.

## Tests

- `onlyNotRunning` starts the rest in order with some components already running, and fails the same way as today when a required one fails.
- `rollbackScope: 'all'` stops a component that was already running before the failed startup, `'started'` keeps it, and an invalid value is `invalid_options`.
- Both options through `restartAllComponents()`'s `startupOptions`.
