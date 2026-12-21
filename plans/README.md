# Plans in Suggested Order

Each file in this folder is one plan. This page ranks them in the order to do them once PR #35 has merged. Each plan's own `Status:` line still says what it depends on. Update this list when a plan lands, is dropped or is added.

## Before the Next Release

These ship with 0.2.0, which is already a breaking release.

1. [no-uncaught-failures.md](no-uncaught-failures.md): the audit that nothing the library runs on its own schedule can end the process. PR #35 already covers the `void` hooks, so the rest is the sweep and the lint rules.
2. [utility-fixes.md](utility-fixes.md): small, real defects in older modules, each with a failing test. Low risk and quick.
3. [esm-only.md](esm-only.md): a packaging change that breaks some callers, so it belongs in a release that is breaking anyway.
4. [defer-requested-shutdown.md](defer-requested-shutdown.md): a shutdown requested from inside a component's `start()` is queued and runs once that start settles, so one request stops everything and the special cases for a requesting start can be deleted. A new `onSettled` callback option hands each request its final result, including a deferred or `already_in_progress` one. A behavior change, so it ships with the breaking release, and the docs pass after it describes it.
5. [docs-readability.md](docs-readability.md): the HTTP client and lifecycle manager docs and the changelog, summary first with edge cases moved after. Last, so the docs describe what actually ships.

## Developer Tooling

No change to shipped code. First, because every later plan runs the suite many times.

6. [faster-test-suite.md](faster-test-suite.md): run test files in parallel with Bun's `--parallel` (the suite takes about 8 minutes, mostly waiting on timers), fix what breaks under load, and shorten the slowest files.

## Refactors That Shrink the Bug Surface

No behavior changes. The existing tests are the safety net. These come before new features because most review findings came from the code they replace.

7. [lifecycle-state-machine.md](lifecycle-state-machine.md): one owner per component's state, which closes the class of "two records disagree for a few microtasks" bugs.
8. [threat-model-trim.md](threat-model-trim.md): removes about 400 lines that guard against a replaced environment, where the HTTP review rounds kept finding edge cases. Do it before the next one, so there is less code to split.
9. [shared-refusal-helpers.md](shared-refusal-helpers.md): three small simplifications in the adapters.
10. [split-large-http-methods.md](split-large-http-methods.md): breaks up the three largest HTTP methods, easier once the threat-model trim and the refusal helpers above have removed code.
11. [monotonic-deadlines.md](monotonic-deadlines.md): the lifecycle manager measures its deadlines with the monotonic clock instead of `Date.now()`, so a tiny budget cannot expire early and a wall-clock change cannot skew one. The one item in this section that changes behavior, slightly. Easier after the state machine.
12. [lifecycle-review-followups.md](lifecycle-review-followups.md): bounds the stop tokens kept across failed force retries, releases timed-out shutdown passes a never-settling start keeps alive, keeps shutdown from rebuilding its protected set for every candidate, adds tests for the rare exit-hook branches, ties requester marks to one request (unless the deferred shutdown above removes them first), and fixes a few narrow warning and logger reporting cases.

## Features

13. [start-all-wait-for-pending-starts.md](start-all-wait-for-pending-starts.md): an opt-in wait for starts already running. Easier on top of the state machine.
14. [start-all-not-running-and-rollback-scope.md](start-all-not-running-and-rollback-scope.md): an opt-in bulk startup that starts only what is not running, and a `rollbackScope` choosing whether a failed one stops only what it started or everything still running. Pairs with the plan above.
15. [total-timeout.md](total-timeout.md): a deadline for a whole request, retries included.
16. [event-meta.md](event-meta.md): timestamps and sequence numbers on lifecycle events.
17. [is-plain-record.md](is-plain-record.md): publish an existing helper.
18. [clear-site-data.md](clear-site-data.md): honor `Clear-Site-Data: "cookies"` in the cookie jar.
19. [react-native-target.md](react-native-target.md): the largest feature here, and the only one that needs testing on a device. Easier after the HTTP refactors above.

## Waiting on a Decision

- [interceptor-host-choices.md](interceptor-host-choices.md): needs the owner to pick a direction before any work starts.

## Only If a Trigger Comes Up

Each of these says in its own file when it becomes worth doing. Until then they stay parked.

- [cookie-jar-limits.md](cookie-jar-limits.md): when a jar is meant to live long and talk to untrusted servers.
- [decoded-body-readable.md](decoded-body-readable.md): when `DecodedResponseBody` needs another fix.
- [endless-prototype-chains.md](endless-prototype-chains.md): when an endless prototype chain becomes a real concern for `deepClone`.
- [lru-object-size-estimate.md](lru-object-size-estimate.md): when `LRUCache`'s default size estimate causes a problem.
- [sparse-array-walk.md](sparse-array-walk.md): the remaining steps, partly done in PR #34.
