import {
  isMalformedServerStatus,
  malformedStatusAnswer,
} from '../internal/status-code';
import {
  describeRefusedHeader,
  dropTransportFramedHeaders,
  materializeRequestHeaders,
  requestHeaderPairs,
} from '../internal/header-utils';
import { defineEntry, defineHiddenValue } from '../../internal/define-entry';
import { BodyBytes } from '../internal/body-bytes';
import {
  notifySendDispatch,
  readSendDispatchListener,
} from '../internal/send-dispatch';
import {
  isSignalAborted,
  isSignalAbortedQuietly,
  readAdapterRequestFields,
} from '../internal/request-fields';
import {
  connectRefusal,
  isAbortError,
  makeAbortError,
  markResponseStreamAbort,
  nonRetryableRefusal,
  nonRetryableAdapterErrorFrom,
  bodyAsSent,
  unsendableBrowserBodyRefusal,
} from '../internal/adapter-error';
import {
  extractFetchHeaders,
  derivedRedirectFields,
  findBrowserPage,
  isBrowserEnvironment,
  reportedRedirectTarget,
  resolveBrowserDispatchURL,
} from '../utils';
import {
  knownBodyByteLength,
  completeProgressEvent,
} from '../internal/progress';
import { isTLSCertificateError } from '../internal/tls-error-utils';
import {
  RESPONSE_TOO_LARGE,
  hasResponseBody,
  isAnsweredBodyOverLimit,
  isIdentityContentEncoding,
  tooLargeAnswer,
  streamErrorAnswer,
  declaredContentLength,
} from '../internal/response-limit';
import type {
  HTTPAdapter,
  AdapterRequest,
  AdapterResponse,
  AdapterType,
} from '../types';
import { markBuiltInNetworkAdapter } from '../internal/built-in-adapter';
// Shared error normalization preserves Error instances and wraps other thrown values.
// Non-Error values receive a "Non-error value thrown: <description>" message, with the
// original value retained on cause for consumers of the normalized error.
import { isErrorValue, toError as normalizeError } from '../../to-error';
// Members of a body or a thrown error read guarded, for the same reason adapter marker
// reads are.
import { readUnknownMember } from '../../internal/read-member';
import { callQuietly } from '../../internal/call-quietly';
import { adoptPromise } from '../../internal/adopt-promise';
import {
  readBinaryByteLength,
  isUint8ArrayValue,
  fixedUnsharedByteLength,
  isArrayBufferLike,
  plainBytesView,
  assertTypedArrayInBounds,
  typedArrayNameOf,
} from '../../internal/binary-view';
import { asciiLowercase, asciiUppercase } from '../../internal/ascii-text';
import {
  blockedPortMessage,
  bodyOnBodilessMethodMessage,
  fetchBlockedPort,
  fetchRefusedHeader,
  fetchRefusedHeaderMessage,
  forbiddenMethodMessage,
  isBodilessMethod,
  isForbiddenBrowserMethod,
  hasAuthorizationHeader,
} from '../internal/transport-refusal';
import { RESPONSE_DECODE_ERROR_KEY } from '../consts';
import { isHighSurrogate } from '../../internal/surrogates';
import { isBunRuntime } from '../../internal/is-bun-runtime';
import { parseURL, urlParserText } from '../../domain-utils/helpers';
import { compareResponseURL } from '../internal/response-url';

export class FetchAdapter implements HTTPAdapter {
  constructor() {
    // Its class's `send`, as defined, so the client hands it the request body uncopied
    // while that is the `send` called (see `isBuiltInNetworkSend`).
    markBuiltInNetworkAdapter(this, DEFINED_SEND);
  }

  public getType(): AdapterType {
    return 'fetch';
  }

