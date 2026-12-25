# Plan: fix small defects in older utility modules

Status: not started. These modules were not touched by PR #34; the review rounds on it found the defects while probing the whole library. Do this on a new branch from main (for example `fix-utility-edge-cases`), one commit per item, each with a test that fails without its fix.

## 1. `CurlyBrackets.escape` does not round-trip a lone `{{` or `}}`

- **Where:** `src/lib/curly-brackets.ts`: `escape()` (around line 500) and the renderer's unescape step (around line 333).
- **Problem:** `escape()` puts a backslash before every unescaped `{{` and `}}`. The renderer removes those backslashes only when they form a whole `\{{...\}}` placeholder, so a lone escaped `}}` or `{{` keeps its backslash. A lone `\}}` written in a template by hand does the same.
- **Repro:**
  - `CurlyBrackets(CurlyBrackets.escape('{"a":{"b":1}}'), {})` gives `{"a":{"b":1\}}`.
  - `CurlyBrackets(CurlyBrackets.escape('only close }} here'), {})` gives `only close \}} here`.
- **Fix:** the renderer turns every `\{{` into `{{` and every `\}}` into `}}`, paired or not. Test that `render(escape(s), {}) === s` for strings with lone, paired and nested braces.

## 2. `chopBeginningCharacter` / `chopEndingCharacter` always remove one UTF-16 unit

- **Where:** `src/lib/strings.ts`, around lines 270-289. `chopBothBeginningAndEndingCharacters` inherits this.
- **Problem:** they test `startsWith(char)` / `endsWith(char)` and then always do `slice(1)` / `slice(0, -1)`, whatever `char`'s length.
- **Repro:**
  - `chopBeginningCharacter('abc', '')` gives `bc`, because an empty `char` always matches.
  - `chopBeginningCharacter('😀abc', '😀')` gives a lone surrogate followed by `abc`.
  - `chopBeginningCharacter('--abc', '--')` gives `-abc`.
- **Fix:** slice by `char.length`, and return the string unchanged for an empty `char`. Alternatively, refuse a `char` that is not one character, if the name is meant literally. Decide which, and document it in `docs/strings.md`.

## 3. `splitGraphemes` in `strings.ts` mis-splits common emoji

- **Where:** `src/lib/strings.ts`, around line 144. It is used by `src/lib/ascii-tables/ascii-table-utils.ts`, so it reaches the table wrapping and `errorToString`.
- **Problem:** it is a hand-written splitter that handles ZWJ sequences but not VS16 (U+FE0F), skin-tone modifiers, regional-indicator flags, keycaps or Hangul jamo. The docs say it handles emoji correctly.
- **Repro:**
  - `'🇺🇸'` splits into two regional indicators, and `'❤️'` into `❤` and a bare U+FE0F.
  - `'👍🏽'` splits off its skin tone.
  - `ASCIITableUtils.wrapText('🇺🇸🇬🇧🇫🇷🇩🇪🇯🇵', 5)` splits the French flag across two lines.
- **Fix:** have `strings.ts`'s `splitGraphemes` delegate to `src/lib/internal/graphemes.ts`'s `splitGraphemes`. That one uses `Intl.Segmenter`, falls back to code points, and `datamask` already uses it. Keep the public signature. Add the cases above to `strings.test.ts` and an ASCII-table wrapping test.

## 4. `maskEmail` drops everything after a second `@`

- **Where:** `src/lib/datamask.ts`, around line 184: `const [user = '', domain = ''] = value.split('@')`.
- **Repro:** `maskEmail('a@b@evil.example.com')` gives `a@b`, and `maskEmail('"john@doe"@example.com')` loses the domain.
- **Fix:** split at the last `@`, since the domain part cannot contain one and a quoted local part can. Check what the original `datamask` package does first, since the docs promise its API. If it truncates too, decide whether to match it or document the difference.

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
- **`src/lib/strings.ts` `characterAllowedOnly` JSDoc:**
  - The case-insensitive example (around line 225) claims `"Hello"`; the code returns `"hello"`. `docs/strings.md` already has this right.
  - The replacement example (around line 230) claims `"Hello---"`; the code returns `"Hello----"`, since four characters are disallowed.

## 7. `generateID('ulid', 0)` ignores the seed

- **Where:** `src/lib/id-helpers.ts`, around line 115: `return ulid(seedTime)`. `IDHelpers('ulid').generateID(0)` goes through the same call.
- **Problem:** ulid 3.0.2 reads its seed as `!seedTime || isNaN(seedTime) ? Date.now() : seedTime`, so a seed of `0` is replaced by the current time. The JSDoc and docs promise any non-negative finite millisecond seed is embedded, and `uuid7` and `objectID` honor `0`.
- **Repro:** `decodeTime(generateID('ulid', 0))` gives the current time, not `0`.
- **Fix:** pass a seed of `0` to ulid in a form it accepts, for example through `monotonicFactory` or by encoding the time with `encodeTime(0, 10)` plus random characters. Test that `decodeTime` returns `0`.

