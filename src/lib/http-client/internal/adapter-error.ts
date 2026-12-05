import { describeNonTokenMethod, normalizeStandardMethod } from './http-method';
import {
  ADAPTER_ERROR_CARRIER_KEY,
  NON_RETRYABLE_HTTP_ADAPTER_ERROR_FLAG,
  REFUSED_BEFORE_SEND_KEY,
  RESPONSE_STREAM_ABORT_FLAG,
  STREAM_ABORT_HEADERS_KEY,
  STREAM_ABORT_STATUS_KEY,
} from '../consts';
import { isErrorValue } from '../../to-error';
import { readUnknownMember } from '../../internal/read-member';
import { defineHiddenValue } from '../../internal/define-entry';
import { isUint8ArrayValue } from '../../internal/binary-view';
import { isFormData, isMethodlessFormData } from './form-entries';

/**
 * A non-retryable adapter error for a failure that may be the caller's own error - one a
 * route, a body's `toJSON` or a header value's `toString` threw. A fresh carrier, with
 * that error on `cause` (which the client reports), rather than the flag defined on the
 * caller's object: there it would stay for good, so the same object thrown later by an
 * adapter's `send()` would read as non-retryable, and it would show up in
 * `serializeError`. Its message is `message`, or else `error`'s own.
 */
export function nonRetryableAdapterErrorFrom(
  error: unknown,
  message?: string,
): Error {
  // Already one: a refusal raised inside a step that is itself read on a carrier goes
  // out as it is, not wrapped twice. Known by identity, not by its key: the key is a
  // registry symbol any caller can put on their own error to skip the wrapping.
  if (isAdapterErrorCarrier(error)) {
    return error;
  }

  const ownMessage = readUnknownMember(error, 'message');
  const carrier = new Error(
    message ??
      (typeof ownMessage === 'string' && ownMessage.length > 0
        ? ownMessage
        : 'Adapter failure'),
    { cause: error },
  );
  const name = readUnknownMember(error, 'name');

  // Not an `AbortError`: the client reads that name as a cancel or a timeout before it
  // reads the flag, so a caller's own one - a `throwIfAborted()` on an unrelated signal,
  // from a header value's `toString` - would be reported as a cancel, or retried as a
  // timeout. The caller's error stays on `cause`.
  if (typeof name === 'string' && name !== 'AbortError') {
    carrier.name = name;
  }

  defineHiddenValue(carrier, ADAPTER_ERROR_CARRIER_KEY, true);
  markNonRetryableAdapterError(carrier);
  carriers.add(carrier);

  return carrier;
}

/**
 * Every carrier {@link nonRetryableAdapterErrorFrom} has made, by identity. One set per
 * copy of this module - a bundle entry point carries its own - which is enough: it only
 * keeps a copy from wrapping its own carrier twice, while the client tells a carrier from
 * any copy by {@link ADAPTER_ERROR_CARRIER_KEY}, a `Symbol.for` key. A carrier from
 * another copy, wrapped again, is still non-retryable, with the inner carrier on `cause`.
 */
const carriers = new WeakSet<Error>();

/** Whether `error` is a carrier {@link nonRetryableAdapterErrorFrom} made. */
export function isAdapterErrorCarrier(error: unknown): error is Error {
  return (
    typeof error === 'object' && error !== null && carriers.has(error as Error)
  );
}

/**
 * An adapter request's method as the transport takes it: converted to a string once, as
 * `fetch`, `open` and Node's request line convert it, so a non-string one does not throw
 * at the first `toUpperCase` after the request may already have gone out. Refused as a
 * non-retryable `adapter_error` when it is absent - `String` would make that the verb
 * `undefined`, which `fetch` accepts as a token and would send - when its `toString`
 * throws, or when what it converts to is not an RFC 9110 token: every attempt carries the
 * same method.
 *
 * The token check is here, for every adapter, rather than left to each runtime: Node's
 * refusal quotes the method (`Method must be a valid HTTP token ["GET secret-token"]`) and
 * a carrier passes that message on, while MockAdapter, with no runtime to ask, would answer
 * one with the 404 of a route not found. The refusal names no value.
 */
export function readAdapterMethod(method: unknown): string {
  if (typeof method === 'string') {
    return normalizeStandardMethod(assertMethodToken(method));
  }

  if (method === undefined || method === null) {
    throw nonRetryableRefusal(
      TypeError,
      `Adapter request method is required (got ${String(method)})`,
    );
  }

  let text: string;
  try {
    // eslint-disable-next-line @typescript-eslint/no-base-to-string -- a caller's value, converted as the transport converts it
    text = String(method);
  } catch (error) {
    throw nonRetryableAdapterErrorFrom(error);
  }

  return normalizeStandardMethod(assertMethodToken(text));
}

