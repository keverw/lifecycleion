# Lifecycleion v0.1.0

[![npm version](https://badge.fury.io/js/lifecycleion.svg)](https://badge.fury.io/js/lifecycleion)

A collection of foundational TypeScript utilities for managing application lifecycle, logging, retries, events, and common programming patterns.

> ⚠️ **Pre-1.0.0:** Lifecycleion is maturing and usable, but still pre-1.0. The core APIs are stabilizing yet may still change before 1.0.0. Pin a version and review release notes when upgrading.

<!-- toc -->

- [Why Lifecycleion?](#why-lifecycleion)
  - [Key Features](#key-features)
- [Installation](#installation)
  - [Peer Dependency: `tldts`](#peer-dependency-tldts)
- [Quick Example](#quick-example)
- [Available Libraries](#available-libraries)
- [Design Scope](#design-scope)
  - [Untrusted Data](#untrusted-data)
  - [Code You Supply](#code-you-supply)
  - [Extending Lifecycleion](#extending-lifecycleion)
  - [Built-ins and Runtime Objects](#built-ins-and-runtime-objects)
- [Change Log](#change-log)
- [Contributing](#contributing)
- [License](#license)

<!-- tocstop -->

## Why Lifecycleion?

Lifecycleion provides TypeScript utilities for application lifecycle orchestration, logging, retries, events, HTTP requests, and common programming patterns.

### Key Features

- 🌐 **HTTP Client** - Fluent request builder with Fetch, Node.js native, XHR, and Mock adapters, interceptors, observers, retries, cookies, and redirect control
- 🚀 **Lifecycle Management** - Orchestrate startup, shutdown, and runtime control of application components with dependency resolution
- 🪵 **Flexible Logger** - Sink-based logger with log levels, redaction, and service scoping
- 🔄 **Retry Utilities** - Fixed and exponential backoff strategies with cancellation support
- 📡 **Event Systems** - Event emitters for multiple event types and single-event observers with type safety
- 🛡️ **Error Handling** - Serialize errors for IPC/RPC, format them as readable tables, and handle callbacks safely
- 🔧 **Common Utilities** - ID generation (UUID, ULID, ObjectID), string manipulation, deep cloning, and more
- 📦 **Tree-shakeable** - Import only what you need via subpath exports
- 💪 **TypeScript-first** - TypeScript definitions for every published entry point

## Installation

```bash
npm install lifecycleion
# or
yarn add lifecycleion
# or
bun add lifecycleion
```

### Peer Dependency: `tldts`

Lifecycleion declares [`tldts`](https://github.com/remusao/tldts) as a required peer dependency. It carries the compiled Public Suffix List that `http-client`'s `CookieJar` scopes cookies with and that `domain-utils` re-exports, and it is a peer rather than a direct dependency for two reasons: a compatible shared installation avoids duplicate PSL snapshots, and you can refresh the list by upgrading `tldts` within its supported range without waiting on a Lifecycleion release.

Ensure your installation includes a version of `tldts` satisfying `^7.4.10`. If your package manager does not install peers automatically, or that behavior is disabled, install it explicitly:

```bash
npm install 'tldts@^7.4.10'
```

`tldts` is imported at module load by `lifecycleion/http-client` and `lifecycleion/domain-utils`. A missing peer prevents those entry points from loading. The peer allows consumers to update the PSL within the supported range, but does not itself guarantee that a dependency tree contains only one version.

For Node.js runtimes, Lifecycleion currently targets `Node >=25`. Some libraries, including `safe-handle-callback`, `logger`'s error listener, and `lru-cache`'s `onChange`, report errors on the standard global `'error'` event channel: an `ErrorEvent` dispatched through the global `EventTarget` methods. Those are web-standard primitives, and browsers, Bun, and Deno expose them on `globalThis` natively.

Standalone rendering and redaction failures use that same channel when you have not set a handler, so a `logger.registerReportErrorListener()` records them like any other reported failure. Failures raised by the logger itself use a separate asynchronous diagnostic channel: its `'diagnostic'` event, then `diagnosticSinks` (or the regular sinks when none were configured), then guarded `console.error`. Diagnostic writes do not run through the logger again. See [Where Failures Go](./docs/logger.md#where-failures-go).

Node.js is a partial case: `ErrorEvent` is native in Node 25+, but `globalThis` is still not an `EventTarget`, so Lifecycleion automatically supplies the missing global event methods without overwriting native or user-installed implementations. See [global-event-target](./docs/global-event-target.md).

## Quick Example

```typescript
import {
  LifecycleManager,
  BaseComponent,
} from 'lifecycleion/lifecycle-manager';
import { ConsoleSink, Logger } from 'lifecycleion/logger';
import { RetryRunner } from 'lifecycleion/retry-utils';

// Create a logger
const logger = new Logger({ sinks: [new ConsoleSink()] });

// Set up retry logic
const runner = new RetryRunner(
  { strategy: 'fixed', maxRetryAttempts: 3, delayMS: 1000 },
  async (reportResult) => {
    // Your operation here
    reportResult('success');
  },
);

await runner.run(true);

// Manage component lifecycle
class MyComponent extends BaseComponent {
  constructor() {
    super(logger, { name: 'my-component' });
  }

  async start() {
    logger.info('Starting component');
  }

  async stop() {
    logger.info('Stopping component');
  }
}

const manager = new LifecycleManager({ logger });
await manager.registerComponent(new MyComponent());

const startup = await manager.startAllComponents();

if (!startup.success) {
  await logger.close();
  throw new Error(startup.reason);
}

// Run the application, then release component and logger resources.
await manager.stopAllComponents();
await logger.close();
```

Lifecycle operations report failures in their results, including unexpected errors. Check `success` and `code` after awaiting them. A completed shutdown attempt can leave components running or stalled, and `logger.close()` can finish at its cleanup deadline with buffered output unflushed. Configure shutdown and logger cleanup budgets for your application and monitor their results/diagnostics.

Tip: listen for `lifecycle-manager:shutdown-completed` when you want one place to react to shutdown results from manual stops, signals like `SIGINT` / `SIGTERM`, or logger-exit hooks. This is the centralized hook for logging or follow-up policy when `success` is `false`, including `code: 'cleanup_incomplete'`, timeouts, and stalled components. If `timedOut` is `true`, the payload reflects the result when the manager stopped waiting. A stop already in flight remains protected against per-component overlap, while exit handling and later shutdown/escalation attempts may proceed. Use repeated shutdown escalation separately when you want additional shutdown requests to retry or force behavior.

## Available Libraries

Each library has reference documentation in the [docs](./docs) folder. Click a library name below for its API notes and examples.

| Library | Import Path | Description |
| --- | --- | --- |
| [arrays](./docs/arrays.md) | `lifecycleion/arrays` | Array utility functions for filtering, comparison, deduplication, and string manipulation |
| [ascii-tables](./docs/ascii-tables.md) | `lifecycleion/ascii-tables` | Key-value and multi-column ASCII tables with word wrapping, nesting, and emoji support |
| [clamp](./docs/clamp.md) | `lifecycleion/clamp` | Number clamping utilities with safe handling for non-finite values and nullish inputs |
| [constants](./docs/constants.md) | `lifecycleion/constants` | Common string constants including whitespace helpers and Python-style character sets |
| [curly-brackets](./docs/curly-brackets.md) | `lifecycleion/curly-brackets` | String templating with `{{placeholders}}`, fallbacks, escaping, and compiled templates |
| [datamask](./docs/datamask.md) | `lifecycleion/datamask` | Mask emails, domains, and strings by proportion, counting in characters so a cut never splits an emoji |
| [deep-clone](./docs/deep-clone.md) | `lifecycleion/deep-clone` | Deep clone utility with circular reference detection for objects, arrays, Maps, Sets, and more |
| [dev-mode](./docs/dev-mode.md) | `lifecycleion/dev-mode` | Runtime-settable dev/production mode flag with auto-detection from CLI args or NODE_ENV |
| [domain-utils](./docs/domain-utils.md) | `lifecycleion/domain-utils` | Hardened helpers for normalizing and matching domains and origins for CORS and routing, with IDNA/TR46, IPv6, and wildcard semantics |
| [error-to-string](./docs/error-to-string.md) | `lifecycleion/error-to-string` | Format errors into readable ASCII tables with support for nested info and sensitive field masking |
| [event-emitter](./docs/event-emitter.md) | `lifecycleion/event-emitter` | Lightweight event emitter with protected and public variants, type safety, and memory management |
| [global-event-target](./docs/global-event-target.md) | `lifecycleion/global-event-target` | Conservative polyfill giving `globalThis` the `EventTarget` methods on Node.js, so `'error'` event dispatch works there |
| [http-client](./docs/http-client.md) | `lifecycleion/http-client` (+ `-node`, `-xhr`, `-mock`) | Fluent HTTP client with Fetch, Node.js native, XHR, and Mock adapters, interceptors, observers, retries, cookies, and redirect control |
| [id-helpers](./docs/id-helpers.md) | `lifecycleion/id-helpers` | Unified ID generation and validation for ObjectID, UUID v4, UUID v7, and ULID |
| [is-boolean](./docs/is-boolean.md) | `lifecycleion/is-boolean` | Type guard to check if a value is a boolean |
| [is-function](./docs/is-function.md) | `lifecycleion/is-function` | Check whether a value is a function |
| [is-number](./docs/is-number.md) | `lifecycleion/is-number` | Type guards to check whether a value is a valid number, with and without finite enforcement |
| [is-plain-object](./docs/is-plain-object.md) | `lifecycleion/is-plain-object` | Type guard to check if a value is a plain object (not null, not an array) |
| [is-promise](./docs/is-promise.md) | `lifecycleion/is-promise` | Thenable/promise detection following the Promises/A+ specification |
| [json-helpers](./docs/json-helpers.md) | `lifecycleion/json-helpers` | JSON formatting utilities |
| [lru-cache](./docs/lru-cache.md) | `lifecycleion/lru-cache` | TTL-aware LRU cache with entry-count and size-based eviction, custom size calculators, and per-entry TTL overrides |
| [lifecycle-manager](./docs/lifecycle-manager.md) | `lifecycleion/lifecycle-manager` | Lifecycle orchestration for managing startup, shutdown, and runtime control of application components |
| [logger](./docs/logger.md) | `lifecycleion/logger` | Flexible sink-based logger with log levels, redaction, template strings, and service scoping |
| [padding-utils](./docs/padding-utils.md) | `lifecycleion/padding-utils` | String padding utilities for left, right, and center alignment with a configurable pad character |
| [process-signal-manager](./docs/process-signal-manager.md) | `lifecycleion/process-signal-manager` | Unified handler for process signals (SIGINT, SIGTERM, SIGHUP, etc.) and keyboard shortcuts with graceful shutdown and hot-reload support |
| [promise-protected-resolver](./docs/promise-protected-resolver.md) | `lifecycleion/promise-protected-resolver` | Promise wrapper with `resolveOnce` and `rejectOnce` that guarantee a promise is only settled once |
| [retry-utils](./docs/retry-utils.md) | `lifecycleion/retry-utils` | Retry logic with fixed and exponential backoff via `RetryPolicy` (low-level) and `RetryRunner` (high-level with events and cancellation) |
| [safe-handle-callback](./docs/safe-handle-callback.md) | `lifecycleion/safe-handle-callback` | Safely execute sync or async callbacks with automatic error reporting on the standard `'error'` channel (`ErrorEvent` + global `EventTarget`) |
| [serialize-error](./docs/serialize-error.md) | `lifecycleion/serialize-error` | Convert any `Error` into a plain JSON-serializable object and back again for IPC, RPCs, and database storage |
| [single-event-observer](./docs/single-event-observer.md) | `lifecycleion/single-event-observer` | Lightweight type-safe observer pattern for a single event type, with public and protected notify variants |
| [sleep](./docs/sleep.md) | `lifecycleion/sleep` | Pause async execution for a given number of milliseconds |
| [strings](./docs/strings.md) | `lifecycleion/strings` | String type guard, case conversion (PascalCase, camelCase, CONSTANT_CASE), grapheme splitting, character filtering, and chopping helpers |
| [tmp-dir](./docs/tmp-dir.md) | `lifecycleion/tmp-dir` | Create uniquely named temporary directories with explicit cleanup, configurable prefix, postfix, and unsafe cleanup support |
| [stringify-value](./docs/stringify-value.md) | `lifecycleion/stringify-value` | Render any value as a display string, or return it with parts redacted |
| [to-error](./docs/to-error.md) | `lifecycleion/to-error` | Coerce any thrown or rejected value into an `Error` (`toError`), or describe it as a string that is always safe to read (`describeError`) |
| [unix-time-helpers](./docs/unix-time-helpers.md) | `lifecycleion/unix-time-helpers` | Unix timestamp utilities for seconds, milliseconds, high-resolution timing, and unit conversion |

## Design Scope

What Lifecycleion promises comes in four parts: the untrusted data it defends against, the code you supply that it contains, how far it goes when you extend it, and the built-ins it relies on.

### Untrusted Data

Lifecycleion defends against untrusted data reaching it at runtime: server responses, headers, cookies, redirect targets and URLs. This is its security promise. It also defends caller data with a polluted prototype where that would change what it reads. Configuration lists such as domain and origin allowlists are read by their own entries, so an index added to `Array.prototype` or `Object.prototype` is not read as an entry. Rendering, redaction and record rebuilding read a value's own properties, so a property a JSON merge of untrusted input added to `Object.prototype` does not appear in the output or change the records the library builds, and a `__proto__` key stays an ordinary entry. Beyond that it does not defend against prototype pollution: a polluted option name such as `Object.prototype.maxSize` can still be read as a setting, and a JSON request body is serialized by `JSON.stringify`, which reads a polluted index through an array's hole.

### Code You Supply

Code you hand to Lifecycleion, which it then calls, is trusted to be consistent but not to be correct. That covers components, option getters, callbacks, event listeners, log sinks, adapters and interceptors. A throw or rejection from it, or from a promise it returns, is contained and reported rather than escaping. Whether the operation it belongs to then fails or carries on is that operation's to decide, as its own documentation describes: a `start()` that throws fails the start, while an `onShutdownWarning()` that throws is reported and the shutdown goes on. A listener you register yourself on the global `'error'` channel is called by the runtime, not by Lifecycleion, so it must catch its own failures (see [The Reporting Pattern](./docs/safe-handle-callback.md#the-reporting-pattern)).

Such code may call back into the library while one of its operations is running, such as a listener that stops a component or a getter that registers one. That is contained too: nothing crashes and every failure is reported. The outcome of the two together is not guaranteed to be consistent, though, so prefer to make such calls after the operation returns.

A promise or thenable such code returns is adopted into a promise the library owns. A native promise, even one given its own `then`, is observed through `Promise.prototype.then`, so a no-op or throwing own `then` on it cannot hang an operation or hide its rejection. A plain thenable has only its own `then`, so it is followed through that: a throw from it is a rejection, and one that never settles hangs the wait. Either way, the fulfilled value is carried through without its `then` being read again. A `Promise` subclass or a Proxy around a promise is followed through its `then`, as `await` follows it, and the limits are those of `await`: one whose `constructor` or species is broken fails the operation but leaves its own rejection unhandled, and one whose `then` never settles hangs the wait. A Proxy around a promise that carries its own `then` is refused with a `TypeError`, since that `then` cannot be told apart from an override.

Where `LifecycleManager` expects a plain value, a promise is never taken as permission to bypass a safety check. Its options, component settings such as timeouts and flags, and metadata methods such as `getName()`, `isOptional()` and `getDependencies()` treat a promise as a value of the wrong type: an option or setting is refused, a method's answer is reported and not used, and the promise's rejection is observed. Elsewhere, such as another module's options, an `async` getter standing in for a method, or a promise-valued field on a result object, values are typed as plain values so that you keep them synchronous. A promise there is read like any other value, so one given for a flag counts as set, and its rejection may go unhandled.

### Extending Lifecycleion

Subclassing, overriding, wrapping and mocking are supported when an override forwards to `super`, or to what it wraps, with the arguments it received, keeps the method's contract, and does any work of its own before or after. Getters and Proxies you supply must answer the same on every read. Outside what the library promises, and not treated as a bug, is:

- an override or getter that answers differently on successive reads, or throws on a later read,
- an override of the library's own methods that calls back into the library while it runs, or passes on anything but its own arguments,
- an override of internal machinery, such as the logger's `emit()` or `handleLog()`, that throws.

Lifecycleion decides what to stop or unregister from its own state, never from an overridable method such as `isComponentRunning()`. The extension points with rules of their own:

- **`LifecycleManager` methods.** A call you make to an overridden method returns the override's own promise, so its rejection reaches you. Where the library calls one for you, what it answers is adopted like any promise you return, and a component's `this.lifecycle` handle answers `stopAllComponents()` and `restartAllComponents()` with a promise of its own, whose rejection is observed (see [Running Operations in the Background](./docs/lifecycle-manager.md#running-operations-in-the-background)). A shutdown that a component requests from its own `start()`, `stop()` or `onShutdownForce()` through such an override is recognized as that component's request only if the override reaches `super` synchronously, so use the component's `this.lifecycle` handle for a request that may wait first. An override that waits before forwarding while the registry changes under it is outside this promise. The methods whose names begin with `_`, such as `_markRegistered()`, are the manager's bookkeeping on a component: override them only to forward to `super`.
- **`Logger.exit()`.** A subclass or a mock may replace it. A log entry's exit request then goes through that replacement alone, so it decides what happens to the request. A spy counts as a replacement, even one that calls through.
- **`setBeforeExitCallback()`.** An override that wraps the callback it is given must pass the `LoggerExitRequest` on to that callback unchanged and synchronously, or the exit hook cannot tell one exit from another, and a `logger.exit()` from `onForceShutdown()` waits for the running shutdown instead of forcing the exit (see [`enableLoggerExitHook()`](./docs/lifecycle-manager.md#enableloggerexithook)). An `endsProcessOnExit` getter is an override too, so one that calls back into the logger is outside this promise, apart from the absorbed requests that [Exit Behavior](./docs/logger.md#exit-behavior) describes.

### Built-ins and Runtime Objects

The library reads built-ins (`Promise`, `Reflect`, `Object`, `Array`, `Set`, `Map`, `WeakMap`, `WeakSet`, `Math`, `Number`, `Symbol`, `EventTarget`, `AbortController`, and their methods) live, when it uses them, and does not defend against them being replaced or modified. Tampering with them, such as replacing `Promise.prototype.then` or `Object.defineProperty`, or removing or replacing `process.exit` while the logger runs, is unsupported. That is separate from prototype pollution above: an extra property on `Object.prototype` is defended where it would change how the library reads caller data, and a replaced built-in method is not.

The same holds for the runtime's own objects: `fetch` and the `Response` it returns, `XMLHttpRequest`, `Headers`, `TextEncoder`, the typed arrays, `console`, and the state bundled copies of the library share on `globalThis`. A polyfill or test double installed as one of these globals is used as if it were the runtime's own, and where it behaves unlike one, the result is unsupported. A value you pass in, such as a signal, a body or a header value, is defended whatever realm or polyfill it comes from, apart from the cross-realm query arrays that [Query Parameters](./docs/http-client.md#query-parameters) describes.

## Change Log

See [changelog.md](./changelog.md) for version history and release notes.

## Contributing

Contributions are welcome! Please feel free to submit issues, feature requests, or pull requests on [GitHub](https://github.com/keverw/lifecycleion).

## License

MIT License - see [LICENSE](./LICENSE) file for details.
