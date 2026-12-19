# Plan: Measure Lifecycle Manager Deadlines With a Monotonic Clock

Status: not started. Do it after PR #35 has merged, on a new branch from main (for example `fix-monotonic-deadlines`). Easier after the state machine refactor, which gathers the timing code in fewer places.

## Problem

The lifecycle manager measures its deadlines with `Date.now()`, which is wall-clock time with millisecond granularity. Two things follow:

- A very small budget can expire early. A review of PR #35 found a 1 ms shutdown pass returning `shutdown_timeout` after 0.77 ms without calling `stop()`, because two `Date.now()` readings a fraction of a millisecond apart can differ by a whole millisecond.
- A wall-clock change while an operation runs, such as an NTP correction or a manual clock change, can cut a timeout short or stretch it.

A related timing gap is not about the clock. A warning hook that returns a non-native thenable is judged on time or late when the library's adoption of it settles (`followThen()` in `src/lib/internal/adopt-promise.ts`), a few microtasks after the thenable calls back. If other work blocks the event loop in between and the deadline passes, a hook that called back on time is reported as timed out. A review saw a hook that called back 2 ms into a 50 ms budget get a timeout event. The same gap applies to a `start()` under a bulk startup deadline (`component-start.ts`), whether it returns a thenable or a native promise: one that fulfilled 3 ms into a 70 ms budget was answered `startup_timeout` and torn down, and a later review reproduced it with an ordinary `async start()`. The deadline is checked when the manager's continuation resumes, not when the start settled. Note the settlement where it is first observed instead: in the reaction the manager attaches to a native promise, and where a thenable calls back, for a rejection and for a fulfilled value that is not itself a thenable. The deadline then measures when the manager first observes settlement, the earliest moment it can see, not when the promise settled internally. A microtask queued ahead of that first reaction that blocks past the deadline still makes a start that settled in time count as late, and that limit stays, as it does for `await`. The regression test should cover the gap this closes: let the first reaction run on time, then block before the later continuation that checks the deadline. Do it in the same pass, since it changes how the same deadlines are judged, and add a test with a sibling hook that blocks past the deadline.

Where a deadline starts counting is part of the same pass. A manual shutdown retry calls `onForceShutdown()` synchronously before the pass reads its start time (`runShutdownPass()` in `internal/shutdown-pass.ts`), so a callback that blocks for 100 ms is not charged to a `timeoutMS: 20` budget, and the pass still calls force hooks and reports a duration of about 2 ms. Take the start time when the request arrives, before escalation callbacks run.

The HTTP client already measures its timing with the monotonic clock (`performance.now()`, see `src/lib/unix-time-helpers.ts` and `src/lib/http-client/http-client.ts`).

## Scope

About 64 `Date.now()` calls across 12 files under `src/lib/lifecycle-manager/`:

- `internal/component-start.ts`, `internal/component-stop.ts`, `internal/component-registry.ts`, `internal/component-inspection.ts`
- `internal/operation-policy.ts`, `internal/stop-outcomes.ts`
- `internal/startup-preflight.ts`, `internal/startup-orchestration.ts`
- `internal/shutdown-pass.ts`, `internal/shutdown-warning.ts`, `internal/shutdown-escalation.ts`
- `test-components.ts`

## Steps

1. Sort every call into one of two kinds. Deadline and elapsed-time math moves to the monotonic clock. A real timestamp a user sees, in an event payload, a status report or a field such as a start time, stays on `Date.now()`.
2. Read the monotonic clock through one internal helper, so tests can fake a single function.
3. About 10 lifecycle manager test files fake `Date.now()` (`spyOn(Date, 'now')`, `setSystemTime`) to drive deadlines. Move those to the helper, and keep the ones that check real timestamps on `Date.now()`.
4. Add a regression test that a 1 ms budget does not expire before 1 ms has passed, shown to fail before the change.
5. Add a changelog entry under Unreleased describing the change from the last release.

## Risks

- Mixing the two clocks in one calculation gives nonsense. Keep each deadline's start and its checks on the same clock.
- Shipped code must use only Node and web APIs. `performance.now()` is a global in Node (the package requires 25 or later), Bun, Deno and every current browser. The HTTP client and `unix-time-helpers.ts` call it with no fallback today. The lifecycle manager runs in more places than the HTTP client is aimed at, so its helper should fall back to `Date.now()` when `globalThis.performance?.now` is not a function, read once. A fallback keeps today's behavior there rather than throwing.
- The [React Native plan](react-native-target.md) should confirm `performance.now()` on its target engines. If it is missing anywhere the HTTP client is meant to run, give the HTTP client and `unix-time-helpers.ts` the same fallback.
