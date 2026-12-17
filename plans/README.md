# Plans in Suggested Order

Each file in this folder is one plan. This page ranks them in the order to do them once PR #35 has merged. Each plan's own `Status:` line still says what it depends on. Update this list when a plan lands, is dropped or is added.

## Before the Next Release

These ship with 0.2.0, which is already a breaking release.

1. [no-uncaught-failures.md](no-uncaught-failures.md): the audit that nothing the library runs on its own schedule can end the process. PR #35 already covers the `void` hooks, so the rest is the sweep and the lint rules.
2. [utility-fixes.md](utility-fixes.md): small, real defects in older modules, each with a failing test. Low risk and quick.
3. [esm-only.md](esm-only.md): a packaging change that breaks some callers, so it belongs in a release that is breaking anyway.
4. [docs-readability.md](docs-readability.md): the HTTP client and lifecycle manager docs and the changelog, summary first with edge cases moved after, and the README's Security Scope folded into one statement of the library's philosophy that `AGENTS.md` links to. Last, so the docs describe what actually ships.

## Refactors That Shrink the Bug Surface

No behavior changes. The existing tests are the safety net. These come before new features because most review findings came from the code they replace.

5. [lifecycle-state-machine.md](lifecycle-state-machine.md): one owner per component's state, which closes the class of "two records disagree for a few microtasks" bugs.
6. [threat-model-trim.md](threat-model-trim.md): removes about 400 lines that guard against a replaced environment, where the HTTP review rounds kept finding edge cases. Do it before the next one, so there is less code to split.
7. [trim-plain-value-containment.md](trim-plain-value-containment.md): settles the lifecycle manager's promise containment against the README Security Scope, trimming or finishing it per surface, with the PR #35 findings that were declined.
8. [shared-refusal-helpers.md](shared-refusal-helpers.md): three small simplifications in the adapters.
9. [split-large-http-methods.md](split-large-http-methods.md): breaks up the three largest HTTP methods, easier once the threat-model trim and the refusal helpers above have removed code.
10. [monotonic-deadlines.md](monotonic-deadlines.md): the lifecycle manager measures its deadlines with the monotonic clock instead of `Date.now()`, so a tiny budget cannot expire early and a wall-clock change cannot skew one. The one item in this section that changes behavior, slightly. Easier after the state machine.

## Features

11. [start-all-wait-for-pending-starts.md](start-all-wait-for-pending-starts.md): an opt-in wait for starts already running. Easier on top of the state machine.
12. [total-timeout.md](total-timeout.md): a deadline for a whole request, retries included.
13. [event-meta.md](event-meta.md): timestamps and sequence numbers on lifecycle events.
14. [is-plain-record.md](is-plain-record.md): publish an existing helper.
15. [clear-site-data.md](clear-site-data.md): honor `Clear-Site-Data: "cookies"` in the cookie jar.
16. [react-native-target.md](react-native-target.md): the largest feature here, and the only one that needs testing on a device. Easier after the HTTP refactors above.

## Waiting on a Decision

- [interceptor-host-choices.md](interceptor-host-choices.md): needs the owner to pick a direction before any work starts.
- [lifecycle-review-followups.md](lifecycle-review-followups.md): whether shutdown warnings skip dependencies a pass keeps running needs a decision. The plan also bounds the stop tokens kept across failed force retries, keeps shutdown from rebuilding its protected set for every candidate, and adds tests for the rare exit-hook branches.

## Only If a Trigger Comes Up

Each of these says in its own file when it becomes worth doing. Until then they stay parked.

- [cookie-jar-limits.md](cookie-jar-limits.md): when a jar is meant to live long and talk to untrusted servers.
- [decoded-body-readable.md](decoded-body-readable.md): when `DecodedResponseBody` needs another fix.
- [endless-prototype-chains.md](endless-prototype-chains.md): when an endless prototype chain becomes a real concern for `deepClone`.
- [lru-object-size-estimate.md](lru-object-size-estimate.md): when `LRUCache`'s default size estimate causes a problem.
- [sparse-array-walk.md](sparse-array-walk.md): the remaining steps, partly done in PR #34.