  public async send(request: AdapterRequest): Promise<AdapterResponse> {
    // `HTTPClient`'s, when it built this request: told as the request is handed on, so a
    // redirect hop ended before then counts as not followed (see `listenForSendDispatch`).
    const sendDispatchListener = readSendDispatchListener(request);
    // `maxResponseBytes` is the most a buffered body may hold, as `fetch` decodes it.
    const {
      guardedUploadProgress,
      guardedDownloadProgress,
      body,
      signal,
      headers,
      method,
      maxResponseBytes,
      requestURL,
    } = readAdapterRequestFields(request);
    // A relative URL is resolved as `fetch` resolves it, against the document's base URL
    // or the worker's `location`; one that does not resolve, is not http(s), or carries
    // credentials without the request's own `Authorization` is refused as the
    // non-retryable `adapter_error` it is (see `resolveBrowserDispatchURL`). Unresolved,
    // `fetch` would throw an invalid URL error retried as a network failure to no end. The
    // URL sent, and what a `Location` resolves against.
    const dispatch = resolveBrowserDispatchURL(
      requestURL,
      'FetchAdapter',
      hasAuthorizationHeader(headers),
    );

    if (dispatch instanceof Error) {
      throw dispatch;
    }
    const { dispatchedURL } = dispatch;
    // The URL as resolved, the request's credentials still on it, which redirect reports
    // are read against: sent without them beside the request's own `Authorization`, a
    // `Location` that repeats them is still told for the request's own, and not reported.
    const reportingURL = dispatch.resolvedURL;

    // A port the Fetch Standard blocks is refused by Node's and every browser's `fetch`
    // on every attempt - a browser's as an opaque `TypeError`, retried as a network
    // failure with nothing sent - and sent by Bun's: refused here, on every runtime, as
    // part of the URL, before the body, the method and the headers are checked and
    // before anything is reported.
    const blockedPort = fetchBlockedPort(dispatchedURL);
    if (blockedPort !== undefined) {
      throw nonRetryableRefusal(
        TypeError,
        blockedPortMessage('FetchAdapter', blockedPort),
      );
    }

    const dispatched = parseURL(dispatchedURL);

    // Bun's `fetch` drops the empty segments a path starts with - `//a//b` goes out as
    // `/a//b` - so the server would be asked for another resource than the one written.
    // Refused there; Node's and browsers' `fetch` send the path as written.
    if (isBunRuntime && dispatched.pathname.startsWith('//')) {
      throw nonRetryableRefusal(
        Error,
        "[FetchAdapter] Bun's fetch would send a path that starts with // without its leading empty segments. Use NodeAdapter for it.",
      );
    }

    // `fetch` sends a plain object as `[object Object]` and a number as its text, and on
    // Node fails a `ReadableStream` on every attempt as a network error: refused, as every
    // adapter refuses a body it does not send. A React Native form is one its `fetch`
    // sends (see `unsendableBrowserBodyRefusal`).
    const bodyRefusal = unsendableBrowserBodyRefusal('FetchAdapter', body);
    if (bodyRefusal !== undefined) {
      throw bodyRefusal;
    }

    // Refused by name, before the method, in the order NodeAdapter refuses its own; and
    // here, on every runtime, before the 0% upload event, rather than left to the runtime:
    // Node's `fetch` refuses one only once it dispatches, and Bun's sends it (see
    // `fetchRefusedHeader`).
    const refusedHeader = fetchRefusedHeader(headers);
    if (refusedHeader !== undefined) {
      throw nonRetryableRefusal(
        TypeError,
        fetchRefusedHeaderMessage('FetchAdapter', refusedHeader),
      );
    }

    // The Fetch Standard forbids these, but Bun's `fetch` sends a `CONNECT` or `TRACE`, so
    // they are refused here, on every runtime, rather than left to it - a `CONNECT` as
    // every adapter refuses one.
    if (isForbiddenBrowserMethod(method)) {
      if (asciiUppercase(method) === 'CONNECT') {
        throw connectRefusal('FetchAdapter');
      }
      throw nonRetryableRefusal(
        Error,
        forbiddenMethodMessage('FetchAdapter', method),
      );
    }

    dropTransportFramedHeaders(headers, body);

    // `fetch` refuses a GET or HEAD with any body that is not `null`, an empty string
    // included, on every attempt - a `TypeError` with no code, which would be retried as a
    // network failure to no end. The probe below is built without the body, so it is
    // checked here. `HTTPClient` refuses one before this, and hands a JSON body that
    // serializes to nothing over as `null`.
    if (isBodilessMethod(method) && body !== null && body !== undefined) {
      throw nonRetryableRefusal(
        Error,
        bodyOnBodilessMethodMessage('fetch', method),
      );
    }

    // Checked before it is sent, so a request fetch refuses to build fails once as the
    // non-retryable `adapter_error` it is, rather than as a network error retried to no
    // end. Built without the body or signal, which `fetch` below takes, so nothing is
    // consumed. A header value or method `fetch` refuses is caught here too, rather than
    // coming back from `fetch` as its `TypeError` and retried the same way.
    //
    // Only where it can be: a runtime with `Request` - a test setup that polyfills only
    // `fetch` has none. There the headers are still checked, by `Headers` where it exists,
    // so a value it refuses is not retried either.
    //
    // Refused in its own words, and without the runtime's error: that quotes what it
    // refused - Bun a header value, Node a URL with its query - and a carrier's message
    // and `cause` reach logs.
    //
    // The headers are materialized once, here, and kept for `fetch` below.
    let fetchHeaders: HeadersInit;
    try {
      fetchHeaders = materializeFetchHeaders(headers);
      if (typeof Request !== 'function' && typeof Headers === 'function') {
        new Headers(fetchHeaders);
      }
    } catch {
      throw refusedRequestBuild(headers);
    }

    if (typeof Request === 'function') {
      let builtMethod: string;
      try {
        builtMethod = new Request(dispatchedURL, {
          method,
          headers: fetchHeaders,
          redirect: 'manual',
        }).method;
      } catch {
        throw refusedRequestBuild(headers);
      }

      // A runtime that rewrites the method - Bun's fetch reads one it does not know as
      // `GET` - would send a different request than the caller's, and report its answer
      // as a success: a state-changing custom verb landing on a GET handler. Refused.
      // Compared exactly: a standard method is already uppercase (see
      // `readAdapterMethod`), and any other is case-sensitive - a `fetch` that
      // uppercases `purge` sends a different method, which a server may route apart.
      // NodeAdapter is named only for a method it sends as given: Node's `http`
      // uppercases every method, so a `purge` would go out as `PURGE` there too.
      if (builtMethod !== method) {
        const uppercased = asciiUppercase(method);
        throw nonRetryableRefusal(
          Error,
          uppercased === method
            ? `[FetchAdapter] This runtime's fetch would send the ${method} request as ${builtMethod}. Use NodeAdapter for it.`
            : `[FetchAdapter] This runtime's fetch would send the ${method} request as ${builtMethod}. NodeAdapter would send it as ${uppercased}: only Node's fetch sends a method in the case given.`,
        );
      }
    }

    // Read through the guarded accessor before anything is dispatched, as the other
    // adapters read it: `fetch` reads the signal's internal state, not the getter, so a
    // signal whose `aborted` throws would otherwise go out unrefused. The failure paths
    // below read it quietly.
    const wasAbortedAtDispatch = isSignalAborted(signal);

    // Fire 0% upload progress - once every refusal above has passed, so a request refused
    // before anything is sent, an aborted one included, reports no upload start. Two
    // refusals only `fetch` itself makes, once called, come after it and so report the
    // start: a signal that is not an `AbortSignal`, and undici's refusal at dispatch.
    if (!wasAbortedAtDispatch) {
      guardedUploadProgress?.({ loaded: 0, total: 0, progress: 0 });
    }

    // Aborted before it is sent - already, or by a cancel from that callback: not
    // dispatched, as the other adapters dispatch none, and rejected as the runtime's
    // `fetch` rejects it, with the signal's reason. A `fetch` that would send it anyway
    // (a polyfill or test double that ignores an aborted signal) is never called, so no
    // request goes out and no upload end is reported for it. Read quietly after the
    // callback, as every read after the guarded one above is.
    if (wasAbortedAtDispatch || isSignalAbortedQuietly(signal)) {
      throw abortReasonOf(signal);
    }

    // A form as `fetch` is handed it, a new one with each file under the name it is sent
    // by (see `formAsSent`): `fetch` would send a name with a path in it. Built last, once
    // every refusal and abort check above has passed and the 0% callback has run, so a
    // file's own getters are not read for a request refused or cancelled, and an entry
    // that callback added is named too.
    let sentBody: unknown;
    try {
      sentBody = bodyAsSent(body);
    } catch (error) {
      // A cancel a file's getter made before it threw is still the cancel.
      if (isSignalAbortedQuietly(signal)) {
        throw abortReasonOf(signal);
      }
      throw error;
    }

    // Again once it is built: a file's getter may have cancelled the request.
    if (isSignalAbortedQuietly(signal)) {
      throw abortReasonOf(signal);
    }

    // The body's size as it is handed to `fetch`, for the upload's 100% below: read now,
    // as `fetch` takes the bytes, since a buffer the caller transfers or resizes while the
    // request is in flight would report its later size. Only when upload progress was
    // asked for: nothing else reads it.
    const uploadByteLength = guardedUploadProgress
      ? knownBodyByteLength(body)
      : undefined;

    let response: Response;

    try {
      notifySendDispatch(sendDispatchListener, true);
      response = await fetch(dispatchedURL, {
        method,
        headers: fetchHeaders,
        body: sentBody as BodyInit | null,
        signal: signal ?? null,
        redirect: 'manual',
      });
    } catch (error) {
      // Re-throw AbortErrors and any error thrown when the signal is already
      // aborted. When abort(string) is called, fetch rejects with the string
      // itself (not an AbortError), so checking signal.aborted covers that case.
      // A refusal - of the request at dispatch, or of its signal - is told first,
      // whatever ends the send: a cancel that lands as the runtime refuses it still sent
      // none of it. The signal's own reason is never one: `fetch` rejects a cancel with
      // that reason as given, and a caller's may be an error some other request was
      // refused with. Nor is an `AbortError`, whatever it carries: it is a cancel. The
      // signal and the error's name are each read once here, for every question.
      const normalizedError = normalizeError(error);
      const isAbortedAtRejection = isSignalAbortedQuietly(signal);
      const errorName = isErrorValue(error)
        ? readUnknownMember(error, 'name')
        : undefined;
      const isAbortErrorAtRejection = errorName === 'AbortError';
      const isRefusalCandidate =
        !isAbortErrorAtRejection &&
        !(
          isAbortedAtRejection && readUnknownMember(signal, 'reason') === error
        );
      const isDispatchRefused =
        isRefusalCandidate && isFetchDispatchRefusal(normalizedError);
      const isSignalRefused =
        isRefusalCandidate &&
        !isDispatchRefused &&
        isSignalRefusal(normalizedError, errorName, dispatchedURL, signal);
      if (isDispatchRefused || isSignalRefused) {
        notifySendDispatch(sendDispatchListener, false);
      }

      if (isAbortErrorAtRejection || isAbortedAtRejection) {
        throw error; // preserve cancellation / timeout classification
      }

      // A request Node's undici refuses at dispatch rather than at `new Request` - a header
      // or a port it refuses that `fetchRefusedHeader` and `fetchBlockedPort` above do not
      // know of - is refused the same way on every attempt, so it fails once as the
      // non-retryable `adapter_error` it is, as the `new Request` refusals above do,
      // rather than as a network error retried to no end with nothing sent. Told by
      // undici's error code, not by header name, so one a later Node refuses is caught.
      // Named by undici's reason, on `cause`: its own message is `fetch failed`, which
      // reads as a network failure.
      if (isDispatchRefused) {
        const reason = readUnknownMember(
          readUnknownMember(normalizedError, 'cause'),
          'message',
        );
        throw nonRetryableAdapterErrorFrom(
          normalizedError,
          typeof reason === 'string' && reason !== ''
            ? `FetchAdapter request refused: ${reason}`
            : undefined,
        );
      }

      // A signal that is not this runtime's own AbortSignal - from a polyfill or jsdom's
      // `AbortController`, which `fetch` cannot read - is refused the same way too. Asked
      // only of what `fetch` threw, so a stubbed `fetch` that takes one still gets it, and
      // a network failure with one stays a network failure.
      if (isSignalRefused) {
        throw nonRetryableAdapterErrorFrom(
          new TypeError(
            "FetchAdapter request could not be sent: this runtime's fetch refused its signal, which is not a native AbortSignal",
          ),
        );
      }

      // TLS certificate failures → 495, matching NodeAdapter. A rejected
      // certificate fails identically every time, and `status: 0` is retryable.
      // Server runtimes only: Bun puts the OpenSSL code on the error and Node
      // hangs it off `cause`, while a browser reports an opaque `TypeError`.
      if (isTLSCertificateError(normalizedError)) {
        return {
          status: 495,
          isTransportError: true,
          isRetryable: false,
          headers: {},
          body: null,
          errorCause: normalizedError,
        };
      }

      return {
        status: 0,
        isTransportError: true,
        headers: {},
        body: null,
        errorCause: normalizedError,
      };
    }

    // The server answered, so the upload ended: reported as 100% on every answered path,
    // fetch having no real per-chunk progress.
    const reportUploadEnded = (): void => {
      guardedUploadProgress?.(completeProgressEvent(uploadByteLength));
    };
    // A body that will not be read is let go of: a polyfill's Node `Readable` would
    // otherwise hold its socket until the server closed it.
    const letGoOfBody = (): void => {
      cancelBodyQuietly(readUnknownMember(response, 'body'));
    };

    // Each read once and guarded, as a polyfill's or test double's response may carry any
    // getter. One that throws fails the same way on every attempt, so it is refused as
    // non-retryable rather than repeating a request the server answered, and its body let go.
    const refuseUnreadable = (error: unknown): never => {
      letGoOfBody();
      reportUploadEnded();

      // A cancellation stays a cancellation, as on the body read below.
      if (isAbortError(error) || isSignalAbortedQuietly(signal)) {
        throw isAbortError(error) ? error : makeAbortError();
      }

      throw nonRetryableAdapterErrorFrom(error);
    };

    let responseType: unknown;

    try {
      responseType = response.type;
    } catch (error) {
      refuseUnreadable(error);
    }

    const isOpaqueRedirect = responseType === 'opaqueredirect';

    // Browser-only: `redirect: 'manual'` in a browser context yields an opaque
    // redirect response (status 0, no accessible Location header) due to CORS
    // security constraints. In server runtimes (Bun, Node) `redirect: 'manual'`
    // returns the real 3xx with a Location header, so this branch is never hit
    // there — the real status falls through to the normal return path below and
    // HTTPClient's redirect loop handles it as usual.
    if (isOpaqueRedirect) {
      // Even though the client will classify this as redirect_disabled, the
      // browser completed the fetch operation. Emit terminal progress so the
      // browser adapters match the server/mock adapters' completion semantics.
      reportUploadEnded();

      // Not for a request that callback cancelled, which reports no completion, as a
      // cancelled download never does: the client sorts the redirect from the cancel.
      if (!isSignalAbortedQuietly(signal)) {
        guardedDownloadProgress?.(completeProgressEvent(0));
      }

      return {
        status: 0,
        wasRedirectDetected: true,
        headers: {},
        body: null,
      };
    }

    // A `fetch` that followed a redirect itself, ignoring `redirect: 'manual'` - an
    // XHR-based polyfill's, React Native's - answers with the page it led to: told by a
    // native response's `redirected`, or, on a polyfill's response with none, by its
    // `url` (see `followedRedirectURL`). Reported as XHRAdapter reports a
    // browser-followed redirect, `status: 0` with the final URL, which the client
    // refuses: answered as the requested URL, the other page's `Set-Cookie` would be
    // stored for it, and `followRedirects: false` bypassed. Told before the status and
    // headers are read, which are the other page's: one that cannot be read does not
    // lose the redirect.
    const followedURL = followedRedirectURL(response, dispatchedURL);
    if (followedURL !== undefined) {
      letGoOfBody();
      reportUploadEnded();

      // No body is handed over for it, so its download ends at `0` bytes, as the opaque
      // redirect's and XHRAdapter's followed redirect's do. Not for a request the upload
      // callback cancelled, which reports no completion: answered all the same, as the
      // opaque redirect is, so the client keeps the target the cancelled response reports.
      if (!isSignalAbortedQuietly(signal)) {
        guardedDownloadProgress?.(completeProgressEvent(0));
      }

      const detectedRedirectURL =
        followedURL === ''
          ? undefined
          : reportedRedirectTarget(followedURL, reportingURL);

      return {
        status: 0,
        wasRedirectDetected: true,
        ...(detectedRedirectURL !== undefined ? { detectedRedirectURL } : {}),
        headers: {},
        body: null,
      };
    }

    let status = 0;
    let responseHeadersForBody: Record<string, string | string[]> = {};

    try {
      status = response.status;
    } catch (error) {
      refuseUnreadable(error);
    }

    // A status no server may send, which a runtime's `fetch` may hand on (Bun's passes
    // `099` as `99` and `000` as `0`, where Node's refuses the response): answered as one a
    // runtime could not read at all is (see `malformedStatusAnswer`), its body let go. Not
    // a browser's opaque response, whose `0` hides the real status.
    if (isMalformedServerStatus(status) && responseType !== 'opaque') {
      letGoOfBody();
      reportUploadEnded();

      // A cancellation stays a cancellation, as on the reads above.
      if (isSignalAbortedQuietly(signal)) {
        throw makeAbortError();
      }

      return malformedStatusAnswer(status);
    }

    // Read once the status is known to be one a server may send, so a malformed status is
    // answered as one whatever its headers are.
    try {
      responseHeadersForBody = extractFetchHeaders(response.headers);
    } catch (error) {
      refuseUnreadable(error);
    }

    // A polyfill's response that says neither whether it followed a redirect nor which URL
    // answered may be the page a redirect led to, which `followedRedirectURL` cannot tell:
    // its `Set-Cookie` is not handed over, so the client stores none of it for the
    // requested URL. The rest of the answer is.
    if (isAnswerOriginUnknown(response)) {
      delete responseHeadersForBody['set-cookie'];
    }

    // The upload's 100% here; the download's once the body has been read and passed the
    // limit, below.
    reportUploadEnded();

    // A cancel from that callback ends the request as a cancel over the answer, as the
    // body read below ends one, and as NodeAdapter ends it: a bodiless answer has no read
    // to stop, and would otherwise resolve as though it had not been cancelled.
    // The body is let go of, as on every abort once the headers are in.
    if (isSignalAbortedQuietly(signal)) {
      letGoOfBody();
      throw markResponseStreamAbort(
        makeAbortError(),
        status,
        responseHeadersForBody,
      );
    }

    let rawBody: Uint8Array | null | typeof RESPONSE_TOO_LARGE;

    try {
      rawBody = await readResponseBody(
        method,
        response,
        { status, headers: responseHeadersForBody, type: responseType },
        maxResponseBytes,
        signal,
      );
    } catch (error) {
      // Headers already arrived, so the status is real and the body transfer is
      // what failed. Resolve with isStreamError rather than throwing, which would
      // land on the client's generic network path as a retryable status 0.
      //
      // An abort is re-thrown so a cancellation stays a cancellation, but
      // `signal` is the composite attempt signal — this adapter cannot tell a
      // per-attempt timeout from a caller cancel. So the response metadata rides
      // out with the error, the way NodeAdapter tags its aborts, and the client
      // sorts it: cancel stays cancelled, a post-header timeout becomes a
      // terminal stream error with the real status.
      if (isAbortError(error) || isSignalAbortedQuietly(signal)) {
        throw markResponseStreamAbort(error, status, responseHeadersForBody);
      }

      // Redirect detection is reported the same way as on the success path: the
      // headers arrived, so a 3xx here still knows where it was pointing, and a
      // truncated body must not lose the target an intact one would report.
      //
      // The body is only collected here, never written out, so there is no local write to
      // fail: what reaches here is a failed transfer or a chunk `readBodyWithin` refused.
      return streamErrorAnswer(
        reportingURL,
        status,
        responseHeadersForBody,
        'stream_response_error',
        isRuntimeDecodeFailure(error, responseHeadersForBody)
          ? decodeFailure(error)
          : normalizeError(error),
      );
    }

    // A body over the limit fails as a stream error with the real status, as a body that
    // failed in transit does just above: the server answered, and what failed is taking
    // delivery. No terminal progress, for the reason a failed read reports none.
    if (rawBody === RESPONSE_TOO_LARGE) {
      return tooLargeAnswer(
        reportingURL,
        status,
        responseHeadersForBody,
        maxResponseBytes,
      );
    }

    guardedDownloadProgress?.(completeProgressEvent(rawBody?.length ?? 0));

    return {
      status,
      // Server/runtime manual redirects reach this path as real 3xx responses.
      // Browser opaque redirects returned above never reach this branch.
      ...derivedRedirectFields(reportingURL, status, responseHeadersForBody),
      headers: responseHeadersForBody,
      body: rawBody,
    };
  }
}