/** `method` as given, or a non-retryable `TypeError` naming no value when it is not a token. */
function assertMethodToken(method: string): string {
  const problem = describeNonTokenMethod(method);
  if (problem === undefined) {
    return method;
  }

  throw nonRetryableRefusal(TypeError, `Adapter request method ${problem}`);
}

/**
 * An `AbortError` for an adapter to reject with: a plain `Error` named `AbortError`, which
 * is how the client knows one - by name, not by class - so it needs no `DOMException`.
 */
export function makeAbortError(message = 'Request aborted'): Error {
  const error = new Error(message);
  error.name = 'AbortError';

  return error;
}

/**
 * Whether `error` is an `AbortError` as the client and the adapters know one: by name, on
 * an error value - one from another realm too (see `isErrorValue`), which `instanceof`
 * would miss - with the name read guarded.
 */
export function isAbortError(error: unknown): error is Error {
  return (
    isErrorValue(error) && readUnknownMember(error, 'name') === 'AbortError'
  );
}

/** The refusal of a `CONNECT`, which asks for a tunnel no adapter here opens. Non-retryable. */
export function connectRefusal(adapterName: string): TypeError {
  return nonRetryableRefusal(
    TypeError,
    `${adapterName} does not open tunnels; a CONNECT request is not supported`,
  );
}

/**
 * Whether `body` is one an adapter sends as it is: none, a string, a `Uint8Array` (another
 * realm's included) or a `FormData`. The one list of them: `assertSupportedRequestBody`
 * adds the JSON bodies the client serializes, and {@link unsendableBodyRefusal} refuses
 * the rest.
 */
export function isAdapterRequestBody(body: unknown): boolean {
  return (
    body === undefined ||
    body === null ||
    typeof body === 'string' ||
    isUint8ArrayValue(body) ||
    isFormData(body)
  );
}

/**
 * The refusal of a request body `adapterName` does not send (see
 * {@link isAdapterRequestBody}), or `undefined` for one it does. Anything else - an
 * `ArrayBuffer`, a `Blob`, a `ReadableStream`, a plain object, a number, a `Proxy` over a
 * form, an object that only inherits from `FormData.prototype` - would go out as no body,
 * as its `String()` text, or fail on every attempt, so every adapter refuses it in these
 * words (on React Native, the browser adapters take any object of its `FormData`'s
 * prototype as a form; see `unsendableBrowserBodyRefusal`). `HTTPClient` serializes or
 * refuses such a body before an adapter is handed it; this is an adapter driven directly.
 * Non-retryable.
 */
export function unsendableBodyRefusal(
  adapterName: string,
  body: unknown,
): TypeError | undefined {
  return isAdapterRequestBody(body)
    ? undefined
    : unsendableBodyError(adapterName);
}

/**
 * {@link unsendableBodyRefusal} for FetchAdapter and XHRAdapter, which hand a form to
 * their runtime's transport to send: a React Native form, which `isFormData` cannot tell
 * (see `isMethodlessFormData`), is one they send too. NodeAdapter and MockAdapter read a
 * form's entries, which such a form lacks, and refuse it.
 */
export function unsendableBrowserBodyRefusal(
  adapterName: string,
  body: unknown,
): TypeError | undefined {
  return isMethodlessFormData(body)
    ? undefined
    : unsendableBodyRefusal(adapterName, body);
}

/**
 * {@link unsendableBodyRefusal}'s error, for an adapter that tells a body it sends by its
 * own reading of it - NodeAdapter's, which refuses whatever it cannot classify, so what it
 * refuses and what it writes cannot disagree.
 */
export function unsendableBodyError(adapterName: string): TypeError {
  return nonRetryableRefusal(
    TypeError,
    `${adapterName} sends a string, Uint8Array or FormData body; serialize other bodies first`,
  );
}

/**
 * A fresh `ErrorClass` with `message`, tagged non-retryable (see
 * {@link markNonRetryableAdapterError}): an adapter's refusal in its own words, of a
 * request that fails the same way on every attempt. For an error the caller may have
 * thrown, use {@link nonRetryableAdapterErrorFrom}.
 */
export function nonRetryableRefusal<E extends Error>(
  ErrorClass: new (message: string) => E,
  message: string,
): E {
  const refusal = new ErrorClass(message);
  markNonRetryableAdapterError(refusal);
  return refusal;
}

