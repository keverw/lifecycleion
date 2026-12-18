# Plan: Settle Plain-Value Containment Against the README Guarantee

Status: not started. Do it after PR #35 has merged, on a new branch from main (for example `refactor-plain-value-containment`). Each step needs the usual proof: a test that fails without the change.

## Principle

Lifecycleion contains throws and rejections from code it calls, and promises those calls return. On the plain-value surfaces the README's Design Scope lists (options, component settings, and metadata methods), a promise is refused as a wrong type and its rejection is observed. A promise sitting in a property value beyond those surfaces is outside the guarantee. That covers an `async` getter standing in for a method, a promise-valued field inside a result object, a promise reparented onto another prototype, and a species that throws in custom words. Anywhere, a promise is never taken as permission to bypass a safety check.

Findings that need one of these shapes are noted here rather than fixed in a feature branch. The question this plan answers is whether to remove the containment that already exists beyond the guarantee, or to finish it so no surface is half-guarded.

## Declined Findings

From the review of PR #35 at `cf7fb035` that drew this line. Ember 5 (an `async` `isComponentRunning()` taken as permission in selection) and Ember 6 (a second `logger.exit()` hanging after a returned `process.exit()`) were fixed there and are not listed.

| Finding | Trigger Shape | Consequence | Why Declined |
| --- | --- | --- | --- |
| Ember 1 | An `async` getter in place of a method: `_isRegisteredWithManager`, `_markRegistered`, `_markUnregistered`, or a manager override such as `isComponentRunning` or `startAllComponents` read where it is called directly (`registration-operations.ts`, `unregistration-operations.ts`, `restart-operations.ts`) | The getter's promise is discarded when the call throws `not a function`, so its rejection goes unhandled, which ends the process under Node's default | A promise standing in for a method, beyond the guarantee |
| Ember 2 | A native promise reparented onto `Object.prototype` with no own `then`, returned from a hook | Taken as a plain value: `adoptPromise` fulfills with the promise itself, a start is marked running while its hook is pending, and the rejection goes unhandled | Exotic shape nobody writes by accident |
| Ember 3 | Promise-valued `reason`, `error`, `status` or `code` on a result an overridden manager method answers (`snapshotOperationResult`, the bulk `startupResult` of a restart, `checkAllHealth` entries) | Fields dropped without being observed, or passed through with a type the aggregate disagrees with | A promise inside a result object, beyond the guarantee |
| Ember 4 | A health result whose `healthy` is invalid and whose `message` or `details` holds a rejected promise, or a `getValue()` result whose `found` is a promise beside a promise `value` | The validator stops at the first invalid field, so the later promise is never read and its rejection goes unhandled | A promise inside a result object, beyond the guarantee |
| Ember 7 | A species path that throws this realm's `TypeError` with custom words (`adopt-promise.ts`) | Classified by message text, so it falls back to the value's own `then`, which can hang and leave the rejection unhandled | Exotic shape. The file already documents this limit |
| Ember 8 | A `component:starting` or `component:stopping` listener, or a `stop` getter, that spins past the pass or startup deadline | `start()` or `stop()` is still called after the budget, though the pass answers timed out | Stop side decided: a stop is committed once `component:stopping` is announced (documented). The start side changed in PR #35: a `component:starting` listener that spends the budget keeps `start()` from being called |
| Ember 9 | An overridden `stopAllComponents` that throws synchronously, called through a component's `lifecycle` handle | The handle rethrows instead of settling to a `ShutdownResult` | An override that throws is in scope in principle, but the handle forwards as the override's caller would see it. Revisit with the state machine |
| Ember 10 | A `lifecycle-manager:started` or `signals-attached` listener that spins past the startup deadline | Startup can answer `success: true, timedOut: false`, and the startup budget is computed after `signals-attached` listeners run | Terminal notifications run after the outcome is decided. Low impact. The `signals-attached` part was fixed in PR #35: the budget counts from the call |
| Ember 11 | A sink that starts a component from the hook's "stopping components" or "could not stop components" log lines, with a throwing `stopAllComponents` override | The component can be left running after a simulated exit | Needs a throwing override plus a sink calling back into the manager, outside the guarantee |
| Async `then()` | A thenable whose `then` is an `async` function that calls `resolve()` and then throws | The promise `then` returns is discarded and its rejection goes unhandled | Native `await` discards it the same way. Note the limit in the README rather than guard it |
| Ember 12 | An `async` `_isRegisteredWithManager()` (taken as `Boolean(answer)`, a silent `duplicate_instance`), or promise-valued `onMessage`, `getValue` or signal handler getters (classified `no_handler` with no report) | Silent misclassification, with no report | Same shapes as Ember 1 and 3 |
| Ember tests | No tests for: method-property getters, promise fields on patched results, several promise fields in one result, the reparented promise, the custom-worded species `TypeError`, deadline spins in terminal listeners, sync-throwing bulk overrides through the handle | Coverage gap for the shapes above | Follows the findings above |

## Follow-Up Sequence

1. **Decide the direction per surface.** For each surface below, either trim the containment that goes beyond the guarantee, or finish it. Either is fine, but no surface stays half-guarded.
2. **Mechanical sweep, reusing existing helpers.** If finishing:
   - Route the direct-call sites of Ember 1 and 12 through `callMethodOnce()` (`src/lib/lifecycle-manager/internal/override-result.ts`), as the sibling paths already do.
   - Call `containStrayPromise()` on every field `snapshotOperationResult()` reads and discards, and on the fields the sequential validators skip after the first invalid one (Ember 3, 4).
3. **Exotic shapes last, or never.** The reparented promise (Ember 2) and the custom-worded species `TypeError` (Ember 7) need changes to `src/lib/internal/adopt-promise.ts`, whose classification is already fragile. Prefer documenting them as limits.
4. **Deadline and listener items (Ember 8, 10, 11).** Fold these into [lifecycle-state-machine.md](lifecycle-state-machine.md) if it changes where the deadline is checked. Otherwise leave them documented.
5. **The handle (Ember 9).** Decide whether `this.lifecycle` settles a throwing override to a result, as its send, broadcast and `getValue` callbacks do.
6. **Other modules' options.** The README's Design Scope limits the promise-as-plain-value guarantee to `LifecycleManager`. Decide whether `Logger` should refuse a non-boolean `callProcessExit` (a promise there counts as set, so the process can exit) and observe a promise-valued `exitCode` in log options (its rejection is left unhandled), or leave both as documented limits.

## Done When

The README's Design Scope and the code agree: every surface the README guarantees is fully guarded, and every surface beyond it is either documented as best-effort or has its partial containment removed, with no surface left half-guarded.