/**
 * `send` as the class defined it, read once when the module loads: read from the
 * prototype as each adapter is constructed, a wrapper installed there first - by
 * instrumentation, say - would be taken for the class's own and handed the request's
 * bytes uncopied, free to change what a retry or a replay sends.
 */
const DEFINED_SEND: unknown = Reflect.get(FetchAdapter.prototype, 'send');

/** How many empty chunks a body read takes between the waits that let timers run. */
const EMPTY_CHUNKS_PER_YIELD = 64;

/** What `readBodyWithin`'s `take` answers when the timers are due a turn. */
const YIELD_DUE: unique symbol = Symbol('yield due');

/** What a body read waiting on its next chunk is answered with by an abort. */
const ABORTED_READ = Symbol('aborted read');

/** What a body read waiting on its next chunk is answered with once its deadline passes. */
const DEADLINE_PASSED = Symbol('deadline passed');

/**
 * The response body's bytes, `null` for a response that carries none, or
 * {@link RESPONSE_TOO_LARGE} once the body passes `maxResponseBytes`.
 *
 * A `body` that is a web stream or async-iterable is read chunk by chunk, each chunk
 * copied as it arrives, so a source that refills one buffer cannot change the body, and,
 * with a limit, one over it is cancelled - the rest neither downloaded nor held - rather
 * than buffered whole by `arrayBuffer()` and refused afterwards. Any other (a test
 * double, an XHR-based polyfill) is read whole through `arrayBuffer()`, and checked after
 * where there is a limit.
 */
