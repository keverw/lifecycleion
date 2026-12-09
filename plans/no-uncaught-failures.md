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
- **Every Node stream and socket the library creates.** Each has an `'error'` listener for its whole life, including after the request or sink that used it has settled. A late `'error'` with no listener is an uncaught exception.
- **Every timer.** Its body cannot throw, or catches what it can.
- **The reporting path itself.** Constructing the event, dispatching it, `reportError`, rendering, and the console write are each guarded, as `reportToHost` guards them, including when the module is bundled more than once.
- **Rejections the library hands out.** A promise the library returns may reject only where the docs say it does (for example `logger.close()` from inside a sink). Lifecycle calls answer with a result instead of rejecting.

## How to Test

- A process-level probe: run each module's hostile-input tests in a child process with `process.on('uncaughtException')` and `process.on('unhandledRejection')` installed, and fail if either fires. Bun and Node both, since they differ (Bun's `reportError` writes to stderr and sets the exit code without dispatching).
- A listener on `globalThis` `'error'` that counts reports, to check each failure is reported exactly once and claimed reports do not reach the console.
- The existing integration tests that spawn `process.execPath` are the pattern to follow.

## Done When

The audit lists each async boundary it checked, any gap has a fix and a regression test shown failing without it, and the probe runs in CI.
