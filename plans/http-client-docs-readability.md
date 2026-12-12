# Plan: Readable HTTP Client Docs and Changelog

Status: not started. Do it after PR #35 has merged, on a new branch from main (for example `docs-http-readability`), before the next release.

## Why

`docs/http-client.md` and the changelog are accurate, but months of review rounds packed them with edge cases. A typical user has to read past adapter internals and hostile-input details to find the main options, defaults and error codes.

## Docs

- Put what a typical user needs first in `docs/http-client.md`: the main options and their defaults, the error codes and what to do about each, retries, cookies, and short examples.
- Move edge cases (polyfill bodies, shims, hostile getters, runtime quirks) to an "Advanced Details" section near the end, or to source comments where they are implementation detail, such as the `unshift()` peek note.
- Keep every fact that describes behavior a caller can see. Moving it is fine, dropping it is not.

## Changelog

The `## Unreleased` section has about 600 entries compared with 0.1.0.

1. **Highlights.** Add a short list at the top of Unreleased, about 15 to 20 lines: the breaking changes that most callers will hit, and the big new features (the response size limit, NodeAdapter decoding, the cookie jar bound, the shared Logger sink engine, the lifecycle abort signals and results instead of rejections).
2. **One entry per feature.** Merge entries that describe the same capability (for example all XHRAdapter redirect entries, all cookie jar eviction entries, all lifecycle shutdown entries) into one that states the final behavior. Keep `**BREAKING:**` flags and keep every 0.1.0-to-now difference. Review the merged section against the old one so no fact is lost.
3. Check entries that describe code shared between modules (timeouts that reject `NaN`, the `Infinity` timer cap, promise adoption) against each other, since they came from more than one branch.

## Style

Follow AGENTS.md: no em dashes or semicolons in prose, title case headings, no comparisons with other libraries, docs describe current behavior.