async function readResponseBody(
  method: string,
  response: Response,
  answered: {
    status: number;
    headers: Record<string, string | string[]>;
    type: unknown;
  },
  maxResponseBytes: number,
  signal: AbortSignal | undefined,
): Promise<Uint8Array | null | typeof RESPONSE_TOO_LARGE> {
  // `body`, and its `getReader` and `Symbol.asyncIterator`, each read once and guarded, as
  // a polyfill's or test double's response may carry any getter: one that throws reads as
  // absent. `arrayBuffer()` is the read of last resort; a failure there fails the send.
  const body = readUnknownMember(response, 'body');

  if (!hasResponseBody(method, answered.status)) {
    // Native `fetch` hands over no body here, but a polyfill's Node `Readable` would hold
    // its socket until the server closed it.
    cancelBodyQuietly(body);
    return null;
  }

  // A body a `fetch` wrapper has already read from - part of it, its reader let go - fails
  // as `arrayBuffer()` fails it, rather than delivering what is left of it as the whole.
  // What is left is let go of, so its connection does not stay open. Only as `bodyUsed`
  // shows it: a Node `Readable`'s own `readableDidRead` stays set after a wrapper that
  // peeked at its start puts those bytes back with `unshift()`, so it cannot tell a
  // stream missing bytes from a whole one. A `Readable` that has already ended - read to
  // its end, by a wrapper or by an earlier send of the same response - is caught by its
  // `readableEnded`, which a peek put back never sets.
  if (
    readUnknownMember(response, 'bodyUsed') === true ||
    readUnknownMember(body, 'readableEnded') === true
  ) {
    cancelBodyQuietly(body);
    throw new TypeError('FetchAdapter response body has already been read');
  }

  // Read through a reader only where the body is a web stream. A polyfilled `fetch`
  // (node-fetch, cross-fetch) hands over a Node `Readable`, which has no `getReader`, and
  // a test double may hand over anything: those that are not async-iterable either are
  // read whole and checked after. Each member read once, here, and used below.
  const getReader = readUnknownMember(body, 'getReader');
  const iterate =
    typeof getReader === 'function'
      ? undefined
      : readUnknownMember(body, Symbol.asyncIterator);
  const isStreamed =
    typeof getReader === 'function' || typeof iterate === 'function';

  // Refused before reading when the body says up front it is over the limit - only where
  // its `Content-Length` counts what `fetch` hands over, which is the decoded body: so
  // not when a coding is applied, nor when one may be hidden. A browser exposes
  // `Content-Encoding` on a cross-origin (`cors`) response only when the server lists it
  // in `Access-Control-Expose-Headers`, so in a browser its absence proves nothing, on
  // any response type: a `fetch` wrapper that rebuilds a decoded `cors` response as a
  // `new Response` reports it as `default`, and a service worker that forwards one hands
  // the page a `basic` response, each with the encoded `Content-Length` kept and the
  // coding hidden. Nor does its absence prove anything on a `cors` response elsewhere, or
  // from an XHR-based polyfill (whatwg-fetch), which reads its headers through XHR -
  // hidden the same way - while reporting `type` as `default`, and which hands over no
  // stream. Those are measured by the bytes read.
  const contentEncoding = answered.headers['content-encoding'];
  const isIdentityEncoded =
    contentEncoding === undefined
      ? isStreamed && answered.type !== 'cors' && !isBrowserEnvironmentQuietly()
      : isIdentityContentEncoding(contentEncoding);
  // Nor where a polyfill's Node `Readable` decodes its bytes as text - a wrapper's
  // `setEncoding('utf16le')`, say - which this read encodes as UTF-8, a count of its own:
  // that body is measured by the bytes read. So is one in object mode, which may yield
  // text a wrapper decoded with no `readableEncoding` set.
  const textEncoding =
    typeof iterate === 'function'
      ? readUnknownMember(body, 'readableEncoding')
      : undefined;
  const isObjectMode =
    typeof iterate === 'function' &&
    readUnknownMember(body, 'readableObjectMode') === true;
  const declaredLength =
    isIdentityEncoded &&
    !isObjectMode &&
    (textEncoding === undefined || textEncoding === null)
      ? declaredContentLength(answered.headers)
      : undefined;

  // A polyfill's own guards, for its Node `Readable` (see `polyfillBodyGuards`): its
  // `size` held to the declared length as well, under the same rule the read applies -
  // the tighter of it and the client's limit decides, and its error with it.
  const guards =
    typeof getReader !== 'function' && typeof iterate === 'function'
      ? polyfillBodyGuards(response)
      : {};

  if (declaredLength !== undefined) {
    const isPolyfillSizeTighter =
      guards.maxBytes !== undefined && guards.maxBytes < maxResponseBytes;
    const limit = isPolyfillSizeTighter
      ? (guards.maxBytes as number)
      : maxResponseBytes;

    if (declaredLength > limit) {
      cancelBodyQuietly(body);
      if (isPolyfillSizeTighter) {
        throw polyfillSizeError(limit);
      }
      return RESPONSE_TOO_LARGE;
    }
  }

  if (typeof getReader !== 'function') {
    // A Node `Readable` is async-iterable: read it a chunk at a time as well, so a body
    // over the limit is neither read whole first nor left holding its socket, and each
    // chunk is copied as it is read. Iterated through the method read above, not read
    // again by `for await`. The body guards a polyfill is configured with, which its own
    // `arrayBuffer()` would enforce, are enforced here as it reads (see
    // `polyfillBodyGuards`).
    if (typeof iterate === 'function') {
      const iterable: AsyncIterable<unknown> = {
        [Symbol.asyncIterator]: () =>
          Reflect.apply(iterate, body, []) as AsyncIterator<unknown>,
      };
      // Text taken as well, as its UTF-8 bytes: a `Readable` given an encoding yields
      // strings, which node-fetch 3's own `arrayBuffer()` joins and encodes as UTF-8.
      return await readBodyWithin(
        iterable,
        maxResponseBytes,
        () => {
          cancelBodyQuietly(body);
        },
        true,
        signal,
        guards,
      );
    }

    return await readWholeBody(response, body, maxResponseBytes, signal);
  }

  // Read a chunk at a time even when `Content-Length` says the body is within the
  // limit: the header is only a value, and `arrayBuffer()` would hold whatever the
  // body turns out to be before it could be measured. A chunked body can carry one
  // that does not frame it, and a cross-origin (`cors`) response hides the
  // `Transfer-Encoding` that would say so.
  // A `getReader` that throws fails the read, and the body is let go of, as on every
  // other failure of the read.
  let reader: ReadableStreamDefaultReader<unknown>;
  try {
    reader = Reflect.apply(
      getReader,
      body,
      [],
    ) as ReadableStreamDefaultReader<unknown>;
  } catch (error) {
    cancelBodyQuietly(body);
    throw error;
  }

  // Cancelled, not awaited: the cancel settles once the stream has let go, and the
  // answer here does not depend on when that is. The reader's lock is released on every
  // exit, as `arrayBuffer()` leaves the stream unlocked.
  try {
    return await readBodyWithin(
      readerChunks(reader),
      maxResponseBytes,
      () => {
        cancelBodyQuietly(reader);
      },
      false,
      signal,
    );
  } finally {
    releaseReaderQuietly(reader);
  }
}

