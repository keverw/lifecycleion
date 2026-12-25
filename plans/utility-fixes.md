# Plan: fix small defects in older utility modules

Status: in progress on `fix-utility-edge-cases`. A finished item is removed, so the numbers have gaps. One commit per item, each with a test that fails without its fix.

## 5. `MultiColumnASCIITable` renders one column narrower than `tableWidth`

- **Where:** `src/lib/ascii-tables/multi-column-ascii-table.ts`, around lines 126 and 139: `availableWidth = tableWidth - (numColumns + 1) * 3 + 1`.
- **Problem:** a rendered line is `sum(columnWidths) + 3n + 1` wide, so the right value is `tableWidth - 3n - 1`. The effects:
  - Every table comes out at `tableWidth - 1`, while `docs/ascii-tables.md` calls `tableWidth` the total width. `KeyValueASCIITable` is exact.
  - In flex mode, tables can come out up to 6 columns short.
  - At `getMinimumWidth()` (4n+1) every column gets width 0, so the borders and rows have different lengths.
  - A table nested in a `KeyValueASCIITable` leaves a visible gap on the right.
- **Fix:** correct the formula and check that `getMinimumWidth()` agrees with it. Test every width from the minimum to 100, for 1-6 columns and both modes, and assert that every line is exactly `tableWidth` wide.

## 6. Docs and JSDoc examples that do not match the code

- **`docs/ascii-tables.md`:**
  - The flex description (around line 168) says extra width is split "proportionally based on header lengths", but the code splits it evenly. Either change the code to match, as part of item 5, or reword the docs.
  - The table example (around lines 187-196) shows column widths the code does not produce.
  - The `createSeparator([10, 20])` example (around line 235) shows 34 characters; the code returns 37.
  - Regenerate these examples from the code after item 5.

## 12. `stringifyValue`'s `maxRenderLength` is not held for nested objects

- **Where:** `src/lib/internal/stringify-template-value.ts`, the object branch's truncation entry (around lines 583-610; the array branch has the same shape), and the key allowance in `src/lib/internal/render-budget.ts` (`MIN_KEY_ALLOWANCE`, 256, around lines 87 and 229). The promise is in `docs/stringify-value.md` around line 105.
- **Problem:** when the budget runs out deep in a value, every enclosing object that is still open adds one more `"<key>":"[max length exceeded]"` entry as it resumes, and each of those keys is allowed up to 256 characters. The overshoot grows with nesting depth, where the docs say the output passes the cap "by a marker or two - never by more than a small, fixed amount". `onTruncate` is called once however many markers are written.
- **Repro:** start from `o = 'x'.repeat(100000)` and wrap it `depth` times as `o = { a: o, ['k'.repeat(keyLength)]: 1 }`, then `stringifyValue(o, { maxRenderLength: 1000 })`:
  - depth 50, 1000-character keys: 15,050 characters, 101 markers.
  - depth 200, 300-character keys: 28,724 characters, 197 markers.
  - depth 50, 3-character keys: 2,500 characters, 51 markers.
  - depth 1, 1000-character key: 1,281 characters, 3 markers, which is the documented behavior.
- **Fix:** once one container has written its truncation entry, the containers around it drop their tails without a marker of their own - a flag on the budget that says the tail is already marked - or their trailing key entries are charged and cut against the cap. Test that the output length stays within the cap plus a fixed allowance at depths 1, 50 and 200, that the result is still JSON for a plain object, and that the innermost cut still names its key. Reword the docs sentence if a bound other than "a marker or two" is the result.

## 13. `redactedKeys` normalization withholds every container at the exact entry budget

- **Where:** `src/lib/internal/redact-normalization.ts`, `normalizeAlongRedactPaths`, the `budget <= 0` test around line 385. The budget is `MAX_REDACTION_ENTRIES` (1,000,000) in `src/lib/internal/redact-paths.ts`.
- **Problem:** the budget is charged only when a container is descended into, but it is tested for every key inspected. When it reaches exactly 0 on the last descent, the next key inspected reports "normalization stopped" and withholds every frame still stacked, though none of them has anything left to descend into. It over-masks and never leaks.
- **Repro:** `redactValue({ items: Array.from({ length: 999_998 }, () => ({ x: 1 })) }, { redactedKeys: ['items[*].x.y'] })` replaces all 999,998 elements with `***REDACTION FAILED***` and reports `redactedKeys normalization stopped after 1000000 containers; every container not yet reached was withheld`. No element holds an `x` that is a container, so nothing was left to normalize.
- **To check while here:** with 999,997 elements the same call replaces only the last element and reports nothing. Find out which cap that is, and whether a withheld value with no report is intended.
- **Fix:** test the budget where it is spent - just before the `budget--` and push for a value that is a container to descend into - so a key whose value is not one cannot trip the stop. Test the boundary on both sides: a value that needs exactly the budget is normalized in full with nothing reported, and one container more stops and reports.

## 14. Comments that narrate what the code used to do

- **Where:** `src/lib/internal/`, in files PR #34 did not change:
  - `container-entries.ts` around line 147 ("a first cut ... silently dropped them");
  - `format-reporter.ts` around lines 8 and 33;
  - `mask-value-deep.ts` around line 45;
  - `render-budget.ts` around lines 77-94, 223, 243-245 and 336 ("which is what this did", "previously read");
  - `redact-normalization.ts` around lines 353 and 449 ("It used to be left at that");
  - `resolve-redaction.ts` around line 81;
  - `default-redact-function.ts` around line 28;
  - `path-utils.ts` around line 25;
  - `stringify-template-value.ts` around lines 101 and 583-596;
  - `redact-paths.ts` around lines 39, 456 and 1165.
  - The review also named `is-plain-container.ts` and `report-to-console.ts`; read them for the same wording.
