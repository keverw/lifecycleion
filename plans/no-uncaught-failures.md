# Plan: No Uncaught Exceptions or Unhandled Rejections

Status: not started. An audit, not a feature. Do it after PR #35 has merged, on a new branch from main (for example `audit-failure-routing`), and repeat it before each release.

## Goal

Nothing the library runs on its own schedule can end the process. Every failure inside a timer, event listener, stream callback, promise reaction or other code a caller does not await is caught and reported, never left as an uncaught exception or an unhandled promise rejection. Every report follows the three-rung host chain in [docs/safe-handle-callback.md](../docs/safe-handle-callback.md#the-reporting-pattern):

1. Dispatch a cancelable `ErrorEvent` on `globalThis`. A listener that calls `preventDefault()` claims it. Unclaimed, or a dispatch that throws, falls to the console.
2. With no dispatch available, hand it to `globalThis.reportError()`.
3. Last resort, a guarded `console.error`.

A module with its own route uses it first (a supplied `onError` or `onFormatError`, the logger's `'diagnostic'` event, a lifecycle result) and falls back to that chain, as the routing table in that doc lists. A failure while reporting ends at the console and is never reported again.

## What to Check

- **Every floating promise.** Search `src/` (not tests) for promises nobody awaits: `void` calls, `.then()` without a rejection handler, a promise stored and never awaited, `async` callbacks handed to `setTimeout`, `on()`, `once()` or `addEventListener`. Each needs a `.catch` (or the internal promise-reaction helper) that reports through the chain.
- **Every callback into caller code.** Listeners, hooks, sinks, adapters, interceptors, formatters, getters on caller objects. A throw or a rejected return is contained and reported, never rethrown from a timer or an event.
- **Hooks typed as returning `void` that a caller overrides as `async`.** TypeScript allows an `async` override of a `void` method, and the manager discards what these return, so a rejection is unhandled today. Known cases from the PR #35 reviews: `attachSignals()` and `detachSignals()` when the manager calls them automatically, and the bookkeeping hooks `_markRegistered()`, `_markUnregistered()`, `_setUnexpectedStopHandler()` and `_clearUnexpectedStopHandler()`. Observe a returned promise and report its rejection through the chain. Whether a rejection should also fail the operation (for example a startup whose signal attach rejected) is a separate decision to make here.
- **Every Node stream and socket the library creates.** Each has an `'error'` listener for its whole life, including after the request or sink that used it has settled. A late `'error'` with no listener is an uncaught exception.
- **Every timer.** Its body cannot throw, or catches what it can.
- **The reporting path itself.** Constructing the event, dispatching it, `reportError`, rendering, and the console write are each guarded, as `reportToHost` guards them, including when the module is bundled more than once.
- **Rejections the library hands out.** A promise the library returns may reject only where the docs say it does (for example `logger.close()` from inside a sink). Lifecycle calls answer with a result instead of rejecting.

## How to Enforce It

Review alone misses new code, so the rule needs a check that runs on every change:

- **Lint.** Turn on `@typescript-eslint/no-floating-promises` with `ignoreVoid: false` and `@typescript-eslint/no-misused-promises` for `src/` (they need type-aware linting). Without `ignoreVoid: false` the first rule skips `void asyncCall()`, so add a lint fixture showing that case is caught. They flag a promise nobody awaits or catches, and an `async` function passed where a plain callback is expected. Each existing hit is either fixed or given a disable comment naming why it is safe. `no-console` is already an error in `src/`, which keeps console writes on the guarded helper.
- **A lint rule or test for listeners.** Every Node stream or socket the library creates gets an `'error'` listener. A small custom ESLint rule, or a test helper that wraps stream creation, can check it.
- **The probe below in CI,** so a path the tests reach cannot crash the process without failing the build.

## How to Test

- A process-level probe: run each module's hostile-input tests in a child process with `process.on('uncaughtException')` and `process.on('unhandledRejection')` installed, and fail if either fires. Bun and Node both, since they differ (Bun's `reportError` writes to stderr and sets the exit code without dispatching).
- A listener on `globalThis` `'error'` that counts reports, to check each failure is reported exactly once and claimed reports do not reach the console.
- The existing integration tests that spawn `process.execPath` are the pattern to follow.

## Done When

The audit lists each async boundary it checked, any gap has a fix and a regression test shown failing without it, and the probe runs in CI.