/** Releases a reader's lock, a reader without `releaseLock`, or one that throws, aside. */
function releaseReaderQuietly(reader: unknown): void {
  try {
    const releaseLock = readUnknownMember(reader, 'releaseLock');
    if (typeof releaseLock === 'function') {
      Reflect.apply(releaseLock, reader, []);
    }
  } catch {
    // Nothing to release.
  }
}

/**
 * The body through `arrayBuffer()`, or {@link RESPONSE_TOO_LARGE} where it holds more than
 * `maxResponseBytes`, with `body` (as already read) let go of on an abort.
 * That reaches a polyfill's Node `Readable`, which `arrayBuffer()` does not lock. A web
 * stream it has locked refuses the cancel: native `fetch` ends that read through its own
 * signal, and the read of a polyfill that does not heed it is waited on no longer.
 */
async function readWholeBody(
  response: Response,
  body: unknown,
  maxResponseBytes: number,
  signal: AbortSignal | undefined,
): Promise<Uint8Array | typeof RESPONSE_TOO_LARGE> {
  // Ends the wait on `arrayBuffer()`, as the chunked read ends its wait on a chunk: a read
  // the abort's cancel does not end - a locked stream refuses it, and a polyfill need not
  // heed the signal - is waited on no longer. Past one task, so a read the abort or the
  // cancel does end rejects with its own error (the signal's reason, as native `fetch`
  // rejects with it) rather than this one's.
  let wakeOnAbort: (() => void) | undefined;
  let wakeTimer: ReturnType<typeof setTimeout> | undefined;
  // Let go of once, whichever path gets there first: a `cancel()` that aborts the request
  // would otherwise reach the abort's own let-go too, and a signal may refuse to remove it.
  let isReleased = false;
  const release = (): void => {
    if (!isReleased) {
      isReleased = true;
      cancelBodyQuietly(body);
    }
  };
  const stopWatching = letGoOnAbort(signal, () => {
    release();
    wakeOnAbort?.();
  });

  try {
    // An abort a signal reports only when asked - one that sends no event - lets go of
    // the body here, as one that does lets go of it through its listener.
    if (isSignalAbortedQuietly(signal)) {
      release();
      throw makeAbortError();
    }

    // A body whose read fails is let go of, as the chunked read lets go of one: a
    // polyfill's producer or connection would otherwise run on after the request settled.
    // Adopted, and handed both outcomes, so a read left behind by an abort that later
    // rejects is observed.
    const read = await new Promise<{ value: unknown } | typeof ABORTED_READ>(
      (resolve, reject) => {
        const fail = (error: unknown): void => {
          release();
          // The read's own error, whatever it is, as awaiting it would throw.
          // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
          reject(error);
        };
        wakeOnAbort = () => {
          wakeTimer = setTimeout(() => {
            resolve(ABORTED_READ);
          }, 0);
        };
        let reading: Promise<ArrayBuffer>;
        try {
          reading = response.arrayBuffer();
        } catch (error) {
          fail(error);
          return;
        }
        adoptPromise(reading).then(resolve, fail);
      },
    ).finally(() => {
      wakeOnAbort = undefined;
      clearTimeout(wakeTimer);
    });

    // A cancel can end the read as if finished; what it read is not the whole body.
    if (read === ABORTED_READ || isSignalAbortedQuietly(signal)) {
      release();
      throw makeAbortError();
    }

    // A read that handed over something unusable, or more than the limit, is let go of,
    // as a failed one is: a polyfill may resolve before its producer has finished.
    let bytes: Uint8Array | typeof RESPONSE_TOO_LARGE;
    try {
      bytes = wholeBodyBytes(read.value, maxResponseBytes);
    } catch (error) {
      release();
      throw error;
    }
    if (bytes === RESPONSE_TOO_LARGE) {
      release();
    }
    return bytes;
  } finally {
    stopWatching();
  }
}

/**
 * The bytes `arrayBuffer()` resolved to, checked and copied as {@link readWholeBody}
 * returns them, or {@link RESPONSE_TOO_LARGE}. Throws a `TypeError` for anything that is
 * no buffer or view of one, or a view past the end of a buffer that shrank.
 */
function wholeBodyBytes(
  buffer: unknown,
  maxResponseBytes: number,
): Uint8Array | typeof RESPONSE_TOO_LARGE {
  // A polyfill may hand over a buffer that can change size, which a view would track,
  // or shared memory another thread writes: measured once, refused before anything is
  // copied where it is over the limit, and otherwise copied to the bytes measured, as
  // XHRAdapter copies one, so the bytes checked against the limit are the bytes returned.
  // A view in place of a buffer - a Node `Buffer`, say - is read by its bytes, whatever
  // its element size, and always copied: its buffer may be a pool others' bytes share.
  const isView = ArrayBuffer.isView(buffer);
  if (
    !isView &&
    (typeof buffer !== 'object' ||
      buffer === null ||
      !isArrayBufferLike(buffer))
  ) {
    throw new TypeError(
      'Response arrayBuffer() resolved to neither an ArrayBuffer nor a view of one',
    );
  }

  // A typed array past the end of a resizable buffer that shrank would read as empty: it
  // throws instead, as a `DataView`'s own getters do for one.
  if (isView && typedArrayNameOf(buffer) !== undefined) {
    assertTypedArrayInBounds(buffer);
  }

  const bytes = isView
    ? plainBytesView(buffer)
    : new Uint8Array(buffer as ArrayBufferLike);
  const measured = bytes.length;
  if (measured > maxResponseBytes) {
    return RESPONSE_TOO_LARGE;
  }

  return isView || fixedUnsharedByteLength(bytes.buffer) === null
    ? bytes.slice(0, measured)
    : bytes;
}

/**
 * A web stream reader's chunks, as an async iterable: each step the reader's own `read()`
 * result. Not an async generator, whose `yield` awaits its value, so a chunk that is a
 * promise would be taken as what it resolves to - or a pending one stall the read -
 * rather than refused as the chunk it is, as `arrayBuffer()` refuses it. No `return()`:
 * the body is let go through the reader's `cancel`.
 */
function readerChunks(
  reader: ReadableStreamDefaultReader<unknown>,
): AsyncIterable<unknown> {
  return {
    [Symbol.asyncIterator]: () => ({
      next: () => reader.read() as Promise<IteratorResult<unknown>>,
    }),
  };
}

/**
 * Runs `letGo` on an abort, at once if the signal has aborted already, until the returned
 * function is called. For a body being read: a polyfill's stream need not heed the signal,
 * and would otherwise hold its socket with a read stalled, or go on being read after the
 * request had ended. A signal that cannot be listened on, or refuses the removal, is
 * ignored: `once` bounds the listener to one call.
 */
function letGoOnAbort(
  signal: AbortSignal | undefined,
  letGo: () => void,
): () => void {
  if (isSignalAbortedQuietly(signal)) {
    letGo();
    return () => {};
  }

  try {
    signal?.addEventListener('abort', letGo, { once: true });
  } catch {
    // Nothing to remove, and nothing more to do for that signal.
  }

  return () => {
    try {
      signal?.removeEventListener('abort', letGo);
    } catch {
      // The listener stays.
    }
  };
}

