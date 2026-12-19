# Plan: One State Machine per Component

Status: not started. A refactor, not a feature. Do it after PR #35 has merged, on a new branch from main (for example `refactor-lifecycle-state-machine`). Behavior stays the same, so the existing lifecycle tests are the safety net and must pass unchanged.

## Why

A component's state is decided in many places at once. A start, a stop, a shutdown pass, a late-start cleanup, a stalled retry and an unexpected-stop report can each run on the same component, and each reads and writes its own pieces of bookkeeping: `componentStates`, `runningComponents`, `stalledComponents`, claims, start settlements, the instance start block, `pendingBulkStartupCleanup`, `lateStartCleanupOutcomes`, pending unexpected-stop reports, and more.

Most review findings on PR #35 had the same shape: two of those pieces disagree for a few microtasks, and caller code that runs in that window sees the gap. Examples fixed there:

- a late start settled, but its cleanup had not taken the component yet, so `getValue` could enter it,
- an optional failure was recorded after a late cleanup had already captured the timed-out state,
- a `partial_state` exit skipped the unexpected-stop reconciliation the other exits ran,
- a shutdown pass chose its warning recipients before it knew a stall would be held.

Each fix closed one window. Fewer places that decide state would close the class.

## Goal

Each registered component has one owner of its lifecycle state: a small state machine that holds the state, the operation that currently owns the component (start, stop, cleanup, retry), and the pending reports. Every transition goes through it, in one synchronous step, so no caller code can run between "this changed" and "that changed too".

- Transitions are named (`claimStart`, `startSettled`, `startTimedOut`, `lateCleanupTook`, `stopClaimed`, `stopped`, `stalled`, `unexpectedStop`, and so on) and check the state they leave from.
- Derived answers (is it running, may a hook be entered, may it start, may it be unregistered) are read from the machine, not rebuilt from several maps.
- Events, logs and listeners run after a transition completes, never inside one.

## Approach

1. Inventory every write to the per-component maps in `internal/` and group them by the transition they belong to.
2. Introduce the machine beside the existing maps, with the maps kept in step from it, and assert in tests that they agree.
3. Move readers to the machine one area at a time (hook entry, stop claims, start claims, shutdown pass, late-start recovery, startup reconciliation).
4. Remove the maps once nothing reads them.

## Possible Follow-Up: Warn Before a Mid-Pass Retry

A shutdown pass warns once, at its start, and late only a kept-up component that is released while still running. A stall that arises during the pass (another caller's stop, a pending start's automatic stop, late-start cleanup) is retried without a warning, and so is one with no `onShutdownForce()`, which a retry would not call. With the machine holding a per-component "warned this pass" flag and the operation that owns the component, a pass could warn any component just before the first stop or retry it actually runs, once, from one place. Decide after the refactor whether that is worth a behavior change.

## Possible Follow-Up: Clear a Warning the Shutdown Did Not Act On

A shutdown that halts (`haltOnStall`), runs out of budget, or keeps a component up leaves every component it warned but did not stop still running and still warned, and nothing tells it to resume. Today the docs say to reset warning state on the next successful `start()` or through an app-specific signal. A new optional hook, for example `onShutdownWarningCleared()`, with a matching event, would be called on each component that was warned and is still running once the pass completes without stopping it. The machine's "warned this pass" flag gives the list. Settle how it interacts with a later pass that starts before the hook is called, and whether a restart's stop phase calls it when the start phase brings the component back.

## Done When

The lifecycle tests pass unchanged, each per-component map is gone or written only by the machine, and no transition leaves a window where caller code can observe a half-applied change.
