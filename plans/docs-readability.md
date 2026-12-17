# Plan: Readable HTTP Client and Lifecycle Manager Docs, the Changelog, and the Library Philosophy

Status: not started. Do it after PR #35 has merged, on a new branch from main (for example `docs-readability`), before the next release. One docs pass covers both guides and the changelog, since the changelog merge below touches both.

## Why

`docs/http-client.md` and the changelog are accurate, but months of review rounds packed them with edge cases. A typical user has to read past adapter internals and hostile-input details to find the main options, defaults and error codes.

## HTTP Client Docs

- Put what a typical user needs first in `docs/http-client.md`: the main options and their defaults, the error codes and what to do about each, retries, cookies, and short examples.
- Move edge cases (polyfill bodies, shims, hostile getters, runtime quirks) to an "Advanced Details" section near the end, or to source comments where they are implementation detail, such as the `unshift()` peek note.
- Keep every fact that describes behavior a caller can see. Moving it is fine, dropping it is not.

## Lifecycle Manager Docs

A survey after PR #35's review rounds found the problem concentrated in this one file. Its prose (code samples and headings left out) grew from about 8,100 words on `main` to 26,300. 36 paragraphs or bullets run over 150 words, 5 over 300, and the `haltOnStall` bullet under `stopAllComponents` runs 974. The normal path still reads well: Quick Start, dependencies, optional components, registration, messaging, health, values, signals, logger requirements, `BaseComponent` and Best Practices 1 to 6. The cost is in reference lookups. Answering "what does `haltOnStall: false` do?" takes about 1,200 words of reading.

The biggest sections, mostly edge cases (races, timing windows, re-entrant calls, stalls):

| Section                    | Prose Words, `main` to Now |
| -------------------------- | -------------------------- |
| Multi-Phase Shutdown       | 139 to 2,656               |
| `stopAllComponents`        | 350 to 1,682               |
| `restartAllComponents`     | 1,678 now                  |
| `startAllComponents`       | 317 to 1,577               |
| Component Lifecycle States | 659 to 1,368               |
| `enableLoggerExitHook()`   | 236 to 1,115               |

Same approach as the HTTP client guide, but with the edge cases kept next to their API, since they are spread through every section rather than gathered in one place:

1. **`haltOnStall` and `retryStalled`.** One or two sentences each in the options list. The rest goes into a "Stalls and Dependencies" subsection, with a table of `retryStalled` × `haltOnStall` showing what happens to the stalled component and to its dependencies.
2. **Multi-Phase Shutdown.** A normal-path summary of three to five sentences first, then a table of the three pending-start options (default, effect, when to use). The rest goes into an "Edge Cases: Starts in Flight During Shutdown" subsection.
3. **`startAllComponents`, `stopAllComponents`, `restartAllComponents`.** Signature, options table, result and one example first. Then an "Edge Cases" subsection for each, covering concurrency, deferred registration and cancellation.
4. **Abort signals.** Put Startup Abort Signal, Late-Start Cleanup and Stop Abort Signals behind the existing "Abort Signals at a Glance" summary, with listener guards and thenable handling at the end.
5. **`enableLoggerExitHook()`.** Keep the first notes (idempotent, overwrites `beforeExit`). Move the overlapping-exit notes into an "Overlapping Exits" subsection.
6. **Optional.** If the file is still long, move the edge-case subsections to `docs/lifecycle-manager-advanced.md` and link to each from its section.

Lower priority: the three 300 to 400 word paragraphs under Exit Behavior in `docs/logger.md`, which would benefit from the same summary-first treatment. Leave the small utility docs alone: none has a paragraph over 150 words.

## Library Philosophy in One Place

The README's "Security Scope" section mixes two different things. Real security is hostile runtime data: server responses, headers, cookies, redirect targets and URLs. The rest is how far the library goes when your own code extends or misuses it: subclass overrides, getters and Proxies, callbacks into the library mid-operation, replaced built-ins. That second part is not a security matter. Any npm library can be broken by a subclass that misbehaves, and listing each case under security makes it read like a list of vulnerabilities. It has also grown one sentence per review finding, and `AGENTS.md` restates parts of it.

1. **One section, as the library's philosophy.** Replace "Security Scope" in the README with one section, for example "Design Scope", that states what the library promises in a few short parts: untrusted data it defends against (the security promise), code you supply that it contains (throws, rejections and returned promises from components, callbacks, listeners and sinks are reported, not crashes), and extending the library.
2. **One general rule for extending.** Subclassing, overriding, wrapping and mocking are supported when an override forwards to `super` (or to what it wraps) and keeps the method's contract. Values you supply behave the same on every read. An override, getter or callback that throws where the contract says it returns, calls back into the library mid-operation, answers differently each time, or replaces runtime built-ins is outside what the library promises, and the result is not treated as a bug. Then keep only the few documented extension points as one line each: a replaced `logger.exit()` decides a log entry's exit request (any spy or wrapper counts as replaced, including one that calls through), `setBeforeExitCallback()` wrappers pass the request on unchanged and synchronously, and a `LifecycleManager` method override forwards its own arguments.
3. **Fold the per-case sentences into that rule.** Remove the scattered ones that the rule now covers: the `endsProcessOnExit` getter that calls back, overridden `emit()` or `handleLog()`, removing `process.exit`, rebuilt options passed to `super`, prototype pollution beyond array indices, and similar. Keep a specific line only where the behavior is not obvious from the rule.
4. **`AGENTS.md` links, it does not restate.** Replace its "Stay within the Security Scope" rule with one line: follow the README's section, decline findings outside it, and note them rather than fix them. Update the section link wherever docs point at `#security-scope`.

## Changelog

The `## Unreleased` section has about 600 entries compared with 0.1.0.

1. **Highlights.** Add a short list at the top of Unreleased, about 15 to 20 lines: the breaking changes that most callers will hit, and the big new features (the response size limit, NodeAdapter decoding, the cookie jar bound, the shared Logger sink engine, the lifecycle abort signals and results instead of rejections).
2. **One entry per feature.** Merge entries that describe the same capability (for example all XHRAdapter redirect entries, all cookie jar eviction entries, all lifecycle shutdown entries) into one that states the final behavior. Keep `**BREAKING:**` flags and keep every 0.1.0-to-now difference. Review the merged section against the old one so no fact is lost.
3. Check entries that describe code shared between modules (timeouts that reject `NaN`, the `Infinity` timer cap, promise adoption) against each other, since they came from more than one branch.

## Style

Follow AGENTS.md: no em dashes or semicolons in prose, title case headings, no comparisons with other libraries, docs describe current behavior.