## 8. `generateID` seeds a format cannot hold are handled three ways

- **Where:** `src/lib/id-helpers.ts`, lines 95-117.
- **Problem:** the validation lets through any non-negative finite seed, but:
  - a fractional seed (`1500.5`) is floored by `uuid7` and `objectID`, while `ulid` throws `ULIDError: Time must be an integer`, not the documented `TypeError`;
  - a seed past the field's width wraps silently: `objectID` at 2^32 s gives timestamp field `00000001`, and `uuid7` at 2^48 ms gives `00000000-0000-…`, while `ulid` at 2^48 throws `ULIDError`.
- **Fix:** decide one rule - floor fractions, and refuse a seed past the format's maximum (2^48 - 1 ms for `uuid7` and `ulid`, 2^32 - 1 s for `objectID`) with a `TypeError`, before any library is called. Document the maximum per format in `docs/id-helpers.md` and test each boundary.

## 9. `LRUCache.set()` docs disagree on an oversized write and on expiry order

- **Where:** `docs/lru-cache.md` around lines 96, 106 and 165; code in `src/lib/lru-cache/index.ts` around lines 256-280.
- **Problem:** the code sweeps expired entries before it checks the write's size, so a skipped oversized write still removes unrelated expired entries and emits their `expired` events. The docs say the skip happens "without changing cache state" and "leaves the cache unchanged", and line 165 says expired entries are removed "after inserting the new value". The tests (`index.test.ts` around lines 734 and 820) pin the sweep-first behavior.
- **Fix:** keep the code and reword the docs: the skip leaves the key's entry and the written value untouched, expired entries are swept at the start of every `set()`, skipped or not, and the sweep runs before inserting.

## 10. `formatJSON` returns the text `undefined`

- **Where:** `src/lib/json-helpers.ts`, line 12.
- **Problem:** for `undefined`, a function or a symbol, `JSON.stringify` returns `undefined`, and the concatenation turns it into the string `"undefined"` (or `"undefined\n"` with `isHuman`), which `JSON.parse` cannot read. The JSDoc promises "The formatted JSON string".
- **Fix:** decide whether to throw a `TypeError` for a value JSON cannot represent, or to return `undefined` with the return type widened to match. Document it and test all three inputs.

## 11. `removeEmptyStringsFromArray` docs don't say the kept strings are trimmed

- **Where:** `src/lib/arrays.ts` lines 7-17; `docs/arrays.md` line 44.
- **Problem:** the kept items come back trimmed (`['  hello  ', '', '\tworld\n']` gives `['hello', 'world']`), while the docs say only that each item "is trimmed before checking".
- **Fix:** reword the docs to say the returned strings are trimmed, and add a JSDoc to match. No code change.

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

## 21. `errorObject()` leftovers from the last PR #35 review

All reproduced, except that the slow test timed out only on reviewers' machines.

- **A slow test, first, since it can fail CI at random:** `an errorObject() entry holds its prefix and its error to the render limit` in `src/lib/logger/exit-completed.test.ts` renders six very large entries. It takes about 2 seconds on CI and ran past the 5 second test timeout for several reviewers. Split the cases into their own tests, or use fewer.
- **The private marker can still be answered by a `Proxy`:** `handleLog()` finds out that a call came from `errorObject()` by reading the `ERROR_OBJECT_ENTRY` symbol from the options, and expects the symbol itself as the value. An options `Proxy` that returns the key it is asked for passes that check, so `logger.info()` writes out an `error` the options hold, unmasked. Do not patch the check again. Pass the kind of entry to `handleLog()` as an argument of its own, from both `Logger` and `LoggerService`, and never read it from the caller's options. Test with proxies that answer `true` and that echo the key.
- **JSON output drops the error after a long prefix:** the prefix and the error each get the render limit, but `renderJSONLine()` in `src/lib/logger/sinks/internal/render-json-line.ts` cuts the joined message at one limit from the start. With a prefix over about 1,000,000 characters, such as a request body, `FileSink` and `NamedPipeSink` with `jsonFormat: true` lose the error, while text output keeps it. Consider one limit for the whole line that leaves room for the error first, applied in the logger, so every sink gets a line it does not cut again.
- **A prefix near the engine's string limit:** filling in a placeholder can push a prefix of about 512 MB past what Node allows. `CurlyBrackets()` then throws after the entry's exit was recorded, so the exit stays pending and never runs. Fall back to a bounded prefix when the render throws, and still run the exit. The same change could stop filling in placeholders past the cut, which is wasted work today.
