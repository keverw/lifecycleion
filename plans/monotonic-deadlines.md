# Plan: Measure Lifecycle Manager Deadlines With a Monotonic Clock

Status: not started. Do it after PR #35 has merged, on a new branch from main (for example `fix-monotonic-deadlines`). Easier after the state machine refactor, which gathers the timing code in fewer places.

## Problem

The lifecycle manager measures its deadlines with `Date.now()`, which is wall-clock time with millisecond granularity. Two things follow:

- A very small budget can expire early. A review of PR #35 found a 1 ms shutdown pass returning `shutdown_timeout` after 0.77 ms without calling `stop()`, because two `Date.now()` readings a fraction of a millisecond apart can differ by a whole millisecond.
- A wall-clock change while an operation runs, such as an NTP correction or a manual clock change, can cut a timeout short or stretch it.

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