- **Problem:** these comments describe an earlier version of the code and what it got wrong. The project's rule is that comments describe current behavior and the reason for it, and history goes in the changelog.
- **Fix:** rewrite each to state the current rule and why it holds, keeping any example input that explains the rule. No code change and no test.

## 15. `toError()` writes out the text of a thrown value that is not an `Error`

- **Where:** `src/lib/to-error.ts`, `toError()`. `describeError()` inherits it.
- **Problem:** the message is built with `String(value)`, which runs the value's own `toString()`. A plain object gives `[object Object]`, but an array, a `URL` or a class with a `toString()` has its contents written to the log, and nothing masks them. The logger never does that for a message that is not a string (`src/lib/logger/utils/non-string-message.ts`). An async `toString()` that rejects also leaves an unhandled rejection.
- **Repro:** `toError(['secret']).message` gives `Non-error value thrown: secret`, and `toError(new URL('https://u:pw@h/')).message` includes the password. A sink, a `'logger'` event handler or a component that throws such a value logs the same text.
- **Fix:** keep the text of strings and other primitives, and use fixed text for any object or function without calling its `toString()`. The value stays on `cause`. This changes what a public function returns, so it needs a changelog entry and an update to `docs/to-error.md`.

## 16. A thrown plain object is printed as `Cause` with its own `sensitiveFieldNames` ignored

- **Where:** the Cause row and the error-shape check in `src/lib/error-to-string.ts`. The wrapper errors come from `reportCallbackError()` in `src/lib/safe-handle-callback.ts` and the listener in `registerReportErrorListener()`.
- **Problem:** printing a `cause` that is not an error is documented, but a plain object's own `sensitiveFieldNames` applies only when the object is error-shaped. The library creates the wrapper, so the caller has nowhere else to name the fields.
- **Repro:** `errorToString(new Error('w', { cause: { password: 'secret', sensitiveFieldNames: ['password'] } }))` prints the password. So does a callback under `safeHandleCallback()` that throws that object.
- **Fix:** apply a plain-object cause's own `sensitiveFieldNames` to its own keys, and withhold the cause when the list is unusable. Check item 15 first: its fix leaves the value on `cause`, which is what this prints.

## 17. A failing `ArraySink` transformer prints its error text on the console

- **Where:** `terminalLine` in `src/lib/logger/sinks/array.ts`, around line 568, and `consoleFormatHandler()` in `src/lib/internal/format-reporter.ts`.
- **Problem:** when no other sink can take the report, the console line includes the thrown error's message, which can quote a value the entry masks. The logger's own failures and the file and pipe sinks print generic text there.
- **Repro:** log with `redactedKeys: ['password']` to a lone `ArraySink` whose transformer throws `new Error('cannot read ' + entry.params.password)`. The console shows the password.
- **Fix:** print the same generic line as the other sinks. The cause is already on `diagnostic.error`. A comment calls the text console-only, so check first whether it is deliberate.

## 18. A promise from an async `toString()` or an error's getter is left unobserved

- **Where:** the `String(value)` at the end of `stringifyTemplateValue()` in `src/lib/internal/stringify-template-value.ts`, and the member reads in `src/lib/error-to-string.ts` (`Message`, `Name` and the others in that list).
- **Problem:** a value whose `toString()` is async makes `String()` throw. The renderer catches that and prints a marker, but the promise is dropped, so its rejection goes unhandled and ends a Node or Bun process with code 1. The same goes for an error-like value whose `name` or `message` getter returns a promise that rejects.
- **Repro:** `logger.error('{{item}}', { params: { item } })`, or an error with `item` as its `cause` under `errorObject()`, where `item` is a class instance with `async toString() { throw new Error('x') }`.
- **Fix:** read and call the conversion method in one shared guarded helper that observes a promise it returns (`containDeferredResult()` in `src/lib/internal/adopt-promise.ts`), and use it here and for item 15. Observe the promise-valued member reads the same way. Test with an `unhandledRejection` listener.

## 19. An exit made from a sink or an options getter can lose the entry or its code

Both existed before PR #35 and were reproduced. Decide first whether they are worth code: `docs/design-scope.md` does not guarantee the combined outcome of such re-entrant calls, but `docs/logger.md` says each destination gets the entry, so at least one of the two needs to change.

- **A sink that calls `exit(0)` from `write()`:** when nothing holds the exit back, the logger closes every sink on the spot, so the sinks after it in the list are closed before they are handed the entry. The exit code is right. Repro: `new Logger({ sinks: [exitingSink, arraySink], callProcessExit: false }).error('fatal', { exitCode: 3 })` leaves `arraySink` empty.
- **An options getter that calls `exit(0)`:** the options are read before the entry's `exitCode` is recorded, so a `params` getter that exits commits 0 and the entry's 3 is ignored.

## 20. HTTP client points a review raised from reading

Not reproduced. Confirm each with a failing test first, and drop any that does not reproduce.

- **Unguarded callbacks:** a throw from `onWindow` or `readProgress()` in the grace-window timer of `src/lib/http-client/adapters/node-adapter.ts`, or from `onAbandon` in `awaitAdapterSend` in `src/lib/http-client/http-client.ts`, would escape, and in the second case leave `send()` pending. The current callers pass guarded functions.
- **A `'close'` listener that cannot be removed:** each request on a long-lived writable whose `removeListener()` throws would leave one more listener on it.
- **Control characters in a multipart part's `Content-Type`:** `sanitizeContentType()` in `src/lib/http-client/internal/multipart-format.ts` strips only line breaks. A strict parser may refuse the others.
