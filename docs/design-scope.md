# Design Scope

What Lifecycleion promises, and where its guarantees stop, comes in four parts: the untrusted data it defends against, the code you supply that it contains, how far it goes when you extend it, and the built-ins it relies on.

<!-- toc -->

- [Untrusted Data](#untrusted-data)
- [Code You Supply](#code-you-supply)
- [Extending Lifecycleion](#extending-lifecycleion)
- [Built-ins and Runtime Objects](#built-ins-and-runtime-objects)

<!-- tocstop -->

## Untrusted Data

Lifecycleion defends against untrusted data reaching it at runtime: server responses, headers, cookies, redirect targets and URLs. This is its security promise. It also defends caller data with a polluted prototype where that would change what it reads. Configuration lists such as domain and origin allowlists are read by their own entries, so an index added to `Array.prototype` or `Object.prototype` is not read as an entry. Rendering, redaction and record rebuilding read a value's own properties, so a property a JSON merge of untrusted input added to `Object.prototype` does not appear in the output or change the records the library builds, and a `__proto__` key stays an ordinary entry. Beyond that it does not defend against prototype pollution: a polluted option name such as `Object.prototype.maxSize` can still be read as a setting, and a JSON request body is serialized by `JSON.stringify`, which reads a polluted index through an array's hole.

## Code You Supply

Code you hand to Lifecycleion, which it then calls, is trusted to be consistent but not to be correct. That covers components, option getters, callbacks, event listeners, log sinks, adapters and interceptors. A throw or rejection from it, or from a promise it returns, is contained rather than escaping. What happens next is up to the operation it belongs to, as its own documentation describes: a `start()` that throws fails the start, an `onShutdownWarning()` that throws is reported while the shutdown goes on, and a `tags` getter in log options that throws is treated as if it were absent. A listener you register yourself on the global `'error'` channel is called by the runtime, not by Lifecycleion, so it must catch its own failures (see [The Reporting Pattern](./safe-handle-callback.md#the-reporting-pattern)).

Such code may call back into the library while one of its operations is running, such as a listener that stops a component or a getter that registers one. Those calls follow the same containment and reporting rules: nothing crashes, and each failure is reported or handled as its operation's documentation describes. The outcome of the two together is not guaranteed to be consistent, though, so prefer to make such calls after the operation returns.

A promise or thenable such code returns is adopted into a promise the library owns, the way `await` adopts it and with the same limits: a thenable whose `then` never settles hangs the wait, and a promise whose `constructor` or species is broken fails the operation but leaves its own rejection unhandled. A native promise is observed through `Promise.prototype.then`, even when a `then` of its own has been added to that one promise, so a no-op or throwing `then` added to it cannot hang an operation or hide its rejection. A `Promise` subclass whose class defines its own `then` method is followed through that method, as `await` follows it. An `async` `then` that resolves and then throws leaves the promise it returns rejected and unhandled, as it does under `await`. A few shapes that cannot be told apart safely, such as some Proxies around a promise, may be refused with a `TypeError` instead.

Where `LifecycleManager` expects a plain value, a promise is never taken as permission to bypass a safety check. Its options, component settings such as timeouts and flags, and metadata methods such as `getName()`, `isOptional()` and `getDependencies()` treat a promise as a value of the wrong type: an option or setting is refused, a method's answer is reported and not used, and the promise's rejection is observed. Elsewhere, such as another module's options, an `async` getter standing in for a method, or a promise-valued field on a result object, values are typed as plain values so that you keep them synchronous. A promise there is handled as that option handles any value of the wrong type, which some options refuse and others read as it is, and its rejection may go unhandled.

## Extending Lifecycleion

Subclassing, overriding, wrapping and mocking are supported when an override forwards to `super`, or to what it wraps, with the arguments it received, keeps the method's contract, and does any work of its own before or after. Getters and Proxies you supply must answer the same on every read. Outside what the library promises, and not treated as a bug, is:

- an override or getter that answers differently on successive reads, or throws on a later read,
- an override of the library's own methods that calls back into the library while it runs, or passes on anything but its own arguments,
- an override of internal machinery, such as the logger's `emit()` or `handleLog()`, that throws.

Lifecycleion decides what to stop or unregister from its own state, never from an overridable method such as `isComponentRunning()`. The extension points with rules of their own:

- **`LifecycleManager` methods.** A call you make to an overridden method, directly or through a `this.lifecycle` handle method that passes it straight on, such as `startComponent()`, returns what the override returns, so its rejection reaches you. The handle's `stopAllComponents()` and `restartAllComponents()` answer with a promise of their own instead, whose rejection is observed (see [Running Operations in the Background](./lifecycle-manager.md#running-operations-in-the-background)). Its `attachSignals()` and `detachSignals()` call the manager's but return nothing, so an override's rejection is reported on the global `'error'` channel. Its `sendMessageToComponent()`, `broadcastMessage()` and `getValue()` do not call the manager's methods at all, so an override of those is not used through the handle. Where the manager calls an overridden method itself, what it answers is adopted like any promise you return. A shutdown that a component requests from its own `start()`, `stop()` or `onShutdownForce()` through such an override is recognized as that component's request only if the override reaches `super` synchronously, so use the component's `this.lifecycle` handle for a request that may wait first. An override that waits before forwarding while the registry changes under it is outside this promise. The methods whose names begin with `_`, such as `_markRegistered()`, are the manager's bookkeeping on a component: override them only to forward to `super`.
- **`Logger.exit()`.** A subclass or a mock may replace it. A log entry's exit request then goes through that replacement alone, so it decides what happens to the request. Install the replacement before the log call: one swapped in by a sink while the entry is being written does not take over a request already recorded. A spy counts as a replacement, even one that calls through.
- **`setBeforeExitCallback()`.** An override that wraps the callback it is given must pass the `LoggerExitRequest` on to that callback unchanged and synchronously, or the exit hook cannot tell one exit from another, and a `logger.exit()` from `onForceShutdown()` waits for the running shutdown instead of forcing the exit (see [`enableLoggerExitHook()`](./lifecycle-manager.md#enableloggerexithook)). An `endsProcessOnExit` getter is an override too, so one that calls back into the logger is outside this promise, apart from the absorbed requests that [Exit Behavior](./logger.md#exit-behavior) describes.

## Built-ins and Runtime Objects

The library reads built-ins (`Promise`, `Reflect`, `Object`, `Array`, `Set`, `Map`, `WeakMap`, `WeakSet`, `Math`, `Number`, `Symbol`, `EventTarget`, `AbortController`, and their methods) live, when it uses them, and expects them to behave as the language spec defines. A polyfill that follows the spec is fine. One that does not, or code that changes how a built-in behaves, such as replacing `Promise.prototype.then` or `Object.defineProperty`, or removing or replacing `process.exit` while the logger runs, is unsupported. That is separate from prototype pollution above: an extra property on `Object.prototype` is defended where it would change how the library reads caller data, and a replaced built-in method is not.

The same holds for the runtime's own objects: `fetch` and the `Response` it returns, `XMLHttpRequest`, `Headers`, `TextEncoder`, the typed arrays, `console`, and the state bundled copies of the library share on `globalThis`. A polyfill or test double installed as one of these globals is used as if it were the runtime's own, and where it behaves unlike one, the result is unsupported. A value you pass in, such as a signal, a body or a header value, is defended whatever realm or polyfill it comes from, apart from the cross-realm query arrays that [Query Parameters](./http-client.md#query-parameters) describes.