/**
 * Tag a terminal adapter configuration failure so `HTTPClient` reports it as a
 * non-retryable `adapter_error` rather than retrying it as a network error.
 */
export function markNonRetryableAdapterError(error: unknown): void {
  try {
    defineHiddenValue(
      error as object,
      NON_RETRYABLE_HTTP_ADAPTER_ERROR_FLAG,
      true,
    );
  } catch {
    // Not an object, or one that refuses the property; it is retried as any untagged
    // error is.
  }
}

/** Whether a send has handed its request on yet (see {@link sendTaggingRefusals}). */
export interface SendDispatch {
  isStarted: boolean;
}

/**
 * Runs a built-in adapter's send, handing it a {@link SendDispatch} it marks started as it
 * hands the request to its transport - or, for MockAdapter, to its route - and tags a
 * refusal it makes before then as one that sent nothing (see
 * {@link markRefusedBeforeSend}).
 */
export function sendTaggingRefusals<T>(
  send: (dispatch: SendDispatch) => Promise<T>,
): Promise<T> {
  const dispatch: SendDispatch = { isStarted: false };
  return send(dispatch).catch((error: unknown) => {
    if (!dispatch.isStarted) {
      markRefusedBeforeSend(error);
    }
    throw error;
  });
}

/**
 * Tag an adapter's non-retryable refusal (see {@link markNonRetryableAdapterError}) as one
 * made before any of the request was sent, under {@link REFUSED_BEFORE_SEND_KEY}: a
 * redirect hop it refuses is then reported as not followed. Any other error is left as it
 * is - a caller's own, an abort's reason - as is one that refuses the property.
 */
export function markRefusedBeforeSend(error: unknown): void {
  if (
    readUnknownMember(error, NON_RETRYABLE_HTTP_ADAPTER_ERROR_FLAG) !== true
  ) {
    return;
  }

  try {
    // Configurable, as the other attempt tags are, so the client can take it off.
    defineHiddenValue(error as object, REFUSED_BEFORE_SEND_KEY, true, true);
  } catch {
    // A frozen error: reported as any refusal is, the hop counted as followed.
  }
}

/**
 * Define `tags` on `target` as own, non-enumerable data properties: read back by name
 * (`readUnknownMember`), but left out of `JSON.stringify`, `Object.keys` and spreads.
 * Throws as `Object.defineProperty` does on a frozen or sealed target.
 */
export function defineHiddenTags(
  target: object,
  tags: Record<PropertyKey, unknown>,
): void {
  // `Reflect.ownKeys`, not `Object.entries`: the header-carrying tags are symbols.
  for (const key of Reflect.ownKeys(tags)) {
    defineHiddenValue(target, key, tags[key], true);
  }
}

/**
 * Tag an abort that ends a request once its response is in - while the body is read, or
 * from the final upload callback before it is - with that response, matching what
 * NodeAdapter attaches to its response-stream aborts. Shared by FetchAdapter, XHRAdapter
 * and MockAdapter. The client decides what the abort meant; this only makes the evidence
 * survive the throw.
 *
 * No `effectiveRequestHeaders` is tagged: neither `fetch` nor `XMLHttpRequest` exposes
 * the headers that went out on the wire, and echoing the request's own back would claim a
 * proof neither has.
 */
export function markResponseStreamAbort(
  error: unknown,
  status: number,
  headers: Record<string, string | string[]>,
): Error {
  // Per the Fetch Standard the rejection is the abort reason verbatim, so
  // returning it untagged sends the client down its early cancellation path and
  // drops the response headers, Set-Cookie included.
  //
  // Always a fresh object, never the reason itself: a signal hands the same
  // reason to every consumer, so two requests sharing one controller would
  // overwrite each other's status and headers (and a frozen reason would throw).
  // `name` is copied because the client routes on it.
  const original = isErrorValue(error) ? error : undefined;
  const originalMessage =
    original === undefined ? undefined : readUnknownMember(original, 'message');
  const originalName =
    original === undefined ? undefined : readUnknownMember(original, 'name');
  const tagged = new Error(
    typeof originalMessage === 'string' ? originalMessage : 'Request aborted',
  );

  tagged.name = typeof originalName === 'string' ? originalName : 'AbortError';

  // Hidden, as NodeAdapter's tags are: the response headers carry its `Set-Cookie`, and a
  // serialized error must not.
  defineHiddenTags(tagged, {
    [RESPONSE_STREAM_ABORT_FLAG]: true,
    [STREAM_ABORT_STATUS_KEY]: status,
    [STREAM_ABORT_HEADERS_KEY]: headers,
    cause: error,
  });

  return tagged;
}