/**
 * A body read a chunk at a time - a web stream's, through its reader, or a polyfilled
 * `fetch`'s async-iterable Node `Readable` - counted as it comes, and let go through
 * `cancel` the moment it passes the limit: counted before the chunk is kept, so a body
 * over the limit is never held whole.
 *
 * Each chunk must be a `Uint8Array`, from any realm, told and measured by its internal
 * slot rather than by the `byteLength` it reports - or, where `isTextChunkAccepted`, a
 * string, taken as its UTF-8 bytes. Anything else is refused with the `TypeError` the
 * Fetch standard's `arrayBuffer()` rejects with for the same stream, and the body let go:
 * an `ArrayBuffer` or `DataView` chunk would be counted but joined as zeros, and one with
 * no `byteLength` would turn the count to `NaN`, which no limit is under.
 */
async function readBodyWithin(
  source: AsyncIterable<unknown>,
  maxResponseBytes: number,
  cancel: () => void,
  isTextChunkAccepted: boolean,
  signal: AbortSignal | undefined,
  guards: PolyfillBodyGuards = {},
): Promise<Uint8Array | typeof RESPONSE_TOO_LARGE> {
  // The tighter of the client's limit and a polyfill's own `size` decides, counted on the
  // bytes kept - text as its UTF-8, a pair split across chunks once - so how the body is
  // chunked never changes which one fails it. Past the polyfill's, the read fails as the
  // polyfill's own read fails it, not as `response_too_large`.
  const isPolyfillSizeTighter =
    guards.maxBytes !== undefined && guards.maxBytes < maxResponseBytes;
  const limit = isPolyfillSizeTighter
    ? (guards.maxBytes as number)
    : maxResponseBytes;
  const tooLarge = (): typeof RESPONSE_TOO_LARGE => {
    if (isPolyfillSizeTighter) {
      throw polyfillSizeError(limit);
    }
    return RESPONSE_TOO_LARGE;
  };
  // A polyfill's body `timeout`, from the start of the read: checked on every step,
  // whether or not it was waited on, and ending a wait still pending when it passes. On
  // the monotonic clock, so a system clock change does not move it.
  const deadline =
    guards.timeoutMS === undefined
      ? undefined
      : performance.now() + guards.timeoutMS;
  const isPastDeadline = (): boolean =>
    deadline !== undefined && performance.now() >= deadline;
  // Kept as read, a small chunk copied (see `BodyBytes`).
  const body = new BodyBytes(limit);
  let loadedBytes = 0;
  let emptyChunks = 0;
  let encoder: TextEncoder | undefined;
  // A string chunk's last UTF-16 unit, held for the next chunk when it is the first half
  // of a surrogate pair, so a pair split across two is encoded as the one character it is,
  // as the text joined and then encoded would be. One left with nothing after it to pair
  // with is encoded alone, as U+FFFD.
  let heldUnit = '';
  const encodeText = (text: string): Uint8Array =>
    (encoder ??= new TextEncoder()).encode(text);

  /**
   * Counts and keeps one chunk: `RESPONSE_TOO_LARGE` once the body passes the limit, the
   * body let go, or `YIELD_DUE` when the timers are to be let run before the next one.
   * Synchronous, so a chunk with bytes costs no wait of its own.
   */
  const take = (
    chunk: unknown,
  ): typeof RESPONSE_TOO_LARGE | typeof YIELD_DUE | undefined => {
    const byteLength = isUint8ArrayValue(chunk)
      ? readBinaryByteLength(chunk)
      : null;

    if (byteLength === null) {
      throw new TypeError(
        'FetchAdapter response body yielded a chunk that is not a Uint8Array',
      );
    }

    // No bytes to count or keep, and no limit they could reach: a stream that keeps
    // answering with them from microtasks alone would otherwise starve every timer, the
    // attempt timeout's included. `setTimeout`, as this adapter also runs in browsers -
    // once every so many of them, counted over the whole body so bytes between them do
    // not put the wait off, as a browser holds a timer set from a timer's callback to at
    // least 4 ms past a few levels, which a wait after each one would add up. Chunks
    // with bytes need none: the limit, where there is one, bounds them, and ones that
    // all come from microtasks are a body already in memory, whose read is work as
    // parsing it would be. A wait on every so many of a real download's
    // would hold it on a timer a hidden tab throttles to a second or more.
    if (byteLength === 0) {
      // A chunk over a detached buffer, or past the end of a shrunk resizable one, also
      // reads as empty: it throws instead, as the runtime's `arrayBuffer()` does,
      // rather than leave the body short and delivered as a success.
      assertTypedArrayInBounds(chunk as Uint8Array);
      emptyChunks += 1;

      return emptyChunks % EMPTY_CHUNKS_PER_YIELD === 0 ? YIELD_DUE : undefined;
    }

    loadedBytes += byteLength;

    if (loadedBytes > limit) {
      letGo();
      return tooLarge();
    }

    body.append(chunk as Uint8Array, byteLength);
    return undefined;
  };

  // The body is let go of on an abort, not only when a chunk next arrives: a polyfill's
  // stream need not heed the signal, and would otherwise hold its socket with a read
  // stalled, or go on being read and kept after the request had ended.
  let didLetGo = false;
  const letGo = (): void => {
    if (!didLetGo) {
      didLetGo = true;
      cancel();
    }
  };
  const throwIfAborted = (): void => {
    if (isSignalAbortedQuietly(signal)) {
      letGo();
      throw makeAbortError();
    }
  };

  throwIfAborted();

  // Ends the wait on the chunk being read, so a read the body has stalled on - its
  // `cancel` missing, or not ending the read - is waited on no longer, and the iterator
  // is asked to `return()`. One per wait, dropped once it is over, so a long body holds
  // nothing per chunk it has read.
  let wakeOnAbort: (() => void) | undefined;
  let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  const stopWatching = letGoOnAbort(signal, () => {
    letGo();
    wakeOnAbort?.();
  });
  // Driven by hand rather than by `for await`, which leaving early waits on the iterator's
  // `return()`: a polyfill's iterator may never settle it, and the answer here - past the
  // limit, aborted, a chunk refused - does not depend on when it lets go. Called, not
  // awaited, its rejection observed, as `cancel` is.
  let iterator: AsyncIterator<unknown> | undefined;
  // Set once the iterator has ended itself - done, or a `next()` that failed - so it is
  // not asked to `return()`, as `for await` does not ask one.
  let isIteratorEnded = false;

  try {
    // In the `try`, so an iterator that cannot be had still lets the signal go.
    iterator = source[Symbol.asyncIterator]();

    for (;;) {
      let value: unknown;
      let settled:
        { value: unknown } | typeof ABORTED_READ | typeof DEADLINE_PASSED;

      // An abort while no chunk was awaited - during a wait for timers - finds none to
      // end.
      throwIfAborted();

      try {
        // The wake set before `next()` is called, so an abort from within it ends the wait
        // too. Adopted, and handed both outcomes, so a `next()` left behind by an abort
        // that later rejects is observed; one that throws rejects the wait.
        const readingIterator = iterator;
        settled = await new Promise<
          { value: unknown } | typeof ABORTED_READ | typeof DEADLINE_PASSED
        >((resolve, reject) => {
          wakeOnAbort = () => resolve(ABORTED_READ);
          if (deadline !== undefined) {
            deadlineTimer = setTimeout(
              () => resolve(DEADLINE_PASSED),
              Math.max(0, deadline - performance.now()),
            );
          }
          adoptPromise(readingIterator.next()).then(resolve, reject);
        });
      } catch (error) {
        isIteratorEnded = true;
        throw error;
      } finally {
        wakeOnAbort = undefined;
        clearTimeout(deadlineTimer);
      }

      // Left waiting: the iterator is asked to `return()` below.
      if (settled === ABORTED_READ) {
        throw makeAbortError();
      }

      // Left waiting, or answered past it - a chunk or the end already there when asked
      // for does not outrun it.
      if (settled === DEADLINE_PASSED || isPastDeadline()) {
        throw new Error(
          `FetchAdapter response body timeout (over ${guards.timeoutMS}ms)`,
        );
      }

      try {
        const step = settled.value;

        // Any object, a callable one included, as `for await` takes.
        if (
          step === null ||
          (typeof step !== 'object' && typeof step !== 'function')
        ) {
          throw new TypeError(
            'FetchAdapter response body iterator answered with a non-object',
          );
        }

        const result = step as IteratorResult<unknown>;

        // Read as `for await` reads it: any truthy `done` ends the body.
        if (result.done) {
          isIteratorEnded = true;
          break;
        }

        value = result.value;
      } catch (error) {
        isIteratorEnded = true;
        throw error;
      }

      throwIfAborted();

      if (isTextChunkAccepted && typeof value === 'string') {
        // Refused before it is joined or encoded when it has more UTF-16 units than the
        // limit has bytes left: UTF-8 takes at least a byte for each, so it is over the
        // limit whatever it encodes to, and a large one is not encoded only to be refused.
        if (heldUnit.length + value.length > limit - loadedBytes) {
          letGo();
          return tooLarge();
        }

        let text = heldUnit + value;
        heldUnit = '';

        if (isHighSurrogate(text.charCodeAt(text.length - 1))) {
          heldUnit = text.slice(-1);
          text = text.slice(0, -1);

          // Text all held for the chunk after: no empty chunk, which counts toward a
          // yield. One that arrived empty still counts, held unit or not.
          if (text === '' && value !== '') {
            continue;
          }
        }

        // Measured as UTF-8 before it is encoded, as the units alone cannot tell: up to
        // three bytes each, so text that fits by its units may still be past the limit,
        // and is not encoded only to be refused.
        if (isAnsweredBodyOverLimit(text, limit - loadedBytes)) {
          letGo();
          return tooLarge();
        }

        value = encodeText(text);
      } else if (
        heldUnit !== '' &&
        // An empty chunk of bytes leaves the half held, as an empty text chunk does: it
        // ends no pair. It still counts toward a yield, below.
        !(isUint8ArrayValue(value) && readBinaryByteLength(value) === 0)
      ) {
        // Never empty, as U+FFFD, so it never asks for the yield.
        const held = encodeText(heldUnit);
        heldUnit = '';

        if (take(held) === RESPONSE_TOO_LARGE) {
          return RESPONSE_TOO_LARGE;
        }
      }

      const outcome = take(value);

      if (outcome === RESPONSE_TOO_LARGE) {
        return RESPONSE_TOO_LARGE;
      }

      if (outcome === YIELD_DUE) {
        // Woken by an abort as a read is, so a cancel is not held until the timer runs,
        // which a background tab can delay by a second or more. The check at the top of
        // the loop then ends the read.
        try {
          await new Promise<void>((resolve) => {
            const id = setTimeout(resolve, 0);
            wakeOnAbort = () => {
              clearTimeout(id);
              resolve();
            };
          });
        } finally {
          wakeOnAbort = undefined;
        }
      }
    }

    if (heldUnit !== '' && take(encodeText(heldUnit)) === RESPONSE_TOO_LARGE) {
      return RESPONSE_TOO_LARGE;
    }

    // A cancel can end the stream as if finished; what it read is not the whole body.
    throwIfAborted();

    return body.bytes();
  } catch (error) {
    // Every failure lets the body go - an iterator that failed or answered with what is
    // no step included - so a polyfill's stream does not hold its socket.
    letGo();
    throw error;
  } finally {
    if (iterator !== undefined && !isIteratorEnded) {
      endIteratorQuietly(iterator);
    }

    stopWatching();
  }
}

