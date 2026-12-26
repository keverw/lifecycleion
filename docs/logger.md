# Logger

A modern, flexible logging library with sink-based architecture, template string support, and built-in redaction.

<!-- toc -->

- [Features](#features)
- [Installation](#installation)
- [Quick Start](#quick-start)
  - [Simple Logging](#simple-logging)
  - [Log Level Filtering](#log-level-filtering)
    - [Log Levels](#log-levels)
    - [Log Level Use Cases](#log-level-use-cases)
    - [Per-Sink Filtering](#per-sink-filtering)
  - [Exit Codes](#exit-codes)
  - [Template Strings With Parameters](#template-strings-with-parameters)
    - [Nested Object Support](#nested-object-support)
  - [Redaction of Sensitive Data](#redaction-of-sensitive-data)
    - [Nested Object Redaction](#nested-object-redaction)
    - [Wildcards Over Arrays](#wildcards-over-arrays)
    - [A Path Names a Location, Not a Value](#a-path-names-a-location-not-a-value)
    - [Path Grammar](#path-grammar)
    - [Custom Redaction Function](#custom-redaction-function)
    - [Redaction Fails Closed](#redaction-fails-closed)
    - [Finding Out _Why_ Redaction Failed](#finding-out-_why_-redaction-failed)
  - [When a Value Cannot Be Rendered](#when-a-value-cannot-be-rendered)
    - [Controlling How a Value Is Masked](#controlling-how-a-value-is-masked)
    - [What the Default Reveals](#what-the-default-reveals)
  - [Tags for Categorization and Filtering](#tags-for-categorization-and-filtering)
    - [Use Cases](#use-cases)
    - [Notes](#notes)
  - [Multiple Sinks](#multiple-sinks)
  - [Dynamic Sink Management](#dynamic-sink-management)
    - [Important Notes](#important-notes)
  - [Service Loggers](#service-loggers)
  - [Entity Loggers](#entity-loggers)
    - [Game Engine Example](#game-engine-example)
    - [Session Management With UUIDs](#session-management-with-uuids)
    - [Worker Pool Example](#worker-pool-example)
    - [Key Points](#key-points)
  - [Setting Exit Callback After Construction](#setting-exit-callback-after-construction)
- [Built-In Sinks](#built-in-sinks)
  - [ConsoleSink](#consolesink)
    - [Log Level Control](#log-level-control)
    - [Mute/Unmute Control](#muteunmute-control)
  - [ArraySink](#arraysink)
    - [With Transformer](#with-transformer)
  - [FileSink](#filesink)
    - [Log Level Control for Files](#log-level-control-for-files)
    - [File Naming](#file-naming)
    - [Features](#features-1)
    - [Error Handling & Retry](#error-handling--retry)
    - [Health Monitoring](#health-monitoring)
    - [Flush Pending Writes](#flush-pending-writes)
  - [NamedPipeSink](#namedpipesink)
    - [Queueing, Outages and Close](#queueing-outages-and-close)
    - [Pipe Readers and Reconnecting](#pipe-readers-and-reconnecting)
    - [Failure Shape](#failure-shape)
    - [Error Handling & Reconnection](#error-handling--reconnection)
    - [Custom Formatter](#custom-formatter)
    - [Setup](#setup)
- [API Reference](#api-reference)
  - [Logger Methods](#logger-methods)
  - [Options for Log Methods](#options-for-log-methods)
  - [Logger Configuration](#logger-configuration)
    - [Sink Error Handling](#sink-error-handling)
      - [Where Errors Go When the Logger Cannot Log Them](#where-errors-go-when-the-logger-cannot-log-them)
    - [Exit Behavior](#exit-behavior)
- [Capturing Reported Errors](#capturing-reported-errors)
- [Where Failures Go](#where-failures-go)
  - [Why the Fall-Back Is the Console](#why-the-fall-back-is-the-console)
  - [Routing Diagnostics Away From the Console](#routing-diagnostics-away-from-the-console)
  - [Standalone Renderers Are Different](#standalone-renderers-are-different)
- [EventEmitter Integration](#eventemitter-integration)
  - [Exit Event Phases](#exit-event-phases)
- [Custom Sinks](#custom-sinks)
- [LogEntry Structure](#logentry-structure)
  - [Important Notes](#important-notes-1)
  - [Security Note](#security-note)
- [Testing](#testing)
  - [With Transformer for Consistent Test Snapshots](#with-transformer-for-consistent-test-snapshots)
  - [With Console Sink for Debugging Tests](#with-console-sink-for-debugging-tests)
- [Frontend/Browser Usage](#frontendbrowser-usage)
  - [Features](#features-2)
  - [With Additional Sinks and Redaction](#with-additional-sinks-and-redaction)
- [Architecture Overview](#architecture-overview)
  - [Sink-Based Design](#sink-based-design)

<!-- tocstop -->

## Features

- **Sink-Based Architecture**: Write logs to multiple destinations simultaneously (console, files, named pipes, custom sinks)
- **Dynamic Sink Management**: Add, remove, and query sinks at runtime
- **Log Level Filtering**: Filter logs by severity on a per-sink basis with dynamic control
- **Debug Mode**: Separate debug log type with gray color, filtered by default
- **Template Strings**: Use `{{variable}}` syntax for dynamic log messages
- **Redaction**: Built-in support for masking sensitive data (passwords, API keys, etc.)
- **Tags**: Categorize and filter logs with optional string tags
- **Service Loggers**: Create scoped loggers with service names
- **Entity Loggers**: Create loggers for specific instances within services (components, game objects, workers, sessions)
- **EventEmitter Integration**: React to logging events for monitoring and alerting
- **Error Handling**: Custom error handlers for sink failures with access to the failing sink
- **Closed State Tracking**: All sinks track closed state and prevent writes after closing
- **File Rotation**: Automatic log file rotation based on size and date
- **Named Pipe Support**: Write to named pipes for log aggregation (Linux/macOS)
- **Browser & Node.js**: Works in both environments with appropriate color support
- **TypeScript**: Definitions for the published logger APIs

## Installation

```typescript
import {
  Logger,
  ConsoleSink,
  ArraySink,
  FileSink,
  NamedPipeSink,
} from 'lifecycleion/logger';
```

## Quick Start

### Simple Logging

```typescript
import { Logger, ConsoleSink } from 'lifecycleion/logger';

const logger = new Logger({
  sinks: [new ConsoleSink({ colors: true, timestamps: true })],
});

logger.error('Error message');
logger.warn('Warning message');
logger.notice('Important notice');
logger.success('Operation successful');
logger.info('Application started');
logger.debug('Debug information'); // Filtered by default
```

### Log Level Filtering

Control which log levels are output on a per-sink basis using the `LogLevel` enum:

```typescript
import { Logger, ConsoleSink, LogLevel } from 'lifecycleion/logger';

// Default behavior: INFO level (shows ERROR, WARN, NOTICE, SUCCESS, INFO)
const consoleSink = new ConsoleSink();
const logger = new Logger({ sinks: [consoleSink] });

logger.error('Error message'); // ✓ Shown
logger.warn('Warning message'); // ✓ Shown
logger.notice('Notice message'); // ✓ Shown
logger.success('Success message'); // ✓ Shown
logger.info('Info message'); // ✓ Shown
logger.debug('Debug message'); // ✗ Hidden (filtered out)

// Enable debug mode to see all logs
consoleSink.setMinLevel(LogLevel.DEBUG);
logger.debug('Now this debug message shows!'); // ✓ Shown

// Set to only show errors and warnings
consoleSink.setMinLevel(LogLevel.WARN);
logger.error('Error shown'); // ✓ Shown
logger.warn('Warning shown'); // ✓ Shown
logger.info('Info hidden'); // ✗ Hidden

// Check current level
console.log(consoleSink.getMinLevel()); // LogLevel.WARN
```

#### Log Levels

The `LogLevel` enum uses numeric values where lower numbers = higher priority:

```typescript
enum LogLevel {
  ERROR = 0, // Critical failures and errors
  WARN = 1, // Potential problems or degraded functionality
  NOTICE = 2, // Normal but significant condition
  SUCCESS = 3, // Positive confirmations of operations
  INFO = 3, // Same level as SUCCESS (routine operational info)
  DEBUG = 4, // Verbose development and debugging details
  RAW = 99, // Special: always shown regardless of minLevel
}
```

When you set `minLevel` to a specific level, all logs at that level **and higher priority** (lower numbers) are shown:

- `LogLevel.ERROR` → Only errors
- `LogLevel.WARN` → Errors and warnings
- `LogLevel.NOTICE` → Errors, warnings, and important notices
- `LogLevel.INFO` → Errors, warnings, notices, success, and info messages (default)
- `LogLevel.DEBUG` → Everything including debug messages

**Note:** `RAW` logs are always output regardless of the `minLevel` setting, as they're intended for unformatted output that bypasses filtering.

#### Log Level Use Cases

Understanding when to use each log level helps maintain consistent, meaningful logs:

```typescript
// ERROR - Something is broken
logger.error('Database connection failed');
logger.error('Failed to process payment');

// WARN - Potential problem or degraded functionality
logger.warn('Slow query detected: 2.5s');
logger.warn('API rate limit at 90%');
logger.warn('Disk space running low: 5% remaining');

// NOTICE - Important but not problematic (blue, stands out)
logger.notice('Configuration loaded from defaults');
logger.notice('Running in fallback mode');
logger.notice('First-time user onboarding triggered');
logger.notice('Scheduled maintenance in 10 minutes');

// SUCCESS - Positive confirmation of operations
logger.success('User registration complete');
logger.success('Payment processed successfully');
logger.success('Database migration completed');

// INFO - Routine operational information
logger.info('Request received: GET /api/users');
logger.info('Cache hit for key: user:123');
logger.info('Background job started');

// DEBUG - Verbose development details
logger.debug('Parsing JWT token');
logger.debug('Cache miss, fetching from DB');
logger.debug('Request headers: {...}');
```

**Key distinction between NOTICE and INFO:** Use `notice` for information that warrants attention but isn't a problem (sits between WARN and INFO in priority). Use `info` for routine operational logs that track normal activity.

#### Per-Sink Filtering

Different sinks can have different log levels:

```typescript
import { FileSink, ConsoleSink, LogLevel } from 'lifecycleion/logger';

const consoleSink = new ConsoleSink({
  minLevel: LogLevel.INFO, // Console shows INFO and above
});

const fileSink = new FileSink({
  logDir: './logs',
  basename: 'debug',
  minLevel: LogLevel.DEBUG, // File captures everything including debug
});

const logger = new Logger({
  sinks: [consoleSink, fileSink],
});

logger.debug('Debug info');
// Console: ✗ Not shown
// File: ✓ Written

logger.info('Important info');
// Console: ✓ Shown
// File: ✓ Written
```

### Exit Codes

You can specify an exit code to terminate the process after logging:

```typescript
const logger = new Logger({
  sinks: [new ConsoleSink({ colors: true })],
});

// Exit with code 0 (success)
logger.info('Process completed successfully', { exitCode: 0 });

// Exit with code 1 (error)
logger.error('Fatal error occurred', { exitCode: 1 });

// Exit with custom code
logger.error('Configuration error', { exitCode: 2 });

// No exit code = no exit (default behavior)
logger.error('Non-fatal error'); // Process continues
```

**Notes:**

- The exit code is included in the `LogEntry` that sinks receive, so custom sinks can see when a log will trigger an exit
- The `exitCode` must be a number. Non-numeric values (including numeric strings) are ignored and won't trigger exit. `NaN` is a number, so it is not ignored: the entry exits exactly as `logger.exit(NaN)` does - code 1 for a real exit (recorded as `entry.exitCode: 1`, with one exception described in [Exit Behavior](#exit-behavior)), or a simulated exit that keeps `NaN` as a failure code
- When several exits overlap, the last non-zero code wins until the exit is committed, as described in [Exit Behavior](#exit-behavior)
- A message is typed as a string. One that is not, such as a value passed from JavaScript, is still logged, without filling in `params`, and its `exitCode` counts as usual. An `Error` is logged as its name and message (`Error: boom`), and a number, `null` or another primitive as its text. Any other object is logged as `[message is an object, not a string]`, and a function likewise, since nothing would mask a secret in it. Pass an object in `params`, where `redactedKeys` applies
- An `exitCode` still counts after the logger has closed. That includes an exit that is committing, which closes the logger. The entry itself is not written, but the request reaches `exit()` exactly as a direct call would. So it can replace a pending code, be reported as ignored behind a committed real exit, or start the next simulated exit

### Template Strings With Parameters

```typescript
const logger = new Logger({
  sinks: [new ConsoleSink({ colors: true })],
});

logger.info('User {{userID}} logged in from {{ip}}', {
  params: {
    userID: 456,
    ip: '10.0.0.30',
  },
});
// Output: "User 456 logged in from 10.0.0.30"

logger.success('Payment of ${{amount}} processed for order {{orderId}}', {
  params: {
    amount: 99.99,
    orderId: 'ORD-12345',
  },
});
// Output: "Payment of $99.99 processed for order ORD-12345"
```

#### Nested Object Support

Templates support nested object properties using dot notation, array indexes, and quoted bracket keys:

```typescript
logger.info('User {{user.name}} (ID: {{user.id}}) from {{session.ip}}', {
  params: {
    user: {
      id: 123,
      name: 'Alice',
      role: 'admin',
    },
    session: {
      ip: '192.168.1.1',
      duration: 3600,
    },
  },
});
// Output: "User Alice (ID: 123) from 192.168.1.1"
```

```typescript
logger.info('Primary user {{users[0].name}} from {{sessions[0].ips[1]}}', {
  params: {
    users: [{ name: 'Alice' }],
    sessions: [{ ips: ['10.0.0.1', '10.0.0.2'] }],
  },
});
// Output: "Primary user Alice from 10.0.0.2"
```

```typescript
logger.info(
  'User {{user["display-name"]}} with public ID {{metadata["public-id"]}}',
  {
    params: {
      user: { 'display-name': 'Alice' },
      metadata: { 'public-id': 'USR-12345' },
    },
  },
);
// Output: "User Alice with public ID USR-12345"
```

**Error objects** work naturally with dot-path access:

```typescript
try {
  await db.connect();
} catch (error) {
  const err = toError(error);
  logger.error('Database connection failed: {{error.message}}', {
    params: { error: err },
  });
  // Output: "Database connection failed: Connection refused"
}
```

Normalizing the caught value with [`toError`](./to-error.md) ensures `{{error.message}}` always resolves to a string - without it, a thrown string or plain object would produce `(null)` in the output. Libraries and native APIs occasionally throw non-`Error` values.

Use `toError` rather than hand-rolling `error instanceof Error ? error : new Error(String(error))`: both halves of that idiom can throw. `instanceof` walks a prototype chain, which a revoked `Proxy` refuses, and `String()` invokes `toString`/`Symbol.toPrimitive` - on a value created with `Object.create(null)` it raises a `TypeError` of its own, from the line that was only trying to normalize an error. `toError` guards both and keeps the original on `cause`.

The normalized `err` is also captured in `params` for structured sinks that need the full error object or stack trace. Because the pattern only wraps non-`Error` values, original `Error` stack traces are preserved when the thrown value was already an `Error`.

### Redaction of Sensitive Data

Redaction is specified per-log to match the specific structure being logged:

```typescript
const logger = new Logger({
  sinks: [new ConsoleSink({ colors: true })],
});

logger.info('Login attempt for user {{username}}', {
  params: {
    username: 'john_doe',
    password: 'super_secret_123', // This will be redacted
    ip: '10.0.1.50',
  },
  redactedKeys: ['password'],
});
// Output: "Login attempt for user john_doe"
// But password is masked in params

logger.warn('API call with key {{apiKey}}', {
  params: {
    apiKey: 'sk_live_1234567890', // This will be redacted
    endpoint: '/api/users',
  },
  redactedKeys: ['apiKey'],
});
```

#### Nested Object Redaction

Redaction supports nested object properties, array indexes, and quoted bracket keys, just like templates:

```typescript
logger.info('User login attempt', {
  params: {
    user: {
      username: 'alice',
      password: 'secret123', // Will be masked
      email: 'alice@example.com',
    },
    credentials: {
      apiKey: 'sk_live_1234567890', // Will be masked
      sessionId: 'abc123',
    },
    personalInfo: {
      ssn: '123-45-6789', // Will be masked
      address: '123 Main St',
    },
  },
  redactedKeys: ['user.password', 'credentials.apiKey', 'personalInfo.ssn'],
});

// The params object will have nested values redacted:
// user.password → '********3'
// credentials.apiKey → 's****************0'
// personalInfo.ssn → '1*********9'
```

```typescript
logger.info('User login attempt', {
  params: {
    users: [
      {
        username: 'alice',
        password: 'secret123', // Will be masked
      },
    ],
  },
  redactedKeys: ['users[0].password'],
});
```

For simple identifier-style keys, dot notation and quoted bracket notation are equivalent. For example, `user.password` and `user["password"]` resolve to the same field.

```typescript
logger.info('User login attempt', {
  params: {
    users: [
      {
        'display-name': 'alice',
        'password-hash': 'secret123', // Will be masked
      },
    ],
  },
  redactedKeys: ['users[0]["password-hash"]'],
});
```

**Note:** Dot notation, array indexes, quoted bracket keys like `users[0]["password-hash"]`, and the array wildcard `users[*].password` are all supported. Quoting is only required for a key that contains `.`, `[` or `]`. The path `users[0].password-hash` resolves the same as `users[0]["password-hash"]`.

A bare name therefore addresses a top-level key only: `redactedKeys: ['password']` masks `params.password` and leaves `params.user.password` rendered. Name the path to reach it.

#### Wildcards Over Arrays

A wildcard segment addresses **every element of an array**. `*` and `[*]` are the same rule written two ways, so `users.*.password` and `users[*].password` are interchangeable:

```typescript
logger.info('User login attempt', {
  params: {
    users: [
      { username: 'alice', password: 'secret123' }, // Will be masked
      { username: 'bob', password: 'secret456' }, // Will be masked
    ],
  },
  redactedKeys: ['users[*].password'],
});
```

It stands in for an array **index**, and only for one. That has two consequences worth knowing:

- **A plain object is not expanded over.** Where the parent is an object, a wildcard is the key literally spelled `*` - the same key `users["*"]` addresses - and nothing else. Naming one field never quietly masks the whole bag it sits in. An object whose keys happen to read as numbers, `{ users: { '0': { password } } }`, is still an object and is still not expanded over.
- **An array's named properties are not expanded over either.** `items[*]` masks the elements of `items` and leaves a property such as `items.note` alone, exactly as `items[0]` does.

`*`, `[*]` and the quoted `["*"]` are all the same segment, so quoting is **not** an escape hatch: `items["*"]` expands over every element when `items` is an array, exactly as `items[*]` does.

That is the grammar's existing rule rather than a wildcard exception. Quoting disambiguates a key that contains a delimiter, but it never changes what a segment means. The same is already true of numbers. The paths `users[0]`, `users["0"]`, `users['0']` and `users.0` are one entry, and that one entry addresses both an array's slot `0` and a plain object's key `"0"`, because the parser does not distinguish an index from a name and the container decides. The consequence for wildcards is simply that there is no spelling which addresses only a named property called `*` on an array.

A concrete path such as `users[0].password` masks that one element, and where both a concrete entry and a wildcard match the same location, the concrete one is the key handed to a [`redactFunction`](#custom-redaction-function).

A wildcard that resolves to nothing - the parent is missing, or is not a container - masks nothing and does not warn, exactly as an unreachable concrete path does. It adds no failure mode of its own: a container that genuinely refuses to be read still fails closed and still reports, wildcard or not.

#### A Path Names a Location, Not a Value

This section is the one description of path behavior for all three surfaces that redact - the logger's `redactedKeys`, [`errorToString`](./error-to-string.md#additional-info--sensitive-fields)'s `sensitiveFieldNames`, and [`stringifyValue`](./stringify-value.md#redacting-while-rendering)'s `redactedKeys`. They share the parser and the walk, so what follows holds for each of them.

If one object is reachable by two paths, masking one leaves the other in the clear, because only one of them was named:

```typescript
const account = { apiKey: 'sk-live-abcdefghijkl' };

logger.info('sync', {
  params: { account, snapshot: { account } },
  redactedKeys: ['account.apiKey'],
});
// redactedParams.account.apiKey           → 's******************l'
// redactedParams.snapshot.account.apiKey  → 'sk-live-abcdefghijkl'
```

Both entries are the same object, so the second one is the first one unmasked. Name every path you want masked - here, `['account.apiKey', 'snapshot.account.apiKey']`.

Where that shows up depends on the surface. The rendered log message is unaffected unless it interpolates the second path, but a structured sink walks the whole of `redactedParams` and reaches it. The `redactValue` function hands the alias back as it came in, and `errorToString` prints it, since it renders every entry of `additionalInfo` into the table.

This falls out of what a path means and is not an oversight to work around. Masking by value instead would mean that naming one key silently rewrote a value somewhere else in the payload that you never mentioned, which is the opposite of the guarantee that redacted output differs from unredacted output only where a value was masked. It also cannot be done reliably in one pass, since whether the alias is masked would depend on which of the two paths the walk happened to reach first.

#### Path Grammar

An unquoted path segment is a run of name characters - letters, digits, combining marks, `_`, `$`, `@` and `-` - so ordinary key names need no quoting: `user.password-hash` and `users[0].api-key` both work. A key that contains anything else, including a delimiter, whitespace, or any other punctuation, needs the quoted bracket form, which is the only way to disambiguate it: `user["a.b"]`, `user["my key"]`, `user["a+b"]`. An entry the grammar rejects, such as a trailing dot or an unterminated bracket, keeps only its literal reading - a key spelled exactly that way - and its nested reading is dropped. The logger reports that as a diagnostic with `kind: 'redaction'` and the entry as written in `path`, because it is a configuration error you can act on without seeing the payload. A valid path that simply matches nothing is not reported.

`*` and `[*]` are segments of their own, and only as a whole segment: `users[*].password` and `users.*.password` parse, while a partial wildcard such as `us*rs` or `a.*b` does not and therefore redacts nothing. The quoted `["*"]` is the same segment rather than an escape hatch - see [Wildcards Over Arrays](#wildcards-over-arrays).

This is the redaction grammar. A `{{placeholder}}` in a message template uses the same syntax minus the wildcard, since a placeholder renders one value and there is nothing for `{{users[*].name}}` to print - it is left in the message verbatim, as any unparseable placeholder is.

[`errorToString`](./error-to-string.md#additional-info--sensitive-fields) uses this same syntax for the `sensitiveFieldNames` list it reads off an error, so one mental model covers both. The two agree on bare names, dotted paths, array indexes, and quoted bracket keys. They differ only in what happens when the list itself is unusable, where `errorToString` drops `additionalInfo` wholesale.

#### Custom Redaction Function

You can customize how values are masked at the logger level:

```typescript
const logger = new Logger({
  sinks: [new ConsoleSink({ colors: true })],
  redactFunction: (key, _value) => `[REDACTED-${key}]`,
});

logger.info('API call', {
  params: { apiKey: 'sk_12345' },
  redactedKeys: ['apiKey'],
});
// apiKey will be masked as: [REDACTED-apiKey]
```

Naming a plain object or an array in `redactedKeys` masks **each value inside it** and keeps the shape, so a structured sink still receives an object or an array rather than one masked string.

Naming the `sensitiveFieldNames` of a plain object or array inside `params`, such as `inner.sensitiveFieldNames`, or an item in that list, masks everything in `inner`, as it does in [`errorToString()`](./error-to-string.md#additional-info--sensitive-fields). The logger does not apply such a list by itself.

Any **other** value whose string form is produced rather than being the value itself - an `Error`, a `Date`, a `URL`, a `Map`, a class instance, a function, a symbol, and `null` or `undefined` - has no shape worth rebuilding and is replaced outright with `***REDACTED***`. It is deliberately not stringified and partially masked: the default keeps a value's first and last characters, and for a `URL` or a custom `toString` that is exactly where a secret tends to sit. A string shorter than 8 characters is replaced the same way, since a proportional mask of something that short hides almost nothing.

Return `null` to defer to the default masking for that value, so you can special-case a few keys without reproducing the default for the rest:

```typescript
const logger = new Logger({
  sinks: [new ConsoleSink({ colors: true })],
  redactFunction: (key, _value) => (key === 'apiKey' ? '[hidden]' : null),
});
// apiKey → [hidden]; every other redacted key gets the default masking
```

To render a literal null, return the string `'null'`. Returning **nothing** defers as well: `undefined` is read exactly as `null`, so a function that handles a few keys and falls off the end for the rest masks them by default.

The same function and the same deferral rule work with [`errorToString`](./error-to-string.md#choosing-how-values-are-masked), which shares this default and passes the same key and stringified value.

Keep it a pure function that takes a key and a value and returns the replacement. It runs in the middle of a log call, so it should not log, exit or close the logger.

#### Redaction Fails Closed

Your `redactFunction` is your code, and the values it is handed are your callers' - either can fail. Redaction runs inside `handleLog`, which must not throw out of a `logger.info()`, so a failure is contained. What it must never do is leave the original value in place: the rendered message is built from the redacted params, so falling through would print the very value redaction was asked to hide, to every sink.

A value whose redaction fails is replaced with `REDACTION_FAILED_MARKER`:

```typescript
import { REDACTION_FAILED_MARKER } from 'lifecycleion/logger';

REDACTION_FAILED_MARKER; // '***REDACTION FAILED***'
```

Five failure modes, all fail closed:

| What failed | Result |
| --- | --- |
| Your `redactFunction` throws for a key | That key becomes the marker, while every other param redacts normally |
| Your `redactFunction` returns a promise (an `async` function) | Same - that key becomes the marker, and a rejection of the promise is observed rather than left unhandled |
| A value cannot be stringified (a `toString` that throws) | Same - that key becomes the marker |
| A param cannot be read (a getter that throws) | That key becomes the marker where it sits, while every other param, including the redacted one, redacts normally |
| The `params` object cannot be read at all (a revoked `Proxy`, a throwing `ownKeys`) | **Only** the redacted keys are returned, each set to the marker. Other params are dropped from `redactedParams` |

Large graphs can also exhaust the bounded inspection budget and produce this marker. Within one redaction operation, repeated references to the same successfully inspected error or class instance reuse that inspection, including across separate row objects. Each reuse checks for references to ancestors currently being redacted. Distinct objects still require separate inspections and can reach the limit. The cache does not persist between log calls.

The marker is deliberately distinct from an ordinary `***` mask. An operator seeing `***` concludes redaction worked, so a broken `redactFunction` would otherwise hide itself behind output that looks successful.

A `params` object that contains itself is **not** a failure. It is walked and redacted normally, and the message reads `[circular]` where it repeats, as it does with no redaction. So does `entry.redactedParams` where the loop runs through something that was masked. Any other loop stays a real one there, so a sink that serializes `redactedParams` itself has to handle it.

`entry.params` is unaffected by any of this and still carries the raw values, exactly as it does on the success path. Only `entry.redactedParams` and the rendered `message` are substituted. A sink that wants to detect the condition should compare against the exported constant rather than hard-coding the literal.

#### Finding Out _Why_ Redaction Failed

The marker says that redaction failed, never why. Logger-owned formatting failures are reported as `LoggerDiagnostic` values:

```typescript
const logger = new Logger({
  sinks: [applicationSink],
  diagnosticSinks: [diagnosticSink],
});

logger.on<LoggerDiagnostic>('diagnostic', (diagnostic) => {
  if (diagnostic.kind !== 'redaction') return;

  metrics.increment('redaction.failed', { path: diagnostic.path });
});
```

A diagnostic has `kind: 'redaction'` when masking failed and `kind: 'render'` when a value refused to be read or converted to text. It carries the normalized cause in `error` and the structural location in `path`. Each kind is emitted at most once per formatting operation. Ordinary bounds such as `[circular]` and `[max depth exceeded]` are not failures.

### When a Value Cannot Be Rendered

Rendering degrades rather than failing: a param that refuses to be read becomes a marker (`[unrenderable]`, `<unrenderable: value>`) and the line still goes out. The accompanying render diagnostic explains why without routing another ordinary log entry through the logger.

A standalone `stringifyValue()`, `errorToString()`, `serializeError()`, or `CurlyBrackets()` call has no logger diagnostic channel. Those functions retain their per-call `onFormatError` option. Without one, they use the standard global `'error'` reporting path.

> **If your own sink, formatter, or diagnostic writer calls a standalone renderer, pass it an `onFormatError`.** The callback must terminate locally. Do not report that failure through the same logger diagnostic channel, because the diagnostic delivery would invoke the writer again. Throwing inside `onFormatError` does not escape because renderer callbacks are guarded. To use the logger's terminal fallback, retain the failure in the callback and then throw or reject from `writeDiagnostic()` itself.

The cause is not put into the ordinary log line. It came from caller-owned code such as a getter, `toString`, or `redactFunction`, and may itself contain the value. It is available on `LoggerDiagnostic.error`. Treat it like exception telemetry when forwarding it.

`errorObject()` formats the error and its params separately, so each operation can emit one diagnostic per kind. The lengths are separate too: the rendered error is held to 1,000,000 characters and the prefix to 100,000, so a long prefix cannot push the error off the line. A value that fails both redaction and rendering emits both kinds.

The guarantee is about redaction _failing_: a key that this attempts to redact never keeps its original value. It is not a guarantee that every sensitive value is found. A valid `redactedKeys` entry that matches nothing redacts nothing and is skipped. Invalid syntax is reported as a redaction diagnostic, and an ambiguous dotted entry covers both its nested and literal readings.

#### Controlling How a Value Is Masked

Your function is handed the key and the value **already stringified** - it is always a `string`, whatever the original was - and a string is the ordinary thing to hand back. The other returns are control signals rather than replacement values, ways of saying "you do the masking":

| return            | meaning                                             |
| ----------------- | --------------------------------------------------- |
| a `string`        | the replacement text, used as-is                    |
| `null`            | use the default masking                             |
| a `number`        | use the default masking at that percent, e.g. `70`  |
| a masking request | the library's masking with your settings, see below |
| `undefined`       | use the default masking, exactly as `null` does     |

```typescript
type RedactFunction = (keyName: string, value: string) => RedactFunctionResult;

type RedactFunctionResult =
  string | number | RedactMaskConfig | null | undefined;
```

A masking request asks for the library's own masking with different settings:

```typescript
interface RedactMaskConfig {
  strategy?: 'string' | 'email' | 'domain'; // default 'string'
  percent?: number; // 0-100 (out-of-range values are clamped), default 90
  maskChar?: string; // single character, default '*' (longer is cut to its first character)
  userPercent?: number; // 'email' only, falls back to percent
  domainPercent?: number; // 'email' only, falls back to percent
}
```

`'email'` keeps the `@` and the dots so an address stays recognizable as one, and `'domain'` does the same for a hostname. The default `'string'` masks a proportion of the whole value, which mangles both. `'email'` expects an email address. Other text that holds an `@`, such as `@ the office`, may come back as `***REDACTED***`.

```typescript
redactFunction: (key) => {
  if (key === 'email') return { strategy: 'email' };
  if (key === 'apiKey') return { percent: 100 };
  return null; // everything else gets the default
};
```

**An object is always read as a masking request, never as a replacement value.** There is no case where returning an object puts that object in your log line - hand back a string if that is what you want. So there are only two outcomes for one, and the unusable one is not an error:

| you return                                  | you get                    |
| ------------------------------------------- | -------------------------- |
| every key names a setting, and there is one | masking with exactly those |
| anything else                               | the default masking        |

The second row covers `{}`, `{ note: 'withheld' }`, a mixed `{ percent: 10, note: 'x' }`, an array, and a class instance. All of them land exactly where `null` does - masked as though no `redactFunction` had been given at all. `{}` because every field is optional, so a config you assemble conditionally can legitimately come out empty. The rest fall back because honoring the half of an object we recognize is a guess, and the guess is what leaked before: an unrecognized shape read as a config discarded the caller's value and emitted a proportional mask of the _original_ in its place.

Landing where `null` does means landing there in full, the rule below on non-string values included - so an unusable request cannot quietly hand a `URL` back with its query intact.

TypeScript catches most of this for you. Returning an array, a boolean, or an object with nothing recognizable in it (`{ note: 'x' }`) is a type error, because the return type is `RedactFunctionResult`. **The one case it does not catch is an object that mixes settings with unknown keys** - `{ percent: 10, note: 'x' }` compiles, then masks with the defaults rather than at 10%. Excess-property checking needs a fresh object literal in a directly annotated position, and the return of a contextually-typed arrow is not one, so the extra key slips past. Annotate the return if you want the compiler's help:

```typescript
redactFunction: (key): RedactFunctionResult =>
  key === 'apiKey' ? { percent: 10, note: 'x' } : null,
//                                  ^^^^ now an error
```

This is why the runtime falls back to the default rather than honoring the half it recognizes: a green build is not evidence your config parsed.

The `redactedKeys` list decides _what_ is redacted. This decides _how_, and only for the keys you single out.

Masking never returns the original. A request that would hide nothing - a percent of `0`, a value too short to mask proportionally, an address `email` cannot parse - falls through to `***REDACTED***` instead.

#### What the Default Reveals

The default masks 90% of strings that are at least 8 characters long, so a little survives at each end and the same secret can be correlated across log lines without being readable. A shorter string is replaced with `***REDACTED***` outright, since a proportional mask of something that short hides almost nothing.

Partial masking applies **only to values that were genuinely strings**. A number, an object, a function, a symbol, and `null` or `undefined` all reach the masker as a _produced_ string, and proportional masking keeps its ends - which for a card number is the BIN prefix and last four, and for a `URL` is the query string. Those are replaced with `***REDACTED***`. This is why deferring on an `undefined` value gives `***REDACTED***` rather than a partial mask of the `[undefined]` text your function was shown: the default is handed the original value, not its rendering. Return a masking request that **names a setting** - `{ percent: 60 }` - to opt a specific value back into partial masking, or a number, which is the same request spelled shorter. That is the deliberate choice the opt-in asks for, which is why an object that does not name a setting - `{}` included - does not count as one: it requests the default, and the default is the replacement.

### Tags for Categorization and Filtering

Tags allow you to categorize and filter log entries for better organization and querying:

```typescript
const logger = new Logger({
  sinks: [new ConsoleSink({ colors: true })],
});

// Tag logs for filtering and categorization
logger.info('User logged in', {
  tags: ['auth', 'security'],
  params: { userId: 123 },
});

logger.warn('Slow database query', {
  tags: ['database', 'performance'],
  params: { duration: 1500 },
});

logger.error('Payment processing failed', {
  tags: ['payment', 'critical'],
  params: { orderId: 'ORD-456' },
});

// With service loggers
const apiService = logger.service('API');
apiService.info('Request completed', {
  tags: ['http', 'success'],
  params: { endpoint: '/users', status: 200 },
});
```

#### Use Cases

- **Filtering**: Create custom sinks that route logs based on tags (e.g., send all `['critical']` logs to alerting)
- **Analysis**: Query logs by tag in your log aggregation system
- **Monitoring**: Track specific categories of events
- **Debugging**: Add `['debug']` tags to verbose logs and filter them out in production

#### Notes

- Tags are optional and only included in `LogEntry` when provided
- Empty tag arrays are treated as undefined to keep log entries clean
- Tags work with all log levels and features (params, exitCode, error objects, services)

### Multiple Sinks

```typescript
const arraySink = new ArraySink();
const fileSink = new FileSink({
  logDir: './logs',
  basename: 'app',
  maxSizeMB: 10,
  jsonFormat: true,
  onError: ({ kind, error, target, entry, attempt, disposition }) => {
    console.error(
      `File ${kind} failed on ${target} (attempt ${attempt}):`,
      error.message,
    );
    if (disposition === 'lost') {
      console.error('Entry lost:', entry?.message);
    }
  },
});

const logger = new Logger({
  sinks: [
    new ConsoleSink({ colors: true, timestamps: false }),
    arraySink,
    fileSink,
  ],
});

logger.info('This message goes to console, array, and file');
logger.error('Error logged to all sinks');

// Access array logs
console.log(`ArraySink has ${arraySink.logs.length} logs stored`);
console.log('ArraySink logs:', arraySink.getSnapshotFriendlyLogs());

// Check file sink health
const health = fileSink.getHealth();
if (!health.isHealthy) {
  console.warn(`File sink unhealthy: ${health.consecutiveFailures} failures`);
}

// Flush and get statistics before shutdown
const result = await fileSink.flush();
console.log(
  `Flushed ${result.entriesWritten} entries, ${result.entriesFailed} failed`,
);
```

### Dynamic Sink Management

Attached built-in sinks send internal failures to their owning logger by default. The logger emits a `'diagnostic'` event and offers the report to the other configured diagnostic sinks, or the other regular sinks when no diagnostic sinks are configured. The failed sink is excluded. For example, a FileSink whose disk is full can report through a ConsoleSink or a remote sink without retrying that diagnostic in the same file. A FileSink or NamedPipeSink report's `message` names the sink, the failure kind, the target path and what became of the line (`retrying`, `lost` or the attempt number, omitted if the failure concerns no particular line), followed by the sink error's own message. That message carries the system error text: for either sink's open and setup failures, it includes the errno and path. For a NamedPipeSink write failure, it includes only the errno (`EPIPE: broken pipe, write`) - the write goes to a descriptor, and the report names the pipe path itself. For example `FileSink setup failed for /var/log/app: Failed to setup log file: ENOTDIR: ...`. A FileSink write, stream or rotation failure has a fixed message, as in `FileSink write failed for /var/log/app/app.log (retrying, attempt 1): Error writing to log file`, with the system error as `diagnostic.error.cause`. A `'format'` failure's message omits the error text, which may come from entry content. Read `diagnostic.error` for that text. A muted ConsoleSink does not count as a destination for these reports: when it is the only other sink and no `'diagnostic'` listener is registered, the report goes to guarded `console.error`. That holds for a ConsoleSink from another bundled copy of the library too. A sink of any other class is a destination, whatever an `isMuted()` of its own answers. A sink holds its owners weakly, so a logger dropped without `close()` stops receiving its failures once it is garbage-collected. Calling `close()` or `removeSink()` releases it immediately.

An explicit `onError` or `onFormatError` remains the sink's chosen destination and takes precedence over automatic owner routing. Standalone sinks keep their console fallback. If a diagnostic itself fails, including a queued write that fails later, it terminates at guarded console output rather than becoming another logger diagnostic.

You can add, remove, and query sinks at runtime:

```typescript
const logger = new Logger({
  sinks: [new ConsoleSink()],
});

// Add a sink dynamically
const fileSink = new FileSink({ logDir: './logs', basename: 'app' });
logger.addSink(fileSink);

// Get all current sinks
const sinks = logger.getSinks(); // Returns readonly array

// Diagnostics use these when any are configured; otherwise they use regular sinks
logger.addDiagnosticSink(diagnosticFileSink);
const diagnosticSinks = logger.getDiagnosticSinks(); // Returns readonly array
logger.removeDiagnosticSink(diagnosticFileSink); // Also does not close it

// Remove a sink (does NOT close it - you must close it yourself)
const removed = logger.removeSink(fileSink);

if (removed) {
  await fileSink.close(); // Close it manually
}

// When logger.close() is called, all sinks are closed and removed
await logger.close();
console.log(logger.closed); // true
console.log(logger.getSinks().length); // 0
```

#### Important Notes

- `removeSink()` does NOT close the sink - you are responsible for closing it if needed
- `logger.close()` invokes cleanup for all regular and diagnostic sinks, invoking a shared instance only once. Calls outside the synchronous sink-close invocation stack join the same promise, and the close event is emitted once when the cleanup attempt finishes. That event does **not** guarantee that every buffered log was flushed. Close-time sink diagnostics, deadline timeouts included, reach `'diagnostic'` listeners before it, so a listener that unsubscribes on close still hears them. Unexpected internal setup/reporting failures still release the sink lists and emit the close event. The shared promise retains its rejection. Later calls do not retry potentially partially closed resources.
- `LoggerOptions.closeTimeoutMS` bounds the overall sink-cleanup wait (default: 60,000ms). The built-in FileSink and NamedPipeSink have their own 30,000ms defaults, giving them time to finish and report failures before the logger's overall deadline. **On `logger.exit()`, the logger's deadline wins over any longer sink timeout.** For example, a sink configured for 120 seconds still has at most the logger's default 60 seconds before exit can terminate it, potentially losing buffered entries. Configure the logger's budget above any longer sink-specific budget you need. Zero gives pending cleanup only the current turn/microtasks. Either `null` or `undefined` selects the default. Negative values throw `RangeError`, and NaN or other non-number values throw `TypeError` during construction. Infinity and oversized values clamp to the maximum supported timer delay (2,147,483,647ms). The deadline timer keeps the event loop alive until cleanup finishes or the timeout is reported, since it runs as a referenced timer. The budget starts once every sink's close hook has been invoked, after their synchronous parts return, so synchronous work in one hook is not charged against a later sink's asynchronous cleanup. No timer can interrupt synchronous work, so that time is outside the budget either way.
- At the deadline, each unfinished sink produces a normal sink-close diagnostic identifying that sink and stating that cleanup/flush is unconfirmed. No writes are replayed, and the logger does not claim a definite number of lost entries. `close()` resolves, and an exit request may proceed. Late rejections remain observed and report their actual cause to the guarded console, without sending another diagnostic through the closing logger. Without process exit, the sink's own asynchronous work may still finish, since the logger cannot cancel arbitrary promises. At process exit, any still-unflushed data may be lost. Timers cannot interrupt synchronous code that blocks the event loop.
- Sink authors should make `close()` flush and release only the sink's own resources. Leave `logger.close()` and `logger.exit()` to the logger's owner. **Do not await the owning logger's `close()` from a sink's `close()` after it yields.** That `close()` waits for this sink, so the two wait on each other: shutdown stalls for the entire `closeTimeoutMS` budget (60 seconds by default), and the deadline then reports the sink's cleanup as timed out. Only the synchronous part of a hook can be recognized as re-entry (below). After an `await`, the logger cannot tell the hook's call from any other caller's without async context tracking, which browsers do not provide.
- Calling `logger.close()` from a sink close getter, hook, synchronous return-value getter, or a callback they invoke returns a rejected promise and reports one sink-close diagnostic through the normal failure channel. Returning or awaiting that rejection does not duplicate the report, even if the sink forwards it after the deadline, and ignoring it does not cause an unhandled rejection. A later asynchronous self-join (including a deferred thenable) is covered by the cleanup deadline rather than leaving close pending forever. An `exit()` requested by a hook joins the original cleanup attempt before exiting.
- After `logger.close()`, the logger is marked as closed and will not accept new log messages. That includes an entry whose own `redactFunction` closes the logger, or commits an exit, while the entry is being rendered. An `exitCode` on such a message is still forwarded to `exit()`, as described in [Exit Behavior](#exit-behavior)
- The logger is marked closed _before_ its sinks close, so shutdown cannot start new writes or recurse. Close-time `onError` still fires because it is the sink's callback, not a diagnostic, so logging those reports back through _this_ logger is dropped with no console fallback. Use `console.error` or a destination this logger does not own. See [Where Failures Go](#where-failures-go)
- `sinks`, `diagnosticSinks`, `addSink()` and `addDiagnosticSink()` refuse a value that is not a sink - an object or function with a `write()` method, or for a diagnostic sink a `writeDiagnostic()` one - with a `TypeError`, a hole in a list included (named by its index, `Logger sinks[0]`)
- `addSink()` and `addDiagnosticSink()` throw once `logger.close()` begins, including while sink cleanup is pending and after it completes. The logger does not take ownership of a refused sink, so close it yourself if necessary. Create a new `Logger` for a fresh start

### Service Loggers

Service and entity names are trimmed, and each run of control characters in them (line breaks included) becomes one space, before they reach any sink. The text sinks frame the two as `[service] [entity]`, so a name carrying a newline could otherwise end the line and start a forged entry.

```typescript
const logger = new Logger({
  sinks: [new ConsoleSink({ colors: true, typeLabels: true })],
});

const authService = logger.service('Auth');
const dbService = logger.service('Database');

authService.info('User authentication started');
authService.success('User authenticated successfully');
// Output: [INFO] [Auth] User authenticated successfully

dbService.info('Connecting to database');
dbService.warn('Slow query detected: {{duration}}ms', {
  params: { duration: 1234 },
});
// Output: [WARN] [Database] Slow query detected: 1234ms
```

### Entity Loggers

Entity loggers allow you to create scoped loggers for specific instances within a service. This is particularly useful for:

- **Component lifecycle management**: Track individual component instances
- **Game engines**: Log events for specific game actor objects (doors, NPCs, players)
- **Worker pools**: Monitor individual workers
- **Session management**: Track individual user sessions
- **Connection pools**: Monitor specific connections

```typescript
const logger = new Logger({
  sinks: [new ConsoleSink({ colors: true })],
});

// Component lifecycle example
const lifecycleService = logger.service('component-lifecycle');
lifecycleService.info('Lifecycle manager started');

const audioComponent = lifecycleService.entity('audio-component-123');
audioComponent.info('Component initialized');
audioComponent.success('Audio system ready');
// Output: [component-lifecycle] [audio-component-123] Audio system ready

const renderComponent = lifecycleService.entity('render-component-456');
renderComponent.warn('Low GPU memory');
// Output: [component-lifecycle] [render-component-456] Low GPU memory
```

#### Game Engine Example

```typescript
const scriptingService = logger.service('scripting');

const door = scriptingService.entity('objects/door-main-entrance');
door.info('Door created');
door.info('Player interaction', { params: { action: 'open' } });
// Output: [scripting] [objects/door-main-entrance] Player interaction

const enemy = scriptingService.entity('objects/enemy-goblin-15');
enemy.info('Enemy spawned at {{x}}, {{y}}', {
  params: { x: 100, y: 200 },
});
// Output: [scripting] [objects/enemy-goblin-15] Enemy spawned at 100, 200
```

#### Session Management With UUIDs

Entity names can be anything - including UUIDs for unique session tracking:

```typescript
const sessionManager = logger.service('session-manager');
const session = sessionManager.entity('550e8400-e29b-41d4-a716-446655440000');

session.info('Session created');
session.info('User authenticated', {
  params: { userId: 123 },
  tags: ['auth', 'security'],
});
// Output: [session-manager] [550e8400-e29b-41d4-a716-446655440000] User authenticated
```

#### Worker Pool Example

```typescript
const workerPool = logger.service('worker-pool');
workerPool.info('Pool initialized with 4 workers');

const worker1 = workerPool.entity('worker-1');
worker1.info('Processing task {{taskId}}', { params: { taskId: 'task-abc' } });
worker1.success('Task completed');

const worker2 = workerPool.entity('worker-2');
worker2.error('Task failed', { tags: ['error', 'retry'] });
// Output: [worker-pool] [worker-2] Task failed
```

#### Key Points

- Entity loggers are created from service loggers using `.entity(entityName)`
- The `entityName` can be any string: IDs, UUIDs, hierarchical paths (e.g., `objects/door-main`)
- Entity loggers support all the same methods as service loggers (error, info, warn, etc.)
- The entity name appears in log output: `[service-name] [entity-name] message`
- Entity names are included in the `LogEntry` structure for filtering and analysis

### Setting Exit Callback After Construction

When you have circular dependencies between Logger and other components, use `setBeforeExitCallback()` to set the callback after construction.

**LifecycleManager Integration:** If you're using LifecycleManager, it provides a built-in `enableLoggerExitHook()` method that automatically sets up graceful shutdown on logger exit:

```typescript
import { LifecycleManager } from 'lifecycleion/lifecycle-manager';

const logger = new Logger({ sinks: [new ConsoleSink()] });
const lifecycle = new LifecycleManager({ logger });

// Option 1: Use the built-in helper (recommended)
lifecycle.enableLoggerExitHook();

// Now logger.exit() automatically triggers graceful component shutdown
logger.error('Fatal error', { exitCode: 1 });
// Automatically calls lifecycle.stopAllComponents() before exit
```

If `logger.exit()` is called while LifecycleManager shutdown is already in progress, it does not exit immediately. Only the leading exit request, one made while no earlier exit is still being handled, is deferred: if it arrives during a shutdown, its `beforeExitCallback` stays pending and answers `{ action: 'proceed' }` once that shutdown finishes (or reaches its global timeout), so that request is the one that exits. A synchronous `logger.exit()` from `onForceShutdown()` or a `lifecycle-manager:shutdown-escalation-forced` listener is the exception: it is the force itself, so it proceeds at once. Every other exit call during a shutdown, until an exit commits its code, has its callback answer `{ action: 'wait' }` (`logger.exit()` itself returns nothing), so it runs no second shutdown, but its code still counts: a failure replaces the pending exit code (last non-zero wins), and a success never downgrades a pending failure. Once an exit has committed its code, as a forced exit can while the shutdown is still running, further calls are ignored without calling the callback until that exit has closed its sinks, and their codes do not count. A simulated exit that has finished closing them is over, so a later call starts a new exit, which takes over and proceeds once the running shutdown ends. See [Exit Behavior](#exit-behavior).

**Manual Integration:** For custom exit logic or when not using LifecycleManager, use `setBeforeExitCallback()` directly:

```typescript
import { Logger, type LoggerExitState } from 'lifecycleion/logger';
import { LifecycleManager } from 'lifecycleion/lifecycle-manager';

const logger = new Logger();
const lifecycle = new LifecycleManager({ logger });

// Set custom callback after both are constructed
let handledExit: LoggerExitState | undefined;
logger.setBeforeExitCallback(async ({ requestedCode, exitState }) => {
  // A repeat of the exit already being handled shares its `exitState`, and waits for it.
  // That holds until the logger commits the exit, not only while this callback runs.
  if (exitState === handledExit) {
    return { action: 'wait' };
  }

  handledExit = exitState;

  try {
    // Custom logic before shutdown
    await saveState({ requestedCode });
  } catch (error) {
    console.error('Could not save state before exiting', error);
  } finally {
    // Graceful shutdown, even when saving or reporting the failure threw
    await lifecycle.stopAllComponents();
  }

  return { action: 'proceed' };
});

// Later, remove the callback if needed
logger.setBeforeExitCallback(undefined);
```

This approach avoids constructor ordering issues and allows components to reference each other without creating circular dependency problems.

The code the exit uses is final once `exit-process` fires, in `logger.exitCode` and the event's `code`: until then, a later failure can still replace it, so read it there rather than from `exitState.code` inside the callback. Event listeners are not awaited, so one that records the code should do it synchronously. A real exit can end the process before an asynchronous write finishes.

A manual callback does not wait for a shutdown it did not start. If one is already running, `stopAllComponents()` answers `already_in_progress` at once and the callback goes on to proceed, so the exit can commit while components are still stopping. `enableLoggerExitHook()` waits for that shutdown to finish instead.

Repeats must answer `{ action: 'wait' }` while the first exit is still in progress. A component that fails while `stopAllComponents()` runs and logs `{ exitCode: 1 }` calls this callback again from inside that shutdown. Answering `'proceed'` there commits the exit on the spot - closing the sinks and calling `process.exit(1)` with the shutdown half done. Waiting loses nothing: the logger has already recorded the repeat's code, so the first exit proceeds with the failure once the shutdown finishes (see [Exit Behavior](#exit-behavior)). This is what `enableLoggerExitHook()` does.

**Notes:**

- The callback is passed one object, a frozen `LoggerExitRequest`, new for each call: `requestedCode`, `isFirstExit` and `exitState`.
- `requestedCode` is the code of the request that called it (normalized as `exit()` normalizes it), not the code the exit will use. Requests an `exit-called` listener makes during that request are absorbed into it and run no callback of their own, so they count here: if one of them requested a failure, the callback is told the last such code (an `exit(0)` whose listener calls `exit(1)` calls it with 1). The `exit-called` event itself still carries the request's own code, since it fires before those listeners run. Overlapping requests settle on the last non-zero code while the exit is pending, which `exitState.code` reports.
- `isFirstExit` means the first exit request the logger announced, with `exit-called` and this callback, not necessarily the first exit that has fully completed. A log entry's request is recorded before its sinks run but announced after them, so an `exit()` a sink calls while the entry is written, if it is announced, is announced before the entry's. When no earlier exit has been announced, that sink's request is the one with `isFirstExit: true`.
- `isFirstExit` stays `false` for every exit after the first, even once that first exit has finished. With `callProcessExit: false` the process keeps running, so a callback gated on `isFirstExit` skips the shutdown on every later exit. `enableLoggerExitHook()` is not gated that way: like the example above, it treats an exit as new when its `exitState` is not the one it is already handling, so it stops the components again for an exit made after an earlier one has finished.
- `exitState` is a read-only `LoggerExitState` for the exit the request belongs to. Every request folded into the same pending exit is passed the same object, and a later exit gets a new one, so comparing them tells a repeat from a new exit. Its `phase` follows that one exit: `'pending'` until it commits its code, `'finishing'` from `exit-process` while the sinks close, and `'completed'` once that cleanup has settled, set before `exit-completed` is published. Its `code` is the code that exit exits with: while it is pending, the code its requests have settled on so far (`pendingExitCode`), which a later failure can still replace, and from `'finishing'` on, the code it committed (`exitCode`), already in place when the phase turns `'finishing'`. Unlike `isPendingExit` and `isFinishingExit`, which describe whichever exit the logger is on now, it keeps describing its own exit after a later one begins. A wrapper that calls the callback itself should pass the request on unchanged and synchronously: `LifecycleManager`'s exit hook follows the exit through its `exitState`, and recognizes a forced exit only while it runs synchronously inside escalation handling: `onForceShutdown()` or a `lifecycle-manager:shutdown-escalation-forced` listener. A wrapper that rebuilds it without its `exitState` leaves the hook unable to tell one exit from another: a later exit made while an earlier one is still being handled is answered `{ action: 'wait' }` and can be left pending, and a simulated exit (`callProcessExit: false`) does not refuse starts between the hook's `proceed` and `exit-process`. A wrapper that forwards it after an `await` loses the forced exit: a `logger.exit()` from escalation handling is then handled like any other exit and waits for the running shutdown.
- This method overwrites any existing `beforeExitCallback` (including one set in the Logger constructor).

For example, three requests that overlap in one exit, such as a SIGTERM's `exit(0)`, a component that fails while stopping and logs `exitCode: 1`, then another `exit(0)`:

| Request   | `isFirstExit` | `requestedCode` | `exitState.code` After It |
| --------- | ------------- | --------------- | ------------------------- |
| `exit(0)` | `true`        | `0`             | `0`                       |
| `exit(1)` | `false`       | `1`             | `1`                       |
| `exit(0)` | `false`       | `0`             | `1`                       |

All three are passed the same `exitState`, and the process exits with 1. With a single request, `requestedCode` and `exitState.code` are the same.

## Built-In Sinks

### ConsoleSink

Writes logs to the console with optional colors, timestamps, type labels, and log level filtering.

```typescript
import { ConsoleSink, LogLevel } from 'lifecycleion/logger';

new ConsoleSink({
  colors: true, // Enable colors (default: true)
  timestamps: true, // Show timestamps (default: false)
  typeLabels: true, // Show [ERROR], [INFO], etc. (default: false)
  muted: false, // Start muted (default: false)
  minLevel: LogLevel.INFO, // Minimum log level to show (default: INFO)
});
```

`ConsoleSink` maps each log type to the matching console method:

| Log type                            | Console method  |
| ----------------------------------- | --------------- |
| `error`                             | `console.error` |
| `warn`                              | `console.warn`  |
| `info`                              | `console.info`  |
| `success`, `notice`, `debug`, `raw` | `console.log`   |

`debug` is filtered at the default `INFO` level. `raw` bypasses level filtering, but like every other type it is still suppressed while the sink is muted or closed.

A console method that throws synchronously during a write is contained by the logger and reported as a sink failure, and the library's own last-resort `console.error` reports are guarded the same way. On Node, a write to a stdout or stderr pipe whose reader has gone (`| head`, a supervisor that exited first) does not throw: the `EPIPE` arrives later as an `'error'` event on `process.stdout` / `process.stderr`, exactly as it does for a plain `console.log`, and with no listener Node treats it as an uncaught exception. The library installs no listener on the standard streams. An application that runs with piped output decides what a broken pipe means for it, for example with `process.stdout.on('error', ...)`.

Writes to a stdout or stderr pipe can also be asynchronous on Node. When the reader is slow and output is still queued, a real exit can lose the last lines, a fatal entry included, as `console.error()` followed by `process.exit()` does. Where the last lines must not be lost, add a [`FileSink`](#filesink), which an exit waits for within the close timeout.

#### Log Level Control

Dynamically change what log levels are shown:

```typescript
const consoleSink = new ConsoleSink();

// Default is INFO level - debug logs are filtered
logger.debug('Hidden');

// Enable debug logs
consoleSink.setMinLevel(LogLevel.DEBUG);
logger.debug('Now visible!');

// Set to only show errors
consoleSink.setMinLevel(LogLevel.ERROR);
logger.warn('Hidden');
logger.error('Visible');

// Check current level
const currentLevel = consoleSink.getMinLevel(); // LogLevel.ERROR
```

#### Mute/Unmute Control

You can dynamically mute and unmute console output:

```typescript
const consoleSink = new ConsoleSink();
const logger = new Logger({ sinks: [consoleSink] });

logger.info('This will be logged');

// Mute console output
consoleSink.mute();
logger.info('This will NOT be logged');

// Unmute console output
consoleSink.unmute();
logger.info('This will be logged again');

// Check mute status
console.log(consoleSink.isMuted()); // false
```

This is particularly useful for:

- Temporarily silencing verbose logs during certain operations
- Controlling output in testing environments
- Implementing debug modes that can be toggled at runtime

### ArraySink

Stores logs in memory for testing and debugging.

```typescript
const arraySink = new ArraySink();

logger.info('Test message');

// Access logs
console.log(arraySink.logs);
console.log(arraySink.getSnapshotFriendlyLogs());

// Clear logs
arraySink.clear();
```

#### With Transformer

You can optionally transform log entries when they're written to the ArraySink. This is useful for:

- Keeping test snapshots consistent by removing timestamps
- Normalizing log formats for assertions
- Filtering or redacting sensitive data in tests
- Creating custom output formats

```typescript
const arraySink = new ArraySink({
  transformer: (entry) => {
    // Return false to keep the original entry
    if (entry.serviceName === 'SkipThis') {
      return false;
    }
    // Return a transformed entry
    return {
      ...entry,
      message: `[${entry.serviceName || 'ROOT'}] ${entry.type.toUpperCase()}: ${entry.message}`,
    };
  },
});

const logger = new Logger({ sinks: [arraySink] });
logger.info('Test message');
// Stored message: "[ROOT] INFO: Test message"

const service = logger.service('Auth');
service.error('Login failed');
// Stored message: "[Auth] ERROR: Login failed"
```

The transformer is called synchronously. One that throws, returns a promise (an `async` transformer), or returns anything that is neither an entry object nor `false` (`undefined` from a missing `return`, `null`, a string) leaves the untransformed entry stored, and the failure is reported to `onFormatError` under `kind: 'transform'`. A rejection of that promise is observed and reported there too when it arrives. If an `async` `onFormatError` is still handling the first report, the rejection is held and handed to it once it settles, so the handler never runs twice at once. A promise returned while a format failure is being reported - by a write the handler made, logging back into this sink - has its rejection sent to the console instead, and one returned while the console itself is reporting has it dropped, so a handler that logs each failure it is handed cannot feed itself the next one.

The lines the sink itself writes to the console name what failed and leave out the error's text, which can quote a value the entry masks. Set `onFormatError` on a sink used without a logger to receive the error.

### FileSink

Writes logs to files with automatic rotation based on size and date, and log level filtering.

If an archive rename fails but the current file remains writable, logging continues in that file. Rotation retries on later writes with exponential delays from 1 to 30 seconds, and `onError` reports the rename failure once until a rotation succeeds. The file can exceed its size limit during this recovery period.

```typescript
import { FileSink, LogLevel } from 'lifecycleion/logger';

new FileSink({
  logDir: './logs', // Directory for log files
  basename: 'app', // Base filename (creates app-2024-01-15.log); one path segment, no `/` or control characters - the constructor throws otherwise. One writing process per logDir + basename
  maxSizeMB: 10, // Rotate at 10MB (default: 10)
  jsonFormat: true, // Use JSON format (default: false)
  maxRetries: 3, // Retry failed writes (default: 3)
  maxQueueSize: 10_000, // Entries held until written, the one in flight included (default: 10,000; -1 = unlimited)
  closeTimeoutMS: 30000, // Timeout for close() in ms (default: 30000)
  minLevel: LogLevel.INFO, // Minimum log level to write (default: INFO)
  onError: ({ kind, error, target, entry, attempt, disposition }) => {
    console.error(
      `${kind} failed on ${target} (attempt ${attempt}):`,
      error.message,
    );

    if (disposition === 'lost') {
      console.error('Entry will be lost:', entry?.message);
    }
  },
});
```

#### Log Level Control for Files

Control what gets written to log files:

```typescript
// Create a debug log file that captures everything
const debugSink = new FileSink({
  logDir: './logs',
  basename: 'debug',
  minLevel: LogLevel.DEBUG, // Capture all logs including debug
});

// Create an error-only log file
const errorSink = new FileSink({
  logDir: './logs',
  basename: 'errors',
  minLevel: LogLevel.ERROR, // Only capture errors
});

const logger = new Logger({
  sinks: [debugSink, errorSink],
});

// Dynamically change file sink level
debugSink.setMinLevel(LogLevel.WARN); // Now only warnings and errors
console.log(debugSink.getMinLevel()); // LogLevel.WARN
```

#### File Naming

- Current: `app-2024-01-15.log`
- Rotated: `app-2024-01-15-1705334400123.log`, then `app-2024-01-15-1705334400123-1.log` if that millisecond already exists

#### Features

- Automatic rotation on size limit
- Automatic rotation on date change (UTC)
- Asynchronous writes with queue
- Automatic retry on write failures (configurable)
- Health monitoring and statistics
- Redacted params in file output

#### Error Handling & Retry

FileSink automatically retries failed writes up to `maxRetries` times (default: 3). The `onError` callback is invoked for each failure:

> **One failure is never retried.** An entry whose line could not be rendered at all is reported once, from `write()`, and dropped without being queued, as `NamedPipeSink` does. The line is rendered when `write()` is called, so that the params cannot change underneath it, and re-rendering later is exactly what that prevents - so a second attempt could not come out differently. `onError` receives a `FileSinkError` with the message `Failed to format log entry` and the underlying error on its `cause`.
>
> That is rare with `jsonFormat: true`. The params are rendered by the same serializer the logger uses for templates, not by a plain `JSON.stringify`, so a `BigInt`, a cycle, an `undefined`, a function or a getter that throws does not lose the line: the value becomes a marker (`"1"`, `"[circular]"`, `"[undefined]"`, `"[Function: f]"`, `"[unrenderable: value]"`) inside a line that is still one JSON object. A value that would not render is reported once per entry as `kind: 'format'` with `disposition: 'fallback'`, meaning the line goes on with the marker in it. That is not a confirmation that it was written: if it is later evicted at the cap or its write fails, that is reported on its own.

```typescript
import { FileSink, type LogEntry } from 'lifecycleion/logger';

const fileSink = new FileSink({
  logDir: './logs',
  basename: 'app',
  maxRetries: 3,
  onError: (failure) => {
    // failure.kind: what failed - 'write', 'format', 'setup', 'close', 'queue_full', ...
    // failure.error: the error itself, always an Error
    // failure.target: the file being written to at the time (rotation changes it)
    // failure.entry: the log entry, when the sink still has it
    // failure.attempt: current attempt number (1-based)
    // failure.disposition: what became of the line - 'retrying', 'lost', 'fallback'
    //   (the sink substituted its own format and carried on) or 'no_entry' (the failure
    //   is not about a particular line)

    console.error(
      `${failure.kind} failed on attempt ${failure.attempt}:`,
      failure.error.message,
    );

    // 'lost' is the only disposition that means write it somewhere else. Reacting to
    // 'retrying' duplicates a line the sink is about to resend, and 'fallback' means the
    // sink substituted its own format and carried on with the line.
    if (failure.disposition === 'lost') {
      console.error('Entry lost:', failure.entry?.message);
      // You could send to a backup sink, alert monitoring, etc.
    }
  },
});
```

Two things to know about `failure.entry`. It is the full `LogEntry`, so it carries `params` as well as `redactedParams`: a handler that serializes the whole failure for paging or a backup sink is serializing the raw values, including any the log line masked. Forward `redactedParams ?? params`, or only `message`, rather than the entry itself. And a handler that logs the failure back through this sink is safe: the sink refuses, and counts in `droppedEntries`, a line from inside a `'format'` report that cannot render either, and reports its failure on the console rather than to the handler, which is what stops a failure carrying an unrenderable `entry` from reporting itself forever. `'format'` reports reach the handler one at a time: while it is working on one - until it settles, `async` or not - one more is held and delivered after it, and any others go to the console. A `'write'` failure is reported on every attempt, so a handler that logs each one through a sink that is also failing multiplies the queue by `maxRetries + 1` per line. The queue cap bounds it, but log elsewhere. A line reported `'retrying'` keeps its place in the queue whatever the handler does - its own lines cannot push it out, and a `close()` it calls takes the line in its drain. If the cap later drops that line, the handler hears a `'queue_full'` / `'lost'` report naming it: the final word.

A log file that cannot be set up (`kind: 'setup'` - the directory or file cannot be created or opened, as with `EACCES`, `EISDIR` or `EMFILE`) is an outage, not a failed write: lines are held until the file opens, as described under [Queueing, Outages and Close](#queueing-outages-and-close). A rotation that cannot reopen the file holds its line the same way. A failed write takes its stream down with it, whether or not the line is retried, so what is queued goes out on a reopened file: the first reopen of an outage is made at once, later ones on the open backoff (1 s doubling to 5 s), until a write succeeds.

A close-time `'lost'` or `'no_entry'` still reaches an explicit `onError` callback. Without one, an attached sink uses its owner's diagnostic channel. A closing logger offers the report to diagnostic listeners and uses console when none are present, without writing to closing sinks. A standalone sink reports to console. A `logger.error(...)` inside an explicit handler during `Logger.close()` is dropped (a closed logger's `handleLog` writes nothing) and does not fall through to console, because the handler succeeded. The example uses `console.error` for that reason.

In text mode (`jsonFormat: false`), CR, LF, and the Unicode line/paragraph separators in the message, service name, and entity name are collapsed to spaces so one entry remains one physical line, including for an entry passed to the sink's `write()` directly. JSON mode escapes them instead, preserving the characters in the parsed message while still keeping one entry per line.

#### Health Monitoring

Check the health status of the sink to monitor failures and queue size:

```typescript
const health = fileSink.getHealth();
console.log(health);
// {
//   isHealthy: true,           // false if any consecutive failures
//   queueSize: 0,              // Lines not yet written, the one in flight included
//   lastError: undefined,      // Last error that occurred
//   consecutiveFailures: 0,    // Consecutive failed *writes* since the last success
//   isInitialized: true,       // Whether the log file is open
//   isReconnecting: false,     // Whether an automatic reopen is in flight
//   droppedEntries: 0,         // Lines this sink did not deliver
//   droppedByKind: {           // The same lines, by reason - always sums to droppedEntries
//     queue_full: 0,           //   evicted at maxQueueSize
//     write: 0,                //   out of retries writing to a destination
//     format: 0,               //   could not be rendered at all (a 'fallback' marker is not a drop)
//     close: 0,                //   refused or abandoned because close() had begun
//   },
// }
```

`consecutiveFailures` counts write failures only in both queueing sinks. `isHealthy` also requires an initialized sink that is not closing. A log file that cannot be opened shows as `isInitialized: false` and in `lastError`, and loses no lines by itself. A `'format'` failure never reached the destination and says nothing about whether the sink can write, so it is reported through `onError` (with `disposition`) and recorded in `lastError`, but it does not mark the sink unhealthy. Queue overflow also leaves destination health unchanged. Monitor `droppedByKind.queue_full` and `droppedEntries` as well as `isHealthy` to detect log loss.

The logger has a separate overall close budget. Raising a sink’s `closeTimeoutMS` does not raise `LoggerOptions.closeTimeoutMS` (60 seconds by default). Raise the logger budget too, or exit may proceed before the sink finishes flushing.

The FileSink and NamedPipeSink `closeTimeoutMS` options use 30,000ms when omitted, `null`, or `undefined`. Constructors reject negative values with `RangeError` and NaN or other non-number values with `TypeError` before starting initialization. Zero still allows each sink’s final-flush minimum. Infinity and oversized values clamp to 2,147,483,647ms. The final flush's deadline keeps the event loop alive until `close()` settles, so a report about bytes it gave up on is delivered before the process can exit. The flush a FileSink rotation waits on is bounded by the same `closeTimeoutMS` but does not hold the process open.

The count options follow the same rule for values that are not numbers: `maxQueueSize`, `maxRetries`, and FileSink `maxSizeMB` use their defaults when omitted or `null`, and constructors reject NaN or any other non-number with a `TypeError` naming the option, before starting initialization. A negative `maxQueueSize` (or `Infinity`) is unlimited, and `0` takes the default. A `maxRetries` of zero or less means no retries, and `Infinity` takes the default. A `maxSizeMB` of zero or less takes the default, and `Infinity` never rotates on size.

#### Flush Pending Writes

Wait for all pending writes to complete and get statistics:

```typescript
// Default 30-second timeout
const result = await fileSink.flush();
console.log(result);
// {
//   success: true,        // false if any entries failed, were left queued, or timeout
//   entriesWritten: 42,   // Entries written since the last flush
//   entriesFailed: 0,     // Entries this sink lost since the last flush - retries
//                         // exhausted, evicted at maxQueueSize, or abandoned by close()
//   timedOut: false,      // true if flush timed out
//   entriesQueued: 0      // Entries still waiting when the flush returned
// }

// Custom timeout (10 seconds)
const result = await fileSink.flush(10000);
if (result.timedOut) {
  console.warn(
    `Flush timed out with ${result.entriesQueued} entries still pending`,
  );
}
```

During an outage `flush()` does not wait out its whole timeout: once an attempt to open the destination made after the call has failed - or at once, when the next attempt falls after the deadline - it returns `success: false` and `timedOut: false`, with the held lines counted in `entriesQueued`. It never hurries the reopen backoff. A flush called while an open is in flight waits for it. `NamedPipeSink.flush()` behaves the same way.

An omitted or `null` flush timeout uses 30,000ms. Invalid arguments reject the returned promise before a flush is queued or its counters change: negative values produce `RangeError`, and NaN and other non-numbers produce `TypeError`. Zero retains its immediate deadline, and Infinity or oversized values use the maximum timer delay (2,147,483,647ms).

### NamedPipeSink

A named-pipe record that fails after a partial low-level write is reported through `onError` with `disposition: 'lost'`, counted in `droppedEntries`, and not automatically retried. Its error carries `bytesWritten` and the underlying failure as `cause`. Records buffered behind a failed write, which the stream fails with the same error once the connection is gone, are held like any outage: they spend no retry, produce no `'retrying'` report, and are written after the reconnect. A FIFO cannot retract bytes already consumed or guarantee exactly-once records across reader failures, so consumers must tolerate truncated records and resynchronize their framing. A fallback for a partial record should use a separate destination.

Writes logs to a named pipe (FIFO) for log aggregation. Linux/macOS only.

#### Queueing, Outages and Close

Both queueing sinks, `FileSink` and `NamedPipeSink`, run on one delivery engine, so they queue, retry, reopen, flush and close the same way:

- every line waits in the sink's own queue until its write is confirmed. `maxQueueSize` defaults to 10,000, with `-1` allowing unlimited entries. It counts every line not yet delivered, including the ones handed to the destination and not yet confirmed, and `getHealth().queueSize` is that same count. Lines stay in the sink's queue rather than in Node's unbounded stream buffer, so the cap and `queueSize` mean what they say
- a failed write keeps its place and is retried up to `maxRetries` (default 3). Only the write that failed on a live connection spends an attempt: one that fails after its connection was already lost or replaced is held like an outage, unless it may have written part of its line, which is given up as `'lost'` as on a live connection. An `onError` handler hears every failed attempt (`'retrying'`, then `'lost'`). Without one, only the attempt that loses the line is offered to the owning logger or written to the console, so a failing destination does not produce `maxRetries + 1` diagnostics per line
- a destination that cannot be opened - a log directory that cannot be created, a pipe with no reader - spends no retries. Lines are held in order and go out once it opens, and the sink reopens it on its own `unref`'d timer: at once, then after 1 s, doubling to 5 s, starting over after a successful write. Writes never start an attempt themselves, so a busy log loop during an outage costs nothing extra, and neither sink needs an API call to recover. Each distinct open failure is reported once per outage with `disposition: 'no_entry'` (at most 8, then one notice). A pipe with no reader stays quiet unless `reconnect()` asked. A long outage shows as `queue_full` evictions
- over the cap, the **oldest** line not yet handed to the destination is dropped and counted in `getHealth().droppedEntries` and `getHealth().droppedByKind.queue_full`. A line in flight is never dropped, since it may already be written. The first drop of an application entry in each overflow episode is reported through `onError` with `kind: 'queue_full'` and `disposition: 'lost'`. A dropped diagnostic entry is reported once per episode on the console instead, so it never takes the place of that report. Further overflow reports are suppressed until the queue drains. The callback carries a dropped entry as a sample, not every lost entry - except that a line an `onError` handler was told is `'retrying'` gets a report of its own when it is dropped. Without an `onError` handler, an attached sink offers the report to its owning logger's diagnostic channel (see [Dynamic Sink Management](#dynamic-sink-management)), and a standalone sink writes it to guarded `console.error`
- delivery across a reconnect is at-least-once. A write still in flight on a connection the sink has replaced holds newer lines back for up to a second to preserve log order. After that, the write counts as a spent attempt and the line is written again. The reconnect never loses the line, though it may appear twice. `FileSink`, which writes one line at a time, waits before starting another write beside that one, for up to one more second or until it answers. If the old write succeeds in that time, the sink counts the line as written and skips the repeat. It does not wait for a write whose line is out of retries, nor once `close()` has begun, and past that second the line may go out while the old write is still running
- `getHealth().droppedEntries` means "lines this sink did not deliver": evicted at the cap, out of retries, unrenderable, still queued when `close()` gave up on them, or failed by the final flush at close. `droppedByKind` splits the same total by reason (`queue_full`, `write`, `format`, `close`), named as `onError` names them, so health alone says why
- `flush(timeoutMS)` waits for the queue to empty and counts what was written and lost since the previous flush. During an outage it returns once an open attempt fails, with the held lines in `entriesQueued` (see [Flush Pending Writes](#flush-pending-writes))
- `close()` refuses new lines, then drains what the destination takes within `closeTimeoutMS`. With lines queued and nothing open, it first keeps trying to open the destination for up to 500 ms, polled every 50 ms, and does the same, from that moment, if the connection is lost while it drains. An open still pending when its window ends is not waited for - except the sink's first open, from its constructor, which `close()` waits for within the whole `closeTimeoutMS`, starting the window after it. At the deadline, lines never handed to the destination are reported once as abandoned (`'close'` / `'lost'`, with the oldest as a sample). Writes already handed over are left to the destination's final flush, within what is left of the budget: those that then fail are counted under `close` and reported once as `'lost'`, with how many bytes the destination still held, and those that never answer are reported once as `'no_entry'` - their delivery is unknown - and are not counted. All of it is reported before `close()` resolves. A callback arriving afterwards is ignored
- the reopen timer does not keep the process alive, so a process that exits without `close()` loses the lines it was holding during an outage
- `minLevel` / `setMinLevel()` / `getMinLevel()` filter by level, defaulting to `LogLevel.INFO` as `ConsoleSink` does. A `raw` entry is always written

#### Pipe Readers and Reconnecting

For `NamedPipeSink`, "writable" means the FIFO has actually opened, which does not happen until something opens the read end. Until then `getHealth().isInitialized` is `false` and lines accumulate under `maxQueueSize` rather than in Node's own unbounded stream buffer. A `reconnect()` with nothing reading the pipe therefore reports failure rather than claiming success, and it reports it immediately: the sink asks whether a reader is there with a non-blocking open and gets `ENXIO` straight back when there is none. When it succeeds, that same descriptor becomes the writable connection. There is no second blocking open in a probe-to-stream gap. That is also what keeps a reader-less FIFO from parking a file-I/O thread and holding the whole process open. The sink keeps asking on its `unref`'d reopen timer, so it opens and flushes the queue on its own if a reader turns up later.

`close()` gets one last chance at the pipe. If entries are still queued and the sink has no open stream, it re-probes for a reader across a short grace window (500ms, polled every 50ms) before giving up, because the process reading a FIFO is often restarted alongside the one writing to it and a probe at that instant answers "no reader" for a consumer that is back a moment later. The probe is non-blocking, so a pipe nobody is reading costs a handful of immediate syscalls and the close returns at the end of the window - never the full `closeTimeoutMS`. A sink with an empty queue skips the window entirely and closes at once. A reader that goes away while `close()` is draining gets the same window: the write that failed spends its retry, the lines buffered behind it are held, and they go out if the reader is back within it.

In both sinks, open failures during `close()` are covered by a single `'close'` report that explains why the sink abandoned the entries:

- Out of budget: `closeTimeoutMS` ran out with the destination still in hand, or with an open still pending, such as a first open that had not answered by then. A FileSink's message names `closeTimeoutMS`. A NamedPipeSink's gives no reason.
- No destination: the reopen grace window ran out with the latest open failed or still pending. `... the pipe could not be opened, so they were not written` (a FileSink says `the log file could not be opened`) when none was in hand at any point of the close, or `... the pipe was lost and could not be reopened, ...` (`the log file was lost ...`) when one was and went away.
- Failing writes: the destination reopened after a failed write, and a write on the new connection failed and took it away again - a full disk, say: `... writes to the pipe kept failing, ...` (`writes to the log file kept failing`). A single failed write with no reopen since counts as a lost destination.

`error.cause` is the failure behind the reason. It holds the latest write failure when writes fail, including when cleanup times out while writes to the latest connection are failing. If the destination was never opened, it holds the failure from the latest open attempt. If the connection was lost, it holds that open failure or, if there is none, the write failure that caused the loss. A failure on a connection since replaced is never the cause. An attempt that failed without reporting anything - a pipe with no reader - leaves no cause, rather than an older failure that no longer applies.

`NamedPipeSink.reconnect()` reconnects on demand. Because the sink also reopens on its own, a `reconnect()` that races one of those automatic attempts answers `already_reconnecting`, meaning the reconnection it would have performed is already under way.

```typescript
import { NamedPipeSink, LogLevel } from 'lifecycleion/logger';

const pipeSink = new NamedPipeSink({
  pipePath: '/tmp/app_logs',
  jsonFormat: true,
  minLevel: LogLevel.INFO, // Minimum log level to write (default: INFO)
  maxRetries: 3, // Retry failed writes (default: 3)
  maxQueueSize: 10_000, // Entries held until written, in flight included (default: 10,000; -1 = unlimited)
  closeTimeoutMS: 30000, // Budget shared by all of close(): the init wait, the queue drain, and the final flush (default: 30000)
  onError: ({ kind, error, target }) => {
    console.error(`Pipe ${kind} failed for ${target}:`, error.message);

    // Only reconnect on a failure that means the pipe itself is broken. Not every kind
    // does: 'format' with disposition 'fallback' says your `formatter` threw and the
    // default format was used instead, or a param would not render and a marker stands
    // in for it - either way the line goes on to the pipe (a later failure of its write
    // is reported on its own), the failure says nothing about the pipe, and reconnecting
    // on that would tear the sink down and rebuild it once per log call.
    //
    // The sink also reopens on its own, so this is rarely needed; see above.
    if (kind === 'write') {
      void pipeSink.reconnect();
    }
  },
});

logger.info('This goes to console and named pipe (if available)');
```

#### Failure Shape

Every sink reports a failure in the same shape, so one handler serves both:

```typescript
interface SinkFailure {
  // What failed. 'write' means a line is at risk; 'format' means a line could not be
  // formatted - `disposition` says what that cost, since NamedPipeSink substitutes its
  // own default format and carries on, while a line that could not be rendered at all is
  // gone. Either way the pipe itself is healthy: reconnecting here acts on a working sink.
  kind:
    | 'write'
    | 'format'
    | 'close'
    | 'setup'
    | 'queue_full'
    | 'not_found'
    | 'not_a_pipe'
    | 'unsupported_platform';
  error: Error; // always an Error; the original thrown value is on `cause`
  target: string; // the pipe path, or the log file being written at the time
  entry?: LogEntry; // when the failure is about a line: a failed write or render, the
  // oldest line dropped at the cap or abandoned at close. Both sinks set it. Carries the
  // raw `params` alongside `redactedParams`; forward the redacted bag, not the entry
  attempt?: number; // 1-based, for a failure tied to an entry

  // What became of the line. This, not `kind`, is what says whether to write it
  // somewhere else:
  //   'retrying'  - the sink will try again; a fallback write here duplicates it
  //   'lost'      - it will not arrive: out of retries, unrenderable, or dropped at the cap
  //   'fallback'  - the line goes on, degraded: a custom formatter threw and the
  //                  default format was used, or a param would not render and a marker
  //                  stands in for it. Not confirmed written: a later eviction or write
  //                  failure is reported separately
  //   'no_entry'  - the failure is not about a particular line (open, rotate, close)
  disposition: 'retrying' | 'lost' | 'fallback' | 'no_entry';
}
```

A `close()` that gives up at `closeTimeoutMS` reports the same way on both sinks, on the evidence it has. Lines it never handed to the destination - still queued, or waiting on a FileSink rotation - are reported once as abandoned (`'close'` / `'lost'`, with the oldest as a sample) and counted under `close`. Writes it had handed over are left to the destination's final flush: those whose callbacks then report failure are counted under `close` and reported once as `'lost'`, naming how many failed and how many bytes the stream still held, with one of them as a sample. Writes that have not answered shortly after are reported once as `'no_entry'` without an `entry` and are not counted in `droppedEntries`, since a write already handed to the filesystem or the FIFO may well have arrived. Every one of these reports goes out before `close()` resolves, and a callback arriving afterwards is ignored: the report already sent is that line's only word. Concurrent `close()` calls share the same drain and teardown. Those reports still reach `onError`. That is the sink's callback, not `writeDiagnostic`. If this sink is owned by a `Logger` that is itself closing, do not log them through that logger, because a closed logger's `handleLog` writes nothing and there is no diagnostic fallback. The examples use `console.error`.

#### Error Handling & Reconnection

When a pipe error occurs (e.g., reader disconnects), the `onError` callback is invoked with a `SinkFailure`. The sink reopens on its own, but `reconnect()` is available to reestablish the connection on demand:

```typescript
import { NamedPipeSink, type ReconnectStatus } from 'lifecycleion/logger';

const pipeSink = new NamedPipeSink({
  pipePath: '/tmp/app_logs',
  onError: async ({ kind, error, target }) => {
    console.error(`Pipe ${kind} failed for ${target}:`, error.message);

    // Only reconnect on a failure that means the pipe itself is broken
    if (kind === 'write') {
      // Wait a bit and try to reconnect
      await new Promise((resolve) => setTimeout(resolve, 1000));

      const status = await pipeSink.reconnect();
      if (status.success) {
        console.log('Reconnected successfully');
      } else if (status.reason === 'already_reconnecting') {
        console.log('Reconnect already in progress');
      } else if (status.reason === 'closed') {
        console.log('Sink is closed; not reconnecting');
      } else {
        console.error('Reconnect failed:', status.error.message);
      }
    }
  },
});

// Manual reconnection with status checking
const status = await pipeSink.reconnect();

// Check if currently reconnecting
if (pipeSink.getHealth().isReconnecting) {
  console.log('Reconnection in progress...');
}
```

A reconnect also refuses while the current stream has buffered writes. It leaves that connection intact and reports an error. Retry after the reader drains it. This prevents concurrent writers from interleaving log records.

If `reconnect()` returns `reason: 'error'`, the sink reports failure details through `onError` again, including when no reader is connected. The `closed` and `already_reconnecting` results do not report a new failure. Automatic probes for an absent reader stay quiet. When implementing retry logic, add delays and retry limits to avoid rapid repeated failures.

Writes that occur while disconnected are queued and flushed upon successful reconnection.

#### Custom Formatter

You can provide a custom formatter to control exactly what gets written to the pipe:

```typescript
const pipeSink = new NamedPipeSink({
  pipePath: '/tmp/app_logs',
  formatter: (entry) => {
    // Custom JSON structure
    return JSON.stringify({
      ts: entry.timestamp,
      level: entry.type,
      svc: entry.serviceName || 'app',
      msg: entry.message,
      // Include error stack if available
      stack: entry.error instanceof Error ? entry.error.stack : undefined,
    });
  },
});
```

The formatter receives the full `LogEntry` and should return a string (newline is added automatically). It is called synchronously: a formatter that throws, returns a promise (an `async` formatter), or returns any other non-string (`undefined` from a missing `return`, a number, an object) is reported to `onError` as `kind: 'format'` with `disposition: 'fallback'`, and the default format is written instead. A rejection of that promise is observed and reported the same way when it arrives, unless the promise was returned while a `'format'` failure was being reported - a line the `onError` handler logged back through this sink - in which case its rejection goes to the console rather than to `onError` (or is dropped, if it was returned during that console report), so the handler cannot feed itself the next report. The line itself still goes out in the default format.

#### Setup

```bash
# Create named pipe
mkfifo /tmp/app_logs

# Read from pipe
cat /tmp/app_logs

# Or use with log aggregation tools
```

## API Reference

### Logger Methods

```typescript
// Log levels
logger.error(message, options?)
logger.warn(message, options?)
logger.notice(message, options?)
logger.success(message, options?)
logger.info(message, options?)
logger.debug(message, options?)  // Debug level (filtered by default)
logger.raw(message, options?)    // No formatting, always shown

// Error objects
logger.errorObject(prefix, error, options?)

// Service loggers
logger.service(name: string): LoggerService

// LoggerService methods (same as Logger but with service name)
service.error(message, options?)
service.warn(message, options?)
service.notice(message, options?)
service.success(message, options?)
service.info(message, options?)
service.debug(message, options?)
service.raw(message, options?)
service.errorObject(prefix, error, options?)
service.entity(entityName: string): LoggerService  // Create entity logger

// Sink management
logger.addSink(sink: LogSink): void
logger.removeSink(sink: LogSink): boolean
logger.getSinks(): readonly LogSink[]
logger.addDiagnosticSink(sink: DiagnosticSink): void
logger.removeDiagnosticSink(sink: DiagnosticSink): boolean
logger.getDiagnosticSinks(): readonly DiagnosticSink[]

// Lifecycle
logger.exit(code?: number) // 0 when omitted
logger.close(): Promise<void>

// State getters
logger.closed: boolean
logger.didExit: boolean
logger.exitCode: number // code of the last committed exit (0 before any)
logger.isPendingExit: boolean // an exit is requested and not yet committed (every exit, simulated repeats included)
logger.pendingExitCode: number | undefined // the code the pending exit will commit (last non-zero request wins); undefined when none is pending
logger.isFinishingExit: boolean // a committed exit is still closing the sinks (from exit-process until exit-completed)
logger.hasExitedOrPending: boolean
logger.endsProcessOnExit: boolean // callProcessExit is on and process.exit() exists

// Global 'error' event listener
logger.registerReportErrorListener(prefix?, options?)
logger.unregisterReportErrorListener()
logger.isReportErrorListenerRegistered(): boolean
logger.isReportErrorAvailable(): boolean

// Set/update exit callback (useful for circular dependencies)
logger.setBeforeExitCallback(callback?)
```

### Options for Log Methods

```typescript
interface LogOptions {
  exitCode?: number; // Exit process with specified code after logging
  params?: Record<string, unknown>; // Template parameters
  tags?: string[]; // Tags for categorizing/filtering logs
  redactedKeys?: string[]; // Keys to redact in params (per-log basis)
}
```

### Logger Configuration

```typescript
interface LoggerOptions {
  sinks?: LogSink[]; // Output destinations
  diagnosticSinks?: DiagnosticSink[]; // Optional destinations for logger-internal failures: a LogSink, or one with only writeDiagnostic()
  redactFunction?: (keyName, value: string) => RedactFunctionResult; // Custom redaction (default: masks with asterisks using datamask)
  closeTimeoutMS?: number | null; // Overall sink cleanup budget (default: 60000ms; null uses default; 0 is immediate; negative throws RangeError, NaN/non-number throws TypeError)
  callProcessExit?: boolean; // Actually call process.exit() (default: true, disable for tests/browser)
  beforeExitCallback?: (
    request: LoggerExitRequest,
  ) => BeforeExitResult | Promise<BeforeExitResult>; // Hook called before exit, returns { action: 'proceed' | 'wait' }
}

interface BeforeExitResult {
  action: 'proceed' | 'wait'; // 'proceed' to continue exit, 'wait' to prevent exit (e.g., shutdown in progress)
}

interface LoggerExitRequest {
  readonly requestedCode: number; // This request's code, normalized, or a failure an exit-called listener requested during it, not necessarily the code the exit uses
  readonly isFirstExit: boolean; // The first exit request the logger announced
  readonly exitState: LoggerExitState; // Shared by every request of the same exit
}

interface LoggerExitState {
  readonly phase: 'pending' | 'finishing' | 'completed'; // Where the exit this request belongs to stands now
  readonly code: number; // The code that exit exits with: settled so far while pending, committed from 'finishing'
}
```

#### Sink Error Handling

Logger copies `sinks` and `diagnosticSinks` at construction. The typed options accept arrays or `undefined`. For runtime compatibility, JavaScript callers passing `null` also get an empty list. Other non-array values are rejected with a `TypeError`. The test and frontend logger factories follow the same array-only contract. Later changes to those input arrays do not change the logger. Use `addSink`/`removeSink` and `addDiagnosticSink`/`removeDiagnosticSink` instead. Each log entry uses the destinations configured when delivery began. If a sink adds or removes destinations while handling that entry, the change affects subsequent entries. The current entry is delivered once to each destination in its original snapshot. The exception is a destination that closes the logger from its `write()`, or makes an exit that commits at once: the destinations after it are closed before they are handed the entry.

A sink's throwing `then` getter is a return-contract failure, distinguished from a throw during invocation. Ordinary `write()` and `close()` return-contract failures use the same logger diagnostic channel as thrown or rejected failures. Their error retains the getter's thrown value as `cause`, and their message identifies the sink by its one-based position in the applicable list. Close reports use the original log or diagnostic list, preferring the log list for a sink present in both.

Routing depends on which operation failed, rather than whether it threw, rejected, or returned an unreadable value:

| Failure boundary | Destination |
| --- | --- |
| Ordinary sink write | Diagnostic listeners and configured diagnostic sinks (ordinary sinks when none are configured) |
| Sink close | Diagnostic listeners or, when none are registered, the console, without writing to closing sinks |
| Diagnostic delivery | Terminal console, retaining the original diagnostic and the secondary failure |

The terminal boundary prevents recursive diagnostic delivery. A successful invocation does not establish delivery: a lazy destination may do its work only when its returned thenable is adopted. Retaining the original context may repeat an eagerly delivered diagnostic, but avoids losing one that was never delivered. Diagnostics falling back to ordinary sinks retain the Log sink label.

Use ordinary promises or well-behaved thenables for asynchronous sink work. The logger observes native promises even when their own `then` was overridden, and reads ordinary thenable accessors once. Custom Promise subclasses still control their own behavior. A thenable that never settles can consume the entire cleanup budget.

Callback helpers report unreadable returns through their configured error channel and preserve the getter failure as `cause`. A failure while delivering a diagnostic goes to the console with the original diagnostic, preventing recursive logging failures. See [safe-handle-callback](./safe-handle-callback.md) for callback reporting.

A sink whose `write()` or `close()` throws, rejects, or returns an unreadable thenable produces a logger diagnostic with `kind: 'sink'`, the normalized failure in `error`, the failing `sink`, and `context` set to `'write'` or `'close'`. It follows the same diagnostic route as logger formatting and event-handler failures. There is no separate logger callback API.

`write()` may return any thenable, not only a `Promise`. The returned value is adopted rather than called on directly, so a `then`-only thenable reports the rejection it actually carried instead of a `TypeError` about the missing `.catch` - and the real rejection never escapes as an unhandled one.

```typescript
logger.on<LoggerDiagnostic>('diagnostic', (diagnostic) => {
  if (diagnostic.kind !== 'sink') return;

  metrics.increment('logger.sink_failure', {
    context: diagnostic.context,
  });
});
```

Queueing sinks can also fail later, after `write()` has returned. FileSink, NamedPipeSink, and ArraySink offer internal failures to their owning logger when no explicit sink-level error handler is configured. `FileSinkOptions.onError`, `NamedPipeSinkOptions.onError`, and `ArraySinkOptions.onFormatError` remain explicit overrides. Removing a sink stops its reports to that logger once its final reference in both sink lists is removed. A sink attached to multiple loggers reports to each owner.

##### Where Errors Go When the Logger Cannot Log Them

Failures raised while logging never go through another normal log call. The logger schedules a `'diagnostic'` event and offers the diagnostic to every selected sink except the sink that raised the failure, using `writeDiagnostic()` where available. A diagnostic write that fails goes directly to guarded `console.error` and is not reported again.

| Failure | Diagnostic fields |
| --- | --- |
| A sink throws or rejects from `write` or `close` | `kind: 'sink'`, `context`, `sink` |
| A handler on this logger's `'logger'` event throws or rejects | `kind: 'event-handler'`, `event` |
| Redaction fails | `kind: 'redaction'`, `path` |
| Rendering fails | `kind: 'render'`, `path` |

Unclaimed standalone helper failures and callback failures use [the shared host reporting route](./safe-handle-callback.md#the-reporting-pattern). `registerReportErrorListener()` can receive and log those global `'error'` events. Supplied failure handlers, sink-owned reports, and nested host reports can instead terminate directly at guarded `console.error`. Registering a logger does not intercept every fallback. A successful global listener must call `preventDefault()` to suppress the host route's console fall-through (the logger listener does this by default).

Do not call ordinary logger methods from a `'diagnostic'` listener or `writeDiagnostic()`. A diagnostic sink should write directly to its destination. If that write cannot be completed, throw or return a rejected promise. The logger will terminate it at guarded `console.error`.

That console fallback is the diagnostic _delivery_ failing. It bypasses owner routing and custom error handlers so two failing sinks cannot report each other's diagnostics forever. For ordinary sink failures, an explicit `FileSink` / `NamedPipeSink` `onError` remains the destination: if it logs through _this_ logger during `Logger.close()`, `handleLog` already writes nothing and nothing else runs, because the handler returned successfully. Use `console.error` (or a destination this logger is not closing) inside `onError` for close-time `'lost'` / `'no_entry'`. See [Where Failures Go](#where-failures-go).

#### Exit Behavior

`logger.exit()` with no code requests code 0, so it never replaces a pending failure. Unlike `process.exit()`, it does not read `process.exitCode`.

When a log includes an `exitCode`, the logger will:

1. Call `beforeExitCallback` (if provided) with the request, carrying its exit code
   - Callback must return `{ action: 'proceed' }` to continue with exit
   - Or return `{ action: 'wait' }` to prevent exit (e.g., shutdown already in progress)
   - **IMPORTANT:** If the callback throws an error or rejects, the exit process proceeds automatically to prevent the application from hanging
   - Errors from the callback use the standard host path: global `'error'`, followed by `globalThis.reportError()` when event dispatch is unavailable, then guarded `console.error`
   - Design your callback to handle errors internally if you need guaranteed cleanup
2. Set `logger.didExit = true` and `logger.exitCode = <code>` (the code overlapping requests settled on, as described below), and emit `exit-process`
3. Attempt to close all sinks within `closeTimeoutMS` and report any unfinished cleanup
4. Once that cleanup has settled, clear `logger.isFinishingExit` and emit `exit-completed` (`{ code, endedProcess }`)
5. Call `process.exit(code)` **only if** `callProcessExit: true` (default)

The cleanup deadline starts once every sink's close hook has been invoked and its synchronous part has returned (see [Important Notes](#important-notes)). It does not bound an awaited `beforeExitCallback` or override its explicit `{ action: 'wait' }` decision.

Invalid real exit codes produce one guarded `console.error` report per logger (`Logger exit code 300 is invalid; treating it as code 1`), on the first invalid request even if earlier requests used valid codes. Further invalid-code reports are suppressed. Each request still uses the normalized code, and a log entry that requested the exit records the normalized code in `entry.exitCode`, except one an overridden `endsProcessOnExit` getter writes while the logger reads it, which records the code as written because the mode is not known yet. Its request is still normalized when it joins the exit. The report describes the request, not the process's outcome: the normalized request joins a pending exit like any other - an `exit(300)` while an `exit(0)` is pending replaces its code with 1 - or is ignored once a real exit has committed its code (see below). Likewise, `entry.exitCode` is the code the entry _requested_. Read `logger.exitCode` or the `exit-process` event for the code the process actually uses. The report is not a `LoggerDiagnostic`: it is made synchronously as the exit begins, and the sinks a diagnostic would reach are about to be closed, so it would land on the console anyway.

An exit's code is settled while it is pending - from its first `exit()` until the exit commits its code, just before the `exit-process` event fires: **the last non-zero request wins, and a request with code 0 never downgrades a pending failure.** Real and simulated exits (below) follow the same rule, so a test that runs a shutdown with `callProcessExit: false` sees the code production would exit with. A later `exit()` made while it is pending still emits `exit-called` and runs `beforeExitCallback`, and its code counts toward the pending one even when the callback answers `{ action: 'wait' }` for it, or when it comes from an `exit-called` listener or an overridden `endsProcessOnExit` getter (which are absorbed rather than emitting again). That is the usual shape under `enableLoggerExitHook()`: `SIGTERM` exits 0, a component fails while stopping and logs `exitCode: 1`, and the manager defers that request to the shutdown already under way. The process then exits 1, so a supervisor sees the failed shutdown instead of a clean one. A failure replaces a pending success or an earlier failure, since the latest failure is the most specific account of why the run ends. A success never replaces a failure: a second `exit(0)` - a repeated signal, a shutdown logging its own exit line - says the caller is done, not that the reported failure did not happen. A repeat of the pending code changes nothing. A log entry's `exitCode` request counts from the log call: it is recorded as soon as the entry's options are read, before it reaches the sinks. A valid code is pending before an overridden `endsProcessOnExit` getter is read for the entry. So a request made while the entry is written is the later one, and a sink that calls `exit(0)` while a fatal entry is written exits with that entry's failure, even when its exit commits at once. While the exit is still pending once the sinks have run, the entry's `exit-called` event and `beforeExitCallback` run then. If a sink's exit has already committed, the entry's request announces nothing, as any request after a commit does. When `exit()` is replaced, by a test's mock or a subclass override, the entry's request goes through that `exit()` alone, once the entry is written, so the replacement decides what happens to it. A spy counts as a replacement too, even one that calls through to the original. For a log entry's request, the log call contains the replacement's failure, a throw or an `async` replacement's rejection, and reports it on the console, as a failed `process.exit()` is reported. The failure of an entry logged from inside that console report, by a `console.error` subscriber, say, is not reported again, so the two cannot loop. A direct `exit()` call still throws to its caller. An `exit()` a sink makes while the entry is written then comes first. Whichever request is allowed to proceed first commits the pending code, not necessarily its own: `logger.exitCode`, the `exit-process` payload, and the `process.exit()` call all use it. A request of the same exit that proceeds after that has nothing left to publish. "Non-zero" is judged on the code each request stands for: the normalized code for a real exit, the requested code for a simulated one, so a simulated `exit(NaN)`, `exit(-1)` or `exit(300)` counts as a failure, as the real exit it stands in for would fail with 1. The first replacement of each exit is reported on guarded `console.error`, naming both codes (`Logger exit(1) replaces the pending exit code 0`). For an invalid request, the report also names the code it became (`Logger exit(300) replaces the pending exit code 0 with 1`). Later replacements of the same exit are counted rather than reported line by line, like the logger's other exit reports, and the commit reports the count once with the code they settled on (`Logger exit code settled on 3 after 4 replacements not reported`).

While an exit is pending, `logger.isPendingExit` is `true` - for every exit, including a simulated exit made after an earlier one completed. `logger.exitCode` changes only when an exit commits, so during that later exit it still reads the previous exit's code. A request ignored behind a committed exit (below) starts nothing - no `exit-called`, no `beforeExitCallback` - and leaves `isPendingExit` `false`. `logger.pendingExitCode` reads the code that pending exit will commit - the last non-zero code its requests settled on, normalized as `exit()` normalizes it - and is `undefined` whenever `isPendingExit` is `false`.

An `exitCode` on a log entry counts even once the logger has closed - whether `close()` was called while the exit was pending, the exit's own commit closed it, or a plain `close()` ran with no exit requested at all. The entry is not written, but its request reaches `exit()` as a direct call does, so it replaces a pending code, is ignored behind a committed exit (below), or starts the next simulated exit once the previous one has finished. After a plain `close()` it starts a full exit: `exit-called`, `beforeExitCallback`, `exit-process` and, with `callProcessExit` on, `process.exit()` - so `logger.error('fatal', { exitCode: 1 })` on a closed logger still ends the process with 1. Its exit waits for that `close()` to finish if it is still running. Otherwise, there is nothing left to close, and `process.exit()` follows once `beforeExitCallback` lets the exit proceed.

Once an exit's `exit-process` has fired, the code is final: it has been published, and `process.exit()` waits only for the sinks to close. A later `exit()` made before that close settles - one a sink makes from its own `close()`, or an `exit-process` listener makes - is ignored: it emits no `exit-called`, runs no `beforeExitCallback`, and cannot change the code or call `process.exit()` again. Simulated exits follow the same rule, so a sink whose `close()` logs `exitCode: 0` during a simulated `exit(1)` leaves `logger.exitCode` at 1, the code the real process would exit with. One case is reported rather than dropped silently, since it would otherwise let a run that asked to fail exit as a success: a non-zero request ignored after an exit with code 0 committed (`Logger exit(1) ignored: the logger is already exiting with code 0`). A failure ignored behind a committed failure changes nothing a supervisor reads, and is not reported. That report also goes to guarded `console.error`, once per logger. An ignored request is not normalized, so an invalid code in one does not produce the invalid-code report. A real exit stays committed until `process.exit()` is called, since the process is on its way out. If no exit happens after all - `process.exit` is not callable by then, it and its fallback both throw, or it returns, as a stub or a mock does - the exit ends as a simulated one does and a later `exit()` starts the next exit. Requests ignored before then are not made again. The console reports the first two cases and stays quiet when the call returns, as it does in a test that stubs `process.exit`. These reports, like the logger's other exit reports, are written once the exit's state is settled, so an `exit()` a console shim makes from one follows the rules above for when it was made: one made from a skip report starts the next exit, and one made from a failed `process.exit()` report is ignored, as one from an `exit-completed` listener is, so a shim that exits on every failure cannot loop. A once-only report that would be dropped because a console report is already running - nested inside a shim - is not used up: it is written for the next request it applies to. A simulated exit leaves the process running, so once its sink cleanup has settled (`exit-completed`) an `exit()` starts the next exit, with a pending code of its own.

**Exit Code Validation:** `exit(code?: number)` accepts numeric codes, not numeric strings. Non-numeric `exitCode` values on log entries are ignored. A `NaN` `exitCode` is a number and is passed to `exit()` like any other, so it fails with 1 for a real exit. Normalization applies only when `callProcessExit` is enabled and the runtime exposes a callable `process.exit`. Browser/worker runtimes without it retain the requested code and make no invalid-code report. That decision is made again when the exit commits. A code kept while `process.exit` was missing is normalized to 1 if the exit turns out real, so it never reaches `process.exit()`, and that is reported once (`Logger exit code 256 is invalid for a real exit; exiting with code 1`). It is checked once more just before `process.exit()` is called: if it stopped being callable after the commit - a stub removed by an `exit-process` or `exit-completed` listener or a sink's `close()` - nothing is called, `Logger process exit skipped: process.exit is no longer callable` is reported, and the exit ends as a simulated one would, so a later `exit()` starts the next exit instead of being ignored. For a real exit, codes must be integers in the portable range `0–255` on every platform, including Windows. This deliberately excludes Windows-specific exit codes above 255, which normalize to 1 too. Any other value is reported to the guarded console and replaced with 1 before `exit-called`, `beforeExitCallback`, and cleanup. This prevents codes such as 256 from wrapping to success (status 0) at the OS boundary. If `process.exit()` throws, the logger reports that failure and makes one fallback call with code 1, including when 1 was requested originally. A second failure is reported without recursive retries. The process is still running, so that exit ends as a simulated one does and a later `exit()` starts the next exit. Simulated exits retain the requested code.

This means `callProcessExit: false` creates a "simulated exit" - the logger goes through the exit process (callbacks, state changes, closing sinks) but doesn't actually terminate the process. During a simulated exit, the logger still executes its entire exit sequence:

- **Callback Hook Execution**: Calls the registered `beforeExitCallback` (e.g. to shut down component lifecycles).
- **State Property Updates**: Sets `logger.didExit = true` and updates `logger.exitCode` (enabling clean unit/integration test assertions). Overlapping requests settle the code as they do for a real exit: last non-zero wins, and 0 never downgrades a failure. A request made after the exit commits but before its sink cleanup settles is ignored, as behind a real exit. Each later exit, made after the previous one completed, settles its own code.
- **Sink Cleanup**: Attempts cleanup within the configured deadline, reporting failures.
- **Event Signaling**: Emits `'logger'` events (`exit-called`, `exit-process`, and `exit-completed` once sink cleanup has settled, with `endedProcess: false`), allowing external code to react to the exit intent and to its completion. `logger.isFinishingExit` is `true` from `exit-process` until `exit-completed`.

This is useful for:

- **Testing**: Verify exit behavior without killing your test runner
- **Browser environments**: No `process.exit()` available
- **Custom exit handling**: Use `beforeExitCallback` to implement your own exit logic. See [docs/lifecycle-manager.md](lifecycle-manager.md#process-exit-design--rationale) for details on how `LifecycleManager` hooks into this mechanism to cleanly orchestrate component shutdowns.

## Capturing Reported Errors

Lifecycleion catches errors thrown by callbacks you hand it, including event handlers, `onChange`, and lifecycle hooks, so one bad callback cannot break an operation. Those errors use the standard host path rather than being rethrown: a cancelable global `'error'` event, followed by `globalThis.reportError()` when event dispatch is unavailable, then guarded `console.error`.

`registerReportErrorListener()` attaches that listener and routes what it hears into this logger's sinks:

```typescript
const result = logger.registerReportErrorListener();
// 'success' | 'already_registered' | 'closed' | 'not_available'
```

One call covers the whole process: the listener sits on `globalThis`, so it captures reports from every Lifecycleion module in the application, no per-instance wiring. Each error is logged through `errorObject(prefix, error)` and also emitted as a `'logger'` event with `{ eventType: 'uncaughtException', error }`.

Register it on **one logger per process**. Only one listener can usefully claim a report, so pick the logger that owns process-wide errors and register there. With several registered, every report is logged once through each of them. That fan-out is linear, not compounding: a sink failure raised while a report is still being delivered goes to the console rather than back through the listeners, so a failing sink under two registered loggers costs three writes and stops, eight loggers cost nine.

**Parameters:**

- `prefix` - Prefix for the logged message. Default `'Uncaught exception'`.
- `options.preventDefault` - Whether to cancel the event. Default `true`.

**About `preventDefault`:** the listener claims each error by default, which stops `safe-handle-callback` from also writing it to the console and, in browsers, suppresses the browser's own console line. Since the error is already going to your sinks, that avoids logging it twice. Pass `preventDefault: false` to log to the sinks _and_ leave the error for the console:

```typescript
logger.registerReportErrorListener('Uncaught exception', {
  preventDefault: false,
});
```

**Scope:** this listens on the platform `'error'` channel, so in a browser it also receives genuine uncaught script errors, not just Lifecycleion's own callback reports. Those can arrive with no `error` object. The event's `message` is logged instead. With the default `preventDefault: true`, the console line for that traffic is suppressed as well.

The channel is open on purpose. Any `'error'` event dispatched on the global object is taken as a report and logged, including a plain `new Event('error')` with no payload - it is logged as `Unknown error reported by an error event` and, with the default `preventDefault: true`, canceled. That is the reporting pattern this library uses everywhere: anything can announce a failure on the global channel rather than swallow it, and a registered logger records it. The two things the listener leaves alone are signals that belong to someone else - a `CustomEvent` named `'error'`, and an untrusted `error` event on an element - because those are dispatched to be branched on, not reported. An application that wants a global `'error'` event of its own to stay uncanceled should dispatch a `CustomEvent`.

Resource-load failures (a broken `<img>` or `<script>` tag) are **not** included by default. Those `error` events fire on the element and do not bubble, so a global listener registered without capture never sees them. They behave exactly as they would with no logger involved: the element's own handlers run and the browser reports the failed request in the console.

Set `captureResourceErrors: true` to take them as well:

```typescript
logger.registerReportErrorListener('Uncaught exception', {
  captureResourceErrors: true,
});
```

The listener then registers with capture, so it sees element `error` events on the way down. A resource failure is a plain `Event` with no `error` and usually no `message`, so it is described from the failing element instead, for example, `Failed to load IMG: /logo.png`, and tagged `'resource'`.

Capture is a wide net: a listener registered this way sees **every** `error` event dispatched anywhere in the document, not just failed loads. Classification is therefore deliberately narrow, and an event is only treated as a resource failure when it is **trusted** (dispatched by the browser itself, never by application code), is a plain `Event` (not an `ErrorEvent` or a `CustomEvent`), and has a target element naming a resource in `src`, `href`, `currentSrc`, or `data` (the last for `<object>`, which names its resource nowhere else). Anything else is left alone. A component that dispatches its own `error` event and branches on the result keeps its answer, rather than finding the event canceled by a logger. Because `dispatchEvent()` always produces an untrusted event, a wrapper element re-announcing a failure with `this.dispatchEvent(new Event('error'))` stays the application's own signal.

Expect volume: every broken asset becomes a log entry, and on a page with flaky third-party resources that adds up. **Filter them in your sinks**. The tag is there so a custom sink can route them somewhere quieter or drop them entirely:

```typescript
class AppSink implements LogSink {
  write(entry: LogEntry): void {
    if (entry.tags?.includes('resource')) {
      return; // or send to a separate, lower-priority destination
    }

    // ...
  }
}
```

Lifecycleion's own reports and uncaught script errors are untagged, so filtering on `'resource'` never drops them. On Node and Bun this option does nothing: there is no document, so nothing dispatches element events there.

**Shadow DOM is not covered.** A resource `error` event is dispatched with `composed: false`, so its propagation path stops at the shadow boundary and never reaches `globalThis`. Capture does not help because the global object is not on the path at all. Failed loads inside a shadow root are therefore invisible to this option and to any other global listener. Nothing can widen the path from outside. Seeing them means a listener inside that shadow root, which a closed root does not allow at all.

This does not affect an ordinary React, Vue, Angular, or Svelte application: those render into the light DOM, where every failed load is on the normal path. It applies only where a shadow root is genuinely in play, such as with third-party web components or when mounting your own app into one, and then only to resources inside that root. The rest of the page still reports normally.

**Closing:** `close()` unregisters the listener. A closed logger's log methods write nothing (an `exitCode` on the entry is still forwarded to `exit()` as described in [Exit Behavior](#exit-behavior)), so a listener left registered would claim reports it cannot record and, by canceling them, stop them from reaching the console either. A logger cannot be reopened, so registering after `close()` returns `'closed'` and attaches nothing rather than leaving an inert listener on `globalThis`.

**Feedback loops:** logging emits a `'logger'` event, so failures of this logger's own handlers use its separate asynchronous diagnostic channel rather than the global `'error'` channel. Handlers on other Lifecycleion emitters are unaffected and still reach your sinks. As a backstop, the global listener also ignores a report that arrives while it is still logging the previous one.

Teardown and inspection:

```typescript
logger.unregisterReportErrorListener(); // 'success' | 'not_registered' | 'not_available'
logger.isReportErrorListenerRegistered(); // boolean
logger.isReportErrorAvailable(); // boolean - are the global event primitives present?
```

`'not_available'` from `registerReportErrorListener` means the global event primitives are unavailable or attaching the listener failed. From `unregisterReportErrorListener` it means the removal itself was refused - the methods are there, but `removeEventListener` threw - so **the listener is still attached and still receiving**, and the registration is deliberately kept so that a later `register` does not add a second one. `isReportErrorListenerRegistered()` agrees with it and still answers `true`. See [global-event-target](./global-event-target.md). On Node.js, Lifecycleion installs them for you.

## Where Failures Go

Custom sinks must not repeatedly report their own asynchronous failures through `safeHandleCallback` or the global `'error'` channel while handling a reported error. The listener and shared host-report guards cover synchronous re-entry only. A later microtask can re-enter the logger and create an asynchronous feedback loop. Use the sink error callback or a separate destination for those failures. Unrelated reports in the same turn remain deliverable.

To observe logger-owned sink failures, register a `'diagnostic'` listener and filter `diagnostic.kind === 'sink'`. The fields `error`, `context`, and `sink` are available on the diagnostic. Delivery is asynchronous. This is separate from the `onError` option on `FileSink` and `NamedPipeSink`, which receives `SinkFailure`. Their JSON output includes raw `params` when `redactedParams` is absent. Configure redaction before persisting sensitive params.

The logger has a separate asynchronous path for things that go wrong while logging:

1. Emit the logger's `'diagnostic'` event.
2. Offer the diagnostic to every configured `diagnosticSinks` entry. When there are none, offer it to every regular sink instead. Exclude the sink that failed.
3. If there is nowhere to send it, or a diagnostic delivery itself fails, use guarded `console.error`.

The second step calls `writeDiagnostic()` when a sink supplies it. Otherwise it hands the sink an already-rendered `error` entry tagged `'lifecycleion-diagnostic'`. Neither path passes through logger formatting or emits another `'logger'` event. Delivery is scheduled asynchronously, so it also cannot grow the stack of the log call that failed.

A failure raised while `Logger.close()` is closing its sinks skips that second step: none of those sinks can honestly accept another write. It is emitted to external diagnostic listeners and otherwise ends at guarded `console.error`. That covers a `close()` that _throws_. A sink's own close-time `'lost'` / `'no_entry'` report goes to an explicit `onError` handler when supplied, otherwise through this diagnostic channel while the logger still owns the sink. A standalone sink uses guarded `console.error`.

`LoggerDiagnostic.error` is the normalized underlying failure. For `'redaction'` and `'render'` kinds, `message` is generic and omits both caller-controlled property paths and thrown text: with no `diagnosticSinks` configured a diagnostic falls back to the ordinary log sinks, and a redaction failure's cause is derived from the value being masked. A getter throwing `cannot read <secret>` would otherwise route around the masking on the line above it.

Sink and event-handler diagnostic messages can include the underlying error text. They are not automatically redacted. ArraySink's default reports use generic messages, while FileSink and NamedPipeSink reports append the sink error's message (a `'format'` failure's omits it), which carries the system error's text for NamedPipeSink writes and for open and setup failures. For a NamedPipeSink write, the error text includes the errno, and the report names the path. FileSink write, stream and rotation failures use a fixed message. The underlying errors remain available on `LoggerDiagnostic.error`.

`LoggerDiagnostic.error` still carries that cause in full, and every `'diagnostic'` listener and `writeDiagnostic()` sink receives it. It can contain data that caller-owned code put in the thrown error. A sink that persists diagnostics should apply the same access controls it uses for exception telemetry. The logger cannot safely run its normal redaction pipeline here because that pipeline may be what failed.

**The built-in sinks deliberately do not persist that cause.** `ConsoleSink`, `FileSink`, `NamedPipeSink` and `ArraySink` all implement `writeDiagnostic()`, but each converts the diagnostic to an entry carrying only its timestamp, the rendered `message` and the `'lifecycleion-diagnostic'` tag. So configuring `diagnosticSinks: [new FileSink(...)]` gets you the diagnostic on disk, not the cause behind it - the same reasoning as the message above, one step further on: a redaction cause is derived from the value being masked, and writing it to a file would route around the masking that failed.

To get causes, take them from a channel you control - a `'diagnostic'` listener, or a custom sink whose `writeDiagnostic()` reads `diagnostic.error` itself:

```ts
// `DiagnosticSink` is a union, which a class cannot `implements`: the sink is checked
// where it is handed to the logger.
class TelemetryDiagnosticSink {
  writeDiagnostic(diagnostic: LoggerDiagnostic): void {
    // `diagnostic.error` is the cause the built-in sinks drop. Treat it as exception
    // telemetry: it may carry whatever the thrown value held.
    telemetry.captureException(diagnostic.error, { kind: diagnostic.kind });
  }
}

logger.addDiagnosticSink(new TelemetryDiagnosticSink());
```

The diagnostic `kind` identifies the source: `'sink'`, `'event-handler'`, `'redaction'`, or `'render'`. Formatting diagnostics include their structural `path`. Sink diagnostics include `context` and the failing `sink`. Event-handler diagnostics include `event`.

`FileSink` and `NamedPipeSink` have their own `onError`, and `ArraySink` has `onFormatError` (which also reports a `transformer` that throws or returns a promise or other non-entry, under `kind: 'transform'`), while `ConsoleSink` has none, since it does not queue or transform anything. See [Built-In Sinks](#built-in-sinks).

While an ArraySink format-error handler is pending, later format failures go to the terminal console instead of invoking that handler again. This keeps a never-settling handler from hiding subsequent failures and prevents asynchronous feedback loops. Console hooks that log back into the same sink are guarded too, and entries are still stored. The one exception is the late rejection of a promise a `transformer` returned: one such report is held and handed to the handler once it settles. A promise returned during a report, by a write the handler or a console hook made, never reaches the handler: its rejection goes to the console, or is dropped if it was returned during a console report.

Logger diagnostics are delivered in a microtask, including diagnostics from synchronous sink failures. Calling `process.exit()` in the same turn can discard them before listeners or the console fallback run. Await `logger.close()` during orderly shutdown to allow queued diagnostics and sink cleanup to run.

### Why the Fall-Back Is the Console

It is the terminal rung: if a diagnostic listener or diagnostic sink fails, the original diagnostic and that secondary failure are written there directly and never dispatched again. The console call is also guarded, so a broken console cannot make `logger.info()` throw or create an unhandled rejection. Because `Logger` also exposes the inherited public `emit()`, a malformed manually emitted `'diagnostic'` payload is treated as untrusted. If its listener fails, an unreadable or non-string `message` is omitted rather than escaping the terminal guard.

### Routing Diagnostics Away From the Console

Default redaction/render diagnostic messages omit property paths as well as thrown text, because either may contain secrets. Opt-in diagnostic listeners and sinks still receive `path` and `error` for investigation. Ordinary object key names are not generally redacted.

Listen directly, or configure a sink whose diagnostic write does not fail:

```ts
const logger = new Logger({
  sinks: [applicationSink],
  diagnosticSinks: [diagnosticFile],
});

logger.on('diagnostic', (diagnostic) => {
  metrics.increment('lifecycleion_failure', {
    kind: diagnostic.kind,
    context: diagnostic.context,
  });
});
```

Two caveats remain:

- **A diagnostic listener or sink that throws or rejects reaches the console.** It does not get another chance through the same channel.
- **`ConsoleSink` still honors its lifecycle.** It writes diagnostics to `console.error` while active, but a muted or closed instance remains silent just as it does for ordinary entries. The exception is an owned sink's failure (a FileSink, NamedPipeSink or ArraySink routing to this logger): when a muted ConsoleSink is the only other destination and no `'diagnostic'` listener is registered, that failure still goes to `console.error`, since muting the console's log output does not silence another sink's failure channel.

### Standalone Renderers Are Different

`stringifyValue()`, `errorToString()`, `serializeError()` and `CurlyBrackets()` can be called with no logger involved at all. With no handler, they first dispatch a cancelable global `'error'` event, so `registerReportErrorListener()` can record it. If event dispatch is unavailable they use `globalThis.reportError()` when present. An unclaimed dispatch, unavailable reporting function, or reporting failure ends at guarded `console.error`. There is no loop to worry about when nothing is logging.

> **If your own sink, formatter, transformer, or diagnostic writer calls one of them, pass it a handler.** The handler must terminate locally. In particular, do not send a failure raised inside `writeDiagnostic()` back through the same logger's diagnostic channel. Throwing from the handler itself is guarded by the renderer. Save the failure and throw or reject from `writeDiagnostic()` to use the guarded console terminal instead.

The safest diagnostic writer needs no renderer at all:

```ts
const diagnostics: LogSink = {
  write: () => {},
  writeDiagnostic: (diagnostic) => diagnosticTransport.send(diagnostic.message),
};
```

If it needs a separately rendered structured payload, keep that renderer's report local:

```ts
const diagnostics: LogSink = {
  write: () => {},
  async writeDiagnostic(diagnostic) {
    let renderFailure: Error | undefined;
    const payload = stringifyValue(diagnostic, {
      onFormatError: (error) => {
        renderFailure ??= error;
      },
    });

    if (renderFailure) throw renderFailure;
    await diagnosticTransport.send(payload);
  },
};
```

## EventEmitter Integration

```typescript
const logger = new Logger({ sinks: [...] });

// Listen to log events
logger.on('logger', (event) => {
  switch (event.eventType) {
    case 'log':
      console.log(`[${event.logType}] ${event.message}`);
      break;
    case 'exit-called':
      console.log(`Exit requested: ${event.code}`);
      break;
    case 'exit-process':
      console.log(`Process exiting: ${event.code}`);
      break;
    case 'exit-completed':
      console.log(
        `Exit finished: ${event.code} (ended process: ${event.endedProcess})`,
      );
      break;
    case 'uncaughtException':
      console.error('Uncaught exception:', event.error);
      break;
    case 'close':
      console.log('Logger closed');
      break;
  }
});

logger.info('This will trigger an event');
logger.error('Error event will be emitted');
```

### Exit Event Phases

When the logger handles an exit, it emits three distinct events representing different lifecycle phases:

- **`exit-called`**: Emitted when `logger.exit()` accepts a request, _before_ any registered `beforeExitCallback` hooks (like component shutdowns) run. It indicates the exit sequence has been initiated, and includes an `isFirstExit: boolean` flag to track redundant exit calls. A request ignored behind a committed exit emits nothing (see [Exit Behavior](#exit-behavior)). Nested requests are absorbed by the exit already in flight and emit nothing too: an `exit()` from an `exit-called` listener, or from a console shim handed that request's own console report (an invalid code, a replacement), and, during a simulated exit, an `exit()` from an `exit-process` listener. The listener cases would otherwise reach the same listener again without bound, and a shim's request would announce itself ahead of the one that made the report. An `exit()` an overridden `endsProcessOnExit` getter makes while the logger reads it, directly or through a log entry's `exitCode`, is absorbed the same way, with no `exit-called` or `beforeExitCallback`, so a getter that requests an exit on every read cannot recurse. Its code counts as soon as that read is done, normalized for a real exit: after the request whose read it was, or, for a read made for a log entry's `exitCode`, before the entry is written, so a request a sink makes while writing it counts later. A request the getter makes while `LifecycleManager`'s exit hook reads it is an ordinary request: it emits `exit-called`, and the hook answers it `{ action: 'wait' }`. An absorbed request from an `exit-called` listener, a shim or that getter still counts toward the pending exit code (see [Exit Behavior](#exit-behavior)). One from a simulated exit's `exit-process` listener does not, since that exit has already published its code (a failure absorbed behind a published 0 is still reported, as for a real exit).
- **`exit-process`**: Emitted **after** the exit's `beforeExitCallback` (if any) has settled without answering `{ action: 'wait' }` (a callback that throws or rejects proceeds too), as the logger moves into sink cleanup and optionally terminates the process (`callProcessExit: true`). If cleanup is already under way - `close()` was called first, or a sink's close hook requested the exit - the exit joins that cleanup rather than starting it. It carries the code the exit settled on - the pending code every request made for that exit settled on, not necessarily the code of the request that proceeded - and fires once per exit, even when several of its requests proceed. Once a real exit has scheduled `process.exit()`, later requests are ignored and do not emit it again (see [Exit Behavior](#exit-behavior)) - unless that call does not end the process (see `exit-completed` below), in which case the next request starts the next exit and emits it once more. A simulated exit emits it once for each exit, since an `exit()` made after one has completed - its sink cleanup settled - starts the next.
- **`exit-completed`**: Emitted once per exit that committed, when its sink cleanup has settled - on a cleanup failure too, including a subclass's `close()` that throws synchronously, and after a subclass's `emit` that throws on `exit-process` (each reported to the console). It carries the same `code` and `endedProcess: boolean`. For a real exit it fires immediately before `process.exit()` with `endedProcess: true`. That means a real `process.exit()` was scheduled when the event fired - it is called right after the listeners return - not that it has been: `process.exit` is checked again then, so a listener that removes it stops the call, the logger reports `Logger process exit skipped: process.exit is no longer callable` on the console, and the process keeps running with no further event. That exit then ends as a simulated one does, so a later `exit()` starts the next exit. The same holds when `process.exit()` is called but no exit happens: when it and its fallback call both throw (each reported: `Logger process exit failed: ...`, `Logger fallback process exit failed: ...`), or when it returns, as a stub, a mock or a host shim does (not reported). `endedProcess: true` says a real `process.exit()` was scheduled, not that it took effect. A real exit that finds `process.exit` no longer callable before the event fires it with `endedProcess: false`, as a simulated exit does, and reports the skip after it. `logger.isFinishingExit` is `true` from `exit-process` until this event. An `exit()` from an `exit-completed` listener starts the next exit when this one was simulated, and is ignored behind a real one, which has already committed - reported only as any ignored failure is, behind a committed 0 - and not made again even if `process.exit()` then does not happen, so a listener that always exits cannot loop.

## Custom Sinks

Create your own sink by implementing the `LogSink` interface:

```typescript
import { LogSink, LogEntry } from 'lifecycleion/logger';

class DatabaseSink implements LogSink {
  async write(entry: LogEntry): Promise<void> {
    await db.insert('logs', {
      timestamp: entry.timestamp,
      type: entry.type,
      message: entry.message,
      params: entry.redactedParams || entry.params, // Use redacted params for storage
      redactedKeys: entry.redactedKeys, // Track which fields were redacted
    });
  }

  async close(): Promise<void> {
    await db.disconnect();
  }
}

// Custom metrics sink example
class CustomMetricsSink implements LogSink {
  private errorCount = 0;
  private infoCount = 0;

  write(entry: LogEntry): void {
    if (entry.type === 'error') {
      this.errorCount++;
    } else if (entry.type === 'info') {
      this.infoCount++;
    }
  }

  getMetrics() {
    return {
      errors: this.errorCount,
      infos: this.infoCount,
    };
  }
}

// Use it
const logger = new Logger({
  sinks: [new DatabaseSink()],
});
```

## LogEntry Structure

Each sink receives a complete `LogEntry`:

```typescript
interface LogEntry {
  timestamp: number; // Unix timestamp in ms
  type: LogType; // 'error' | 'warn' | 'notice' | 'success' | 'info' | 'debug' | 'raw'
  serviceName?: string; // Service name (only present when using service logger)
  entityName?: string; // Entity identifier (only present when using entity logger)
  template: string; // Original template: "User {{userID}} logged in"
  message: string; // Computed message: "User 456 logged in"
  params?: Record<string, unknown>; // Raw params: { userID: 456, password: 'secret' }
  redactedParams?: Record<string, unknown>; // Present when redaction is configured: { userID: 456, password: '***' }
  redactedKeys?: string[]; // List of keys that were redacted: ['password', 'user.apiKey']
  error?: unknown; // Original error object from errorObject() calls
  exitCode?: number; // Exit code this log requested (an invalid real code reads 1, with one exception in Exit Behavior); the process may use another exit's code - see Exit Behavior
  tags?: string[]; // Optional tags for categorizing/filtering logs: ['auth', 'security']
}
```

### Important Notes

- **`message`**: Contains the interpolated template. When `redactedKeys` are configured, the message is rendered from `redactedParams`. Otherwise it is rendered from the original `params`.
- **`params`**: Raw unredacted parameters - the caller's own object, by reference. **This is an escape hatch, and it holds the secrets.** See below.
- **`redactedParams`**: Parameters with sensitive values masked according to `redactedKeys`. Present only when redaction is configured. **Not an independent copy** - see below.
- **`redactedKeys`**: List of parameter keys that were redacted (useful for auditing and metadata)

### Security Note

If you configure `redactedKeys`, the `message` field is rendered from the redacted values. This means templated sensitive fields such as `{{password}}` are masked in the message as well as in `redactedParams`. Without `redactedKeys`, the message is rendered from the original `params`.

**`entry.params` is never redacted.** Every entry carries both views. The `params` value is handed to sinks exactly as the caller passed it, secrets and all, so a sink that genuinely needs the real values, such as an in-process metric or a local debugger, can have them. Redaction masks `redactedParams` and the `message`, not `params`.

That makes it the one field a sink must be deliberate about. **A sink that writes anywhere the values could outlive the process, such as a file, a socket, a pipe, or a third-party service, should not read `params` directly:**

```ts
const safe = entry.redactedParams ?? entry.params;
```

`redactedParams` is `undefined` when no `redactedKeys` were configured, which is why the fallback is needed. When redaction _was_ configured, this always prefers the masked view. Reaching for `entry.params` on its own is how a redacted log line still ends up shipping the secret.

`redactedParams` differs from `params` only where a value was masked. Everything else is the value the caller passed by reference. A `Date` is still that `Date`, and an `Error` still carries its `message` and `stack`, so a structured sink can read it without losing fidelity to redaction.

**That reference sharing is literal, and it is not a copy or a snapshot.** The bag itself is always a fresh object, which keeps what a sink can read equal to what redaction walked. However, copies below it are built only along the branches that lead to a mask, so every value the walk did not touch is the caller's own. Two rules follow for a sink or an `arrayLogTransformer`:

- **Do not write into `redactedParams`.** Adding or replacing a top-level field is safe, since that bag belongs to the entry, but normalizing a value _in place_ writes into the caller's own object. Build your own instead, using `{ ...entry.redactedParams }` for a shallow change or a deep copy for anything below the top level.
- **Read it before you `await`.** An unmasked subtree reflects whatever the caller's object holds at the moment you read it, not at the moment the entry was created, and reusing one params object across log calls is ordinary. Serialize synchronously, or take your own copy first. `FileSink` and `NamedPipeSink` both do the former. They render the line in `write()` and queue the string, not the entry.

The masked values themselves are fresh strings and are affected by neither.

## Testing

```typescript
const { logger, arraySink } = Logger.createTestOptimizedLogger();

logger.info('Test message', {
  params: { password: 'secret' },
  redactedKeys: ['password'],
});

expect(arraySink.logs.length).toBe(1);
expect(arraySink.logs[0].message).toBe('Test message');
expect(arraySink.logs[0].redactedParams?.password).not.toBe('secret');
```

### With Transformer for Consistent Test Snapshots

Transformers are useful for normalizing log output in tests by stripping timestamps or other dynamic values:

```typescript
const { logger, arraySink } = Logger.createTestOptimizedLogger({
  arrayLogTransformer: (entry) => {
    // Normalize timestamps for consistent snapshots
    // Makes test snapshots consistent regardless of when they run
    return { ...entry, timestamp: 0 };
  },
});

logger.info('User logged in');

expect(arraySink.getSnapshotFriendlyLogs()).toMatchSnapshot();
// Snapshot: ["info: User logged in"]
```

### With Console Sink for Debugging Tests

Sometimes you want to see console output while debugging tests:

```typescript
const { logger, arraySink, consoleSink } = Logger.createTestOptimizedLogger({
  includeConsoleSink: true,
  muteConsole: false, // Unmuted for debugging (default is muted)
});

logger.info('This appears in console AND arraySink');

// Later, mute console to reduce noise
consoleSink!.mute();
logger.info('This only appears in arraySink');

expect(arraySink.logs.length).toBe(2);
```

## Frontend/Browser Usage

For frontend applications, use the `createFrontendOptimizedLogger` factory method which is pre-configured for browser environments:

```typescript
const { logger, consoleSink } = Logger.createFrontendOptimizedLogger();

logger.info('Application started');
logger.error('Failed to fetch data');

// Mute console during bulk operations
consoleSink.mute();
for (let i = 0; i < 1000; i++) {
  logger.info(`Processing item ${i}`);
}
consoleSink.unmute();
```

### Features

- Pre-configured with `ConsoleSink` for browser devtools output
- Process exit disabled (browsers don't have `process.exit`)
- Can add additional sinks if needed
- Mute/unmute console dynamically

### With Additional Sinks and Redaction

```typescript
const { logger, consoleSink } = Logger.createFrontendOptimizedLogger({
  sinks: [
    new ArraySink(), // For capturing logs in-app
    // Could add custom sinks for remote logging services
  ],
  muteConsole: false, // Start with console enabled (default)
});

logger.info('User {{username}} logged in', {
  params: {
    username: 'alice',
    sessionToken: 'secret123', // Will be redacted
  },
  redactedKeys: ['sessionToken'],
});

// Mute console in production, unmute in development.
// lifecycleion/dev-mode provides a runtime-settable flag that works across
// bundlers and SSR - recommended over process.env.NODE_ENV directly:
import { getDevMode } from 'lifecycleion/dev-mode';

if (!getDevMode()) {
  consoleSink.mute();
}

// Or manually via NODE_ENV if you prefer:
// if (process.env.NODE_ENV === 'production') consoleSink.mute();
```

## Architecture Overview

### Sink-Based Design

The logger uses a flexible sink-based architecture where logs flow to multiple destinations:

```typescript
const logger = new Logger({
  sinks: [
    new ConsoleSink({ colors: true, timestamps: true }), // Console output
    new ArraySink(), // In-memory storage
    new FileSink({ logDir: './logs', basename: 'app' }), // File storage
    new NamedPipeSink({ pipePath: '/tmp/logs' }), // Named pipe
  ],
});
```

Each sink receives the complete `LogEntry` and can process it independently. This allows you to:

- Write to multiple destinations simultaneously
- Create custom sinks for specific needs
- Configure each sink independently
- Add/remove sinks without changing your code