/** Asks an iterator left early to `return()`, without waiting on it or minding a refusal. */
function endIteratorQuietly(iterator: AsyncIterator<unknown>): void {
  callQuietly(readUnknownMember(iterator, 'return'), iterator);
}

/**
 * What the runtime's `fetch` rejects with for an aborted `signal`: its reason, read
 * guarded, or an `AbortError` for a signal that holds none.
 */
function abortReasonOf(signal: AbortSignal | undefined): unknown {
  const reason = readUnknownMember(signal, 'reason');
  return reason === undefined ? makeAbortError() : reason;
}

/** The read's failure past a polyfill's own `size`, as node-fetch's own read fails it. */
function polyfillSizeError(limit: number): Error {
  return new Error(`FetchAdapter response body over its size limit: ${limit}`);
}

/** A polyfill's own body guards, as `readBodyWithin` enforces them. */
interface PolyfillBodyGuards {
  /** The most bytes of body. */
  maxBytes?: number;
  /** The most milliseconds the read may take from its start. */
  timeoutMS?: number;
}

/**
 * The body guards a polyfilled `fetch`'s response carries, which its own `arrayBuffer()`
 * would enforce: node-fetch's `size` (v2 and v3) and body `timeout` (v2), each a positive
 * number when the caller set one and `0` or absent when not. Read guarded, so a getter
 * that throws reads as none.
 */
function polyfillBodyGuards(response: Response): PolyfillBodyGuards {
  const guard = (key: string): number | undefined => {
    const value = readUnknownMember(response, key);
    return typeof value === 'number' && value > 0 ? value : undefined;
  };
  const maxBytes = guard('size');
  const timeoutMS = guard('timeout');
  return {
    ...(maxBytes !== undefined ? { maxBytes } : {}),
    ...(timeoutMS !== undefined ? { timeoutMS } : {}),
  };
}

/**
 * Let go of a body that will not be read, ignoring one that refuses: a web stream, or the
 * reader it is locked to, is cancelled, and a polyfilled `fetch`'s Node `Readable` - which
 * has no `cancel` - is destroyed, so its socket is not held with the body unread.
 */
function cancelBodyQuietly(body: unknown): void {
  if (!body) {
    return;
  }

  // The body is being discarded: a locked or already-cancelled stream, or a cancel that
  // throws or rejects, has nothing to add (see `callQuietly`).
  const cancel = readUnknownMember(body, 'cancel');

  if (typeof cancel === 'function') {
    callQuietly(cancel, body);
    return;
  }

  callQuietly(readUnknownMember(body, 'destroy'), body);
}

/**
 * The request headers as `fetch` takes them, each value read once: a fresh record, or a
 * `Headers` when a name repeats and the runtime has one. Never the caller's own object,
 * which the build check and `fetch` would each read again - a getter could answer one
 * and send the other.
 */
function materializeFetchHeaders(
  headers: Record<string, string | string[]>,
): HeadersInit {
  // A runtime with no `Headers` (a test setup that polyfills only `fetch`) gets a record
  // holding each name once, in any case, under its first spelling: values that repeat
  // joined with `, `, the one field a `Headers` would send them as, and `Cookie` joined
  // by the same rule - as NodeAdapter sends them.
  if (typeof Headers !== 'function') {
    return materializeRequestHeaders(headers);
  }

  // The `Cookie` field built by NodeAdapter's rule (see `requestHeaderPairs`), so whether
  // it is sent, and how, does not turn on how the other headers are given. Every choice
  // below is made from these pairs alone.
  const pairs = requestHeaderPairs(headers);

  // A record holds each name once, so a name that repeats - an array value of more than
  // one item - takes a `Headers`, which sends every value under it.
  const record: Record<string, string> = {};
  for (const [name, value] of pairs) {
    if (Object.hasOwn(record, name)) {
      const materialized = new Headers();
      for (const [pairName, pairValue] of pairs) {
        materialized.append(pairName, pairValue);
      }

      return materialized;
    }

    defineEntry(record, name, value);
  }

  return record;
}

/**
 * The URL a response says `fetch` followed a redirect to, `''` for one it followed to a URL
 * it does not name, or `undefined` for one it did not follow. A native `Response`'s
 * `redirected`, a boolean, decides: its `url` can differ from the one dispatched with no
 * redirect followed - a browser's upgrade to `https:`, a service worker's answer from
 * another URL - except, outside a browser or with no page, a `url` on another origin,
 * which neither explains. A polyfill's response, which carries no `redirected`, is told by its `url`
 * as XHRAdapter tells a browser-followed redirect (see `compareResponseURL`): another URL,
 * the fragment aside, except a browser's own upgrade to `https:`. A relative `url` is read
 * against the URL dispatched, and one that does not resolve names no URL the answer can be
 * held to, so it is a redirect to a URL it does not name, as XHRAdapter reads a
 * `responseURL` that does not parse. Each read guarded, as a polyfill's response may carry
 * any getter.
 */
function followedRedirectURL(
  response: Response,
  dispatchedURL: string,
): string | undefined {
  // A `url` the URL parser reads as empty - blank with whitespace - names no URL, as an
  // empty one does: it would resolve to the URL dispatched.
  const rawURL = readUnknownMember(response, 'url');
  const url =
    typeof rawURL === 'string' && urlParserText(rawURL) !== ''
      ? rawURL
      : undefined;
  const parsed = url !== undefined ? resolvedOrNull(url, dispatchedURL) : null;
  const redirected = readUnknownMember(response, 'redirected');

  if (redirected === true) {
    return parsed?.href ?? '';
  }

  // Outside a browser there is no service worker to answer from another URL, nor a
  // browser upgrade to `https:`: a `url` on another origin is a redirect a wrapper
  // followed - whether it said it followed none or said nothing - and the answer is that
  // origin's, its `Set-Cookie` too, not the requested URL's. Told by the same check that
  // lets a cookie jar be used (see `isBrowserEnvironment`), so a runtime that shims a
  // `location` but stores cookies in a jar is held to it too; and with no page at all.
  // The origins compared first, so a same-origin answer never probes the globals; and a
  // probe that throws - a shimmed global's getter - is read as no browser, the reading
  // that refuses the other origin's answer.
  if (
    parsed !== null &&
    parsed.origin !== resolvedOrNull(dispatchedURL, dispatchedURL)?.origin &&
    (!isBrowserEnvironmentQuietly() || findBrowserPage() === undefined)
  ) {
    return parsed.href;
  }

  if (redirected === false) {
    return undefined;
  }

  if (url === undefined) {
    return undefined;
  }

  if (parsed === null) {
    return '';
  }

  return compareResponseURL(parsed.href, dispatchedURL).kind === 'redirected'
    ? parsed.href
    : undefined;
}

/**
 * Whether `response` gives no way to tell which URL answered it: no boolean `redirected`,
 * as a native `Response` has, and no `url` - one the URL parser reads as empty, blank
 * with whitespace, names none, as it resolves to the URL dispatched. Each read guarded,
 * as in {@link followedRedirectURL}.
 */
function isAnswerOriginUnknown(response: Response): boolean {
  const url = readUnknownMember(response, 'url');

  return (
    typeof readUnknownMember(response, 'redirected') !== 'boolean' &&
    (typeof url !== 'string' || urlParserText(url) === '')
  );
}

/** {@link isBrowserEnvironment}, or `false` where probing the globals throws. */
function isBrowserEnvironmentQuietly(): boolean {
  try {
    return isBrowserEnvironment();
  } catch {
    return false;
  }
}

/** `url` resolved against `base`, or `null` where it does not resolve. */
function resolvedOrNull(url: string, base: string): URL | null {
  try {
    return parseURL(url, base);
  } catch {
    return null;
  }
}

/**
 * The non-retryable refusal of a request the runtime will not build, naming what it refused
 * by kind: the first header `Headers` will not take - its name, never its value - or else
 * the URL or method.
 */
function refusedRequestBuild(
  headers: Record<string, string | string[]>,
): Error {
  return nonRetryableAdapterErrorFrom(
    new TypeError(
      `FetchAdapter request could not be built: the runtime refused ${describeFetchRefusal(headers)}`,
    ),
  );
}

function describeFetchRefusal(
  headers: Record<string, string | string[]>,
): string {
  if (typeof Headers !== 'function') {
    return 'its URL, method or headers';
  }

  for (const [name, value] of requestHeaderPairs(headers)) {
    try {
      new Headers().append(name, value);
    } catch {
      return describeRefusedHeader(
        name,
        isHeaderNameAccepted(name) ? 'value' : 'name',
      );
    }
  }

  return 'its URL or method';
}

/** Whether `Headers` takes `name` with a plain value: if so, it was the value it refused. */
function isHeaderNameAccepted(name: string): boolean {
  try {
    new Headers().append(name, 'x');
    return true;
  } catch {
    return false;
  }
}

/**
 * Whether `error`, named `errorName` as it was read once, is `fetch` refusing `signal`:
 * a `TypeError` naming `AbortSignal` whose diagnostic this runtime's `Request` gives too
 * when handed the same signal - the validation `fetch` runs. Compared past any
 * `Failed to construct 'Request': ` style prefix, since that names the caller rather
 * than the refusal (Bun's and browsers' `fetch` name `fetch` there). A failure whose words
 * differ - a URL that quotes `AbortSignal`, a getter that throws while the probe reads it
 * - is no refusal, so a refusal this cannot tell stays the retryable network failure it
 * would otherwise be. The name is read as given, not by class, so a `TypeError` from
 * another realm is one too.
 */
function isSignalRefusal(
  error: Error,
  errorName: unknown,
  url: string,
  signal: AbortSignal | undefined,
): boolean {
  const message = readUnknownMember(error, 'message');

  if (
    signal === undefined ||
    errorName !== 'TypeError' ||
    typeof message !== 'string' ||
    !refusalDiagnostic(message).includes('AbortSignal')
  ) {
    return false;
  }

  try {
    new Request(url, { signal });
    return false;
  } catch (probeError) {
    const probeMessage = readUnknownMember(probeError, 'message');
    return (
      typeof probeMessage === 'string' &&
      refusalDiagnostic(probeMessage) === refusalDiagnostic(message)
    );
  }
}

/**
 * A refusal's words past the `<caller>: ` prefix a runtime puts before them, if any, with
 * the signal it quotes (Node's `Expected signal ("…") to be …`) left out, since that shows
 * the signal's fields as they read at the time, and a cancel between `fetch` rejecting and
 * the probe changes them.
 */
function refusalDiagnostic(message: string): string {
  const prefixEnd = message.indexOf(': ');
  const words = prefixEnd === -1 ? message : message.slice(prefixEnd + 2);
  const quoteStart = words.indexOf('("');
  const quoteEnd = words.lastIndexOf('")');
  return quoteStart === -1 || quoteEnd < quoteStart
    ? words
    : `${words.slice(0, quoteStart)}()${words.slice(quoteEnd + 2)}`;
}

/**
 * Whether `fetch` failed because the runtime refused to dispatch the request at all:
 * undici's invalid-argument and not-supported refusals, and the Fetch standard's blocked
 * ports - the backstop for a header or port a later Node refuses that the up-front
 * refusals (`fetchRefusedHeader`, `fetchBlockedPort`) do not know of. Read
 * off the `cause` Node hangs them on, guardedly; a browser's opaque `TypeError` is none.
 */
function isFetchDispatchRefusal(error: Error): boolean {
  const cause = readUnknownMember(error, 'cause');
  const code = readUnknownMember(cause, 'code');
  const message = readUnknownMember(cause, 'message');

  return (
    code === 'UND_ERR_INVALID_ARG' ||
    code === 'UND_ERR_NOT_SUPPORTED' ||
    (typeof message === 'string' && asciiLowercase(message) === 'bad port')
  );
}

/** The error codes a server runtime's `fetch` gives a body that failed to decode. */
const BUN_DECODE_ERROR_CODES = [
  'ZlibError',
  'BrotliDecompressionError',
  'ZstdDecompressionError',
];
/** Node's (undici's): its cause is the decoder's own error, coded by zlib, brotli or zstd. */
const NODE_DECODE_ERROR_CODE = /^(?:Z_|ERR__ERROR_|ZSTD_error_)/;

/**
 * Whether `error`, from reading a body whose `Content-Encoding` is not identity, is the
 * runtime's decoding failure rather than a failed transfer: in a server runtime `fetch`
 * decodes the body itself, and says so by the error's code (Bun) or its cause's (Node).
 * A browser's says nothing of why, so its failure is a transfer's.
 */
function isRuntimeDecodeFailure(
  error: unknown,
  headers: Record<string, string | string[]>,
): boolean {
  const encoding = headers['content-encoding'];
  if (encoding === undefined || isIdentityContentEncoding(encoding)) {
    return false;
  }

  const code = readUnknownMember(error, 'code');
  if (typeof code === 'string' && BUN_DECODE_ERROR_CODES.includes(code)) {
    return true;
  }

  const causeCode = readUnknownMember(
    readUnknownMember(error, 'cause'),
    'code',
  );
  return (
    typeof causeCode === 'string' && NODE_DECODE_ERROR_CODE.test(causeCode)
  );
}

/**
 * The runtime's decoding failure, reported as one (see `RESPONSE_DECODE_ERROR_KEY`): an
 * error of this adapter's own carries the tag, its message the runtime's and its cause the
 * runtime's error, which is not changed.
 */
function decodeFailure(error: unknown): Error {
  const reported = new Error(normalizeError(error).message, { cause: error });
  defineHiddenValue(reported, RESPONSE_DECODE_ERROR_KEY, true);
  return reported;
}
