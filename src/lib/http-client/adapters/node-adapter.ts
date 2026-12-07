import {
  framingRefusedHeaderMessage,
  hasAuthorizationHeader,
  hasURLCredentials,
  urlCredentialsMessage,
} from '../internal/transport-refusal';
import {
  invalidServerStatusError,
  isMalformedServerStatus,
} from '../internal/status-code';
import {
  asciiLowercase,
  asciiUppercase,
  isBlankText,
  trimHTTPWhitespace,
} from '../../internal/ascii-text';
import {
  arrayBufferKindOf,
  fixedUnsharedByteLength,
  plainBytesView,
  readBinaryByteLength,
  readTypedArrayByteOffset,
  readViewBuffer,
} from '../../internal/binary-view';
import { describeValue } from '../../internal/describe-value';
import {
  defineHiddenTags,
  makeAbortError,
  connectRefusal,
  markNonRetryableAdapterError,
  nonRetryableAdapterErrorFrom,
  unsendableBodyError,
} from '../internal/adapter-error';
import { BodyBytes } from '../internal/body-bytes';
import { isPlainRecord } from '../internal/plain-record';
import { byteProgressEvent, completeProgressEvent } from '../internal/progress';
import {
  isSignalAborted,
  isSignalAbortedQuietly,
  readAdapterRequestFields,
} from '../internal/request-fields';
import type { AdapterRequestFields } from '../internal/request-fields';
import { adoptResult, UnreadableReturn } from '../../internal/adopt-promise';
import { noop, observeRejection } from '../../internal/promise-reactions';
import { addAbortListener } from 'node:events';
import * as http from 'node:http';
import * as https from 'node:https';
import * as tls from 'node:tls';
import { urlToHttpOptions } from 'node:url';
import { types } from 'node:util';
import type {
  HTTPAdapter,
  AdapterRequest,
  AdapterResponse,
  AdapterProgressEvent,
  AdapterType,
  WritableLike,
  StreamResponseCancel,
} from '../types';
import {
  EFFECTIVE_REQUEST_HEADERS_KEY,
  NON_RETRYABLE_HTTP_ADAPTER_ERROR_FLAG,
  NON_RETRYABLE_HTTP_CLIENT_CALLBACK_ERROR_FLAG,
  REQUEST_BODY_SETTLED_KEY,
  RESPONSE_STREAM_ABORT_FLAG,
  STREAM_ABORT_HEADERS_KEY,
  STREAM_ABORT_STATUS_KEY,
  STREAM_FACTORY_CANCEL_KEY,
  STREAM_FACTORY_ERROR_FLAG,
  STRAY_205_DRAIN_WINDOWS,
  UPLOAD_SOURCE_STALL_GRACE_MS,
  UPLOAD_STALL_GRACE_MS,
} from '../consts';
import {
  generateMultipartBoundary,
  serializeMultipartFormData,
  prepareMultipartFormData,
  type PreparedMultipart,
} from '../internal/multipart';
import { writeRequestBodyChunked } from '../internal/request-body-writer';
import type { RequestBodyWritable } from '../internal/request-body-writable';
import { markBuiltInNetworkAdapter } from '../internal/built-in-adapter';
import {
  notifySendDispatch,
  readSendDispatchListener,
} from '../internal/send-dispatch';
import {
  notifyUploadSourceWait,
  readUploadSourceWaitListener,
} from '../internal/upload-source-wait';
import { isClientOwnedBody } from '../internal/client-owned-body';
import {
  notifyStreamFailureSettled,
  readStreamFailureSettledListener,
} from '../internal/stream-failure-settled';
import {
  copyArrayValue,
  isArrayLengthRefusal,
  MAX_COPIED_ARRAY_LENGTH,
  readArrayLength,
} from '../../internal/array-copy';
import { readCopiedIndex } from '../../internal/array-indices';
import { isFormData } from '../internal/form-entries';
import {
  assertKnownFields,
  assertOptionsObject,
  fieldNames,
} from '../../internal/known-fields';
import { defaultAcceptEncoding } from '../internal/accept-encoding';
import {
  createResponseBodySource,
  isDecodeFailure,
  type ResponseBodySource,
} from '../internal/response-decoding';
import {
  declaredContentLength,
  hasResponseBody,
  makeResponseTooLargeError,
} from '../internal/response-limit';
import { isTLSCertificateError } from '../internal/tls-error-utils';
import {
  copyHeaderRecord,
  deleteHeader,
  describeRefusedHeader,
  headerListTokens,
  isBodilessContentLengthSent,
  lowerCaseHeaderName,
  materializeRequestHeaders,
} from '../internal/header-utils';
import {
  decodeWireLocation,
  derivedRedirectFields,
  isCrossOrigin,
  firstNonEmptyValue,
  isRequestBodyBytes,
  mergeObservedHeaders,
} from '../utils';
import { defineEntry, defineHiddenValue } from '../../internal/define-entry';
// Shared error normalization preserves Error instances and wraps other thrown values.
// Non-Error values receive a "Non-error value thrown: <description>" message, with the
// original value retained on cause for consumers of the normalized error.
import { toError as normalizeError, describeError } from '../../to-error';
import { reportCallbackError } from '../../safe-handle-callback';
import { guardAbortListeners } from '../../internal/guarded-abort-signal';
import { reportToHost } from '../../internal/report-to-host';
import { readUnknownMember } from '../../internal/read-member';
import { parseURL } from '../../domain-utils/helpers';

// The pending-error absorber, in one place, because the shape of it is easy to misread.
//
// **What it is.** A writable handed to `streamResponse` belongs to the caller. A failed
// write destroys it and emits `'error'` on a later tick - for a real `fs.WriteStream`, a
// whole poll phase later, after its `fs.close(fd)` - by which time the request has settled
// and `cleanup` has taken its own listeners off. An `'error'` with no listener is an
// uncaught exception that ends the process, so one listener stays behind to catch it.
//
// **One per writable, not one per request.** `streamResponse` may hand the same sink to a
// dozen concurrent requests; a listener each is the `MaxListenersExceededWarning` this
// exists to avoid. Keyed through {@link pendingWritableErrorAbsorbers}, attached with `on`
// rather than `once` so it keeps covering siblings after the first error.
//
// **It is not a guarantee, it is a bound.** Nothing can establish that a stream will never
// emit again - the OS does not offer that, and a caller's sink may emit an hour from now.
// So this does not wait for certainty. It waits for the first of: the error arriving
// ({@link PendingWritableErrorEntry.absorb}, released a turn later so siblings are still
// covered), `'close'` (released at once), {@link PENDING_WRITABLE_ERROR_WINDOW_MS} with
// neither, or {@link MAX_PENDING_WRITABLE_ERROR_LIFETIME_MS} since it attached.
//
// **It does not live forever.** That last bound is the one that makes the statement true:
// every request relying on the absorber restarts the window, and a caller streaming
// steadily into `process.stdout` or a pooled sink would otherwise restart it forever. The
// ceiling is per absorber, not per writable and not per process - a request settling after
// it attaches a *fresh* absorber with a fresh ceiling - so continuous traffic does keep a
// listener on the sink continuously, while no single absorber stays on the caller's
// stream for longer than the ceiling.
//
// An error arriving past all of that is the caller's to handle, which is the ordinary
// contract for a stream they own. Documented for them under "Writing your own
// `WritableLike`" in `docs/http-client.md`; keep the two in step.

/**
 * How long a pending-error absorber may stay on a caller's writable.
 *
 * The absorber's own signals - the error arriving, or `'close'` - bound it for any stream
 * that eventually says something. This bounds it for one that does not: a writable handed
 * to `streamResponse` is the caller's, and `process.stdout` or a pooled sink neither errors
 * nor closes. Without a ceiling the absorber outlives the request by the life of the
 * process, taking over the caller's own later errors: absorbed so they never surface as
 * the unhandled `'error'` the caller's own handling would see, and reported on the host
 * channel long after the request they no longer belong to.
 *
 * A second is far past the poll-phase delay this exists to cover - `fs.WriteStream` closes
 * its descriptor asynchronously and emits after it - and far short of forever.
 */
const PENDING_WRITABLE_ERROR_WINDOW_MS = 1000;

/**
 * The longest an absorber may stay attached however many requests keep asking for it.
 *
 * {@link PENDING_WRITABLE_ERROR_WINDOW_MS} is per *request*, and it has to be: one absorber
 * covers every request sharing the writable, so a request that settles while it is already
 * attached needs a full window of its own - see {@link PendingWritableErrorEntry}. Restarted
 * without a ceiling, though, that is a deadline that never arrives: `cleanup` asks on every
 * settle of every request, so a caller streaming steadily into `process.stdout` or a pooled
 * sink - the very writables that never error and never close - pushes it out forever, and
 * the absorber stays for the life of the process, taking over the caller's own first
 * genuine error. That is the hazard the window exists for, reached by extension rather
 * than by never bounding it at all.
 *
 * Counted from when the absorber was attached, so it bounds one listener's whole life
 * rather than any one request's share of it. Five windows: enough that an ordinary burst of
 * concurrent requests each gets its full second, short enough that "forever" is still never
 * the answer.
 *
 * A cap on each absorber, not on how many a writable may see. A request arriving after the
 * cap has expired attaches a *fresh* one - it must, or it would settle with no `'error'`
 * listener at all - so a caller failing continuously into one long-lived sink does keep a
 * listener on it continuously. That is the same coverage a continuous stream of requests
 * gets anyway, and it is each absorber, not the listener coverage, that this bounds: no
 * single absorber stays on the writable for longer than this.
 */
const MAX_PENDING_WRITABLE_ERROR_LIFETIME_MS =
  PENDING_WRITABLE_ERROR_WINDOW_MS * 5;

/**
 * One writable's absorber, and the means to push its deadline out.
 *
 * `extend` is carried alongside the listener because the absorber is shared, while a
 * {@link PENDING_WRITABLE_ERROR_WINDOW_MS} backstop scheduled only by the request that
 * *attached* it would cover that request alone. A later request finding an absorber
 * already in place would inherit whatever was left of the first request's second - which
 * for a request settling at the end of that window is no window at all - and its own
 * `onWritableError` has just been taken off by `cleanup`, so the late `'error'` it covers
 * for would arrive with no listener at all. Every request that relies on the absorber
 * pushes the deadline out, up to {@link MAX_PENDING_WRITABLE_ERROR_LIFETIME_MS}.
 */
interface PendingWritableErrorEntry {
  readonly absorb: (error: Error) => void;
  /**
   * Push this absorber's deadline out, and say whether it survived.
   *
   * `false` means the absorber has spent its
   * {@link MAX_PENDING_WRITABLE_ERROR_LIFETIME_MS} and detached itself, so the caller is
   * covered by nothing and must attach one of its own. Returning it is what closes the
   * gap: were the extension unconditional, a request finding an expired absorber would
   * have it torn down on its behalf and return satisfied, while `cleanup` takes its own
   * `onWritableError` off a turn later - leaving the writable with no `'error'` listener
   * at all, which is the uncaught exception this whole mechanism exists to prevent.
   */
  readonly extend: () => boolean;
}

/**
 * Writable errors a request has already handed to its caller, so the absorber does not
 * report them a second time, kept per writable: a claim is answered only by the sink that
 * failed, so two sinks reusing one error object cannot silence each other.
 *
 * The absorber reports what it eats, because an error that reaches it after the request
 * settled has nowhere else to go. An error that *caused* the settle is different: it is
 * already on the response as `errorCause`, and reporting it on the global `'error'` channel
 * as well would double every ordinary streamed-download failure. The two listeners are
 * normally not attached at the same time, but nothing guarantees it, so the identity of the
 * emitted value is the check - the same shape as `NamedPipeSink.suppressedWriteErrors`.
 */
const deliveredWritableErrors = new WeakMap<object, WeakMap<object, object>>();

/**
 * Mark a writable error as already handed to its caller, so the absorber stays quiet
 * about it.
 *
 * Called from every route that settles a request with a writable failure, not only from
 * the `'error'` listener. Node hands the *same* error object to `write`'s callback and
 * then emits it as `'error'`, and by then `cleanup` has taken `onWritableError` off - so
 * claiming it in that listener alone would leave the absorber reporting every ordinary
 * streamed-download failure a second time, on the global channel, for an error the caller
 * already has as `errorCause`.
 *
 * A claim lasts a {@link PENDING_WRITABLE_ERROR_WINDOW_MS}, the window that emit arrives
 * in. A sink that fails only through a callback never emits it, and a claim kept past
 * that would silence the same object emitted for a later request - a sink reusing one
 * error object - though no caller received it then. Each claim holds a token of its own,
 * and its timer ends only that claim: an earlier request's timer leaves a later claim on
 * the same object its whole window. A claim is on `writable`, the sink that failed: only
 * its own `'error'` answers it, so another sink emitting the same object is reported.
 */
function claimWritableError(writable: WritableLike, error: unknown): void {
  try {
    if (typeof error === 'object' && error !== null) {
      const claims =
        deliveredWritableErrors.get(writable) ?? new WeakMap<object, object>();
      const claim = {};

      deliveredWritableErrors.set(writable, claims);
      claims.set(error, claim);
      setTimeout(() => {
        if (claims.get(error) === claim) {
          claims.delete(error);
        }
      }, PENDING_WRITABLE_ERROR_WINDOW_MS).unref?.();
    }
  } catch {
    // Not a usable `WeakMap` key. At worst this error is reported twice, which is the safe
    // direction of the two.
  }
}

/**
 * Report a writable `'error'` that reached one of this adapter's late listeners - the
 * pending-error absorber, or the permanent fan-out with no request registered behind it -
 * through the host error reporter, unless a request already handed it to its caller - a
 * request into this same `writable`.
 *
 * Both listeners exist to keep the event from being an uncaught exception, and both run
 * after the request that owned the writable has answered, so the error has nowhere else
 * to go. Absorbing it is the job; dropping it without a trace is not. Never throws: this
 * runs inside an `'error'` listener, where a throw is the uncaught exception being
 * prevented.
 */
function reportUnclaimedWritableError(
  writable: WritableLike,
  error: unknown,
): void {
  // Decided a turn later, not now. Whether this error has a home depends on listener
  // order, and that order is not this function's to control: one absorber covers
  // every request sharing a writable, so a sibling's absorber can already be attached
  // when a later request registers its own `onWritableError` - and `EventEmitter`
  // then runs the absorber first, before the listener that would have claimed the
  // error. Asking after the emit has finished lets every listener have its say, and
  // the answer is the same for the ordinary case where the claim came first.
  const reportIfUnclaimed = (): void => {
    let wasDelivered = false;

    try {
      wasDelivered =
        typeof error === 'object' &&
        error !== null &&
        deliveredWritableErrors.get(writable)?.delete(error) === true;
    } catch {
      // Unreadable as a key; treated as undelivered, so it is reported rather than
      // lost.
    }

    if (wasDelivered) {
      return;
    }

    try {
      const failure = normalizeError(
        error ??
          new Error(
            'A writable passed to streamResponse emitted an error after the request settled',
          ),
      );

      // Rendered for the console rung, as every other `reportToHost` call in this file is.
      reportToHost(failure, () => describeError(failure));
    } catch {
      // Nothing left to report with; the event is still absorbed either way.
    }
  };

  try {
    // Keep this turn referenced so Node cannot exit before reporting the error.
    setImmediate(reportIfUnclaimed);
  } catch {
    // No way to schedule it, so the question is answered now. Reporting an error the
    // caller also received is the safe direction; losing one silently is not.
    reportIfUnclaimed();
  }
}

/**
 * The absorber currently attached to a writable, if any.
 *
 * Module-level and keyed on the writable, because `streamResponse` may hand the same sink
 * to several concurrent requests: a per-request absorber would let a dozen simultaneous
 * write failures attach a dozen listeners inside one turn. See
 * `absorbPendingWritableError`.
 */
const pendingWritableErrorAbsorbers = new WeakMap<
  WritableLike,
  PendingWritableErrorEntry
>();

type StreamResponseBodyResult =
  | true
  | {
      code: 'stream_write_error' | 'stream_response_error';
      cause: Error;
    };

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

/**
 * PEM text, or its bytes: a `Buffer`, any other typed array, a `DataView`, or an
 * `ArrayBuffer` (shared or not), each handed to TLS as a `Buffer` of its own. A `Blob`,
 * a `Bun.file()` among them, is read by the caller first.
 */
export type TLSMaterial =
  string | ArrayBufferView | ArrayBuffer | SharedArrayBuffer;

export interface NodeAdapterConfig {
  /**
   * Unix domain socket path. When set, the HTTP connection routes through
   * the socket instead of TCP. The URL host in baseURL is ignored for routing
   * but is still used for the HTTP Host header — so a placeholder like
   * 'http://localhost' is required even when all traffic goes through the socket.
   *
   *   const client = new HTTPClient({
   *     adapter: new NodeAdapter({ socketPath: '/var/run/docker.sock' }),
   *     baseURL: 'http://localhost', // host ignored; only path matters
   *   });
   *
   * A redirect to another origin is refused, not followed over the socket or over TCP;
   * same-origin redirects keep the socket.
   */
  socketPath?: string;

  /**
   * Mutual TLS credentials. When set on an https: request, the adapter
   * presents the client certificate to the server. A server rejecting the
   * certificate is reported however the runtime reports it: some runtimes give a
   * certificate alert, classified as status 495 (not retried), and others only a
   * closed or reset connection, which is status 0 and retried as any transport
   * failure is. `mtls.ca` adds to `ca`.
   */
  mtls?: {
    cert: TLSMaterial;
    key: TLSMaterial;
    /** The passphrase an encrypted `key` is decrypted with. */
    passphrase?: string;
    ca?: TLSMaterial | TLSMaterial[];
  };

  /**
   * Trusted CA certificate(s) for verifying the server's TLS certificate.
   * Use this when connecting to internal services that use a private CA not
   * in the system trust store. Accepts PEM text or its bytes (see
   * {@link TLSMaterial}), or an array of them. Does not require a client
   * certificate — use `mtls` for that.
   */
  ca?: TLSMaterial | TLSMaterial[];

  /**
   * TLS server name (SNI) to send in the handshake and verify the server
   * certificate against. Required when dialing by IP address but the server
   * cert's SAN lists a DNS name — without this, TLS verification fails because
   * the IP does not match the DNS SAN.
   *
   * Typical pattern when using a service registry:
   *   baseURL: 'https://10.0.0.5:443'  ← IP from the registry (where bytes go)
   *   servername: 'billing.internal'   ← DNS name on the cert (TLS identity)
   *
   * The Host header defaults to the baseURL hostname (the IP). If the backend
   * routes by Host, also set defaultHeaders: { host: 'billing.internal' }.
   */
  servername?: string;

  /**
   * Certificate revocation list(s), used to reject a server certificate whose
   * serial has been revoked even though its chain and hostname still check out.
   * A revoked certificate fails the handshake with `CERT_REVOKED`.
   *
   * Accepts whatever your CA tooling produced. A PEM string holding SEVERAL
   * concatenated CRLs — the format Apache's `SSLCARevocationFile`, nginx's
   * `ssl_crl` and HAProxy's `crl-file` all expect, and what `openssl ca
   * -gencrl` output is usually assembled into — is split into the array Node
   * requires, as is each string or binary element of an array. Only PEM is
   * read: Node's `tls` does not read DER CRLs, so DER bytes - or a value with
   * no complete CRL block at all - are refused when the adapter is constructed.
   * Binary data may be any `ArrayBuffer` view, or an `ArrayBuffer` (shared or not), as
   * for `ca`: one CRL block is passed on as a `Buffer`, several are split into one latin1
   * string each.
   *
   * The split exists because Node reads only the FIRST CRL of a concatenated
   * string and silently ignores the rest, unlike `ca`, which reads every
   * certificate in a bundle. See docs/http-client.md.
   *
   * Two things to know before using this:
   *
   * - **Every certificate in the chain needs a covering CRL.** Node enables
   *   `X509_V_FLAG_CRL_CHECK_ALL`, so supplying a CRL for one root while
   *   connecting through another fails with `UNABLE_TO_GET_CRL` even when
   *   nothing was revoked. Cover every root you talk to, or scope the client.
   * - **CRLs expire.** Past `nextUpdate` the handshake fails with
   *   `CRL_HAS_EXPIRED`, including for certificates that were never revoked.
   *   Re-pass a fresh CRL before then; the refresh cadence is yours to own.
   *
   * Both failures are fail-closed, so a stale CRL never silently stops
   * enforcing — but both can take out healthy connections.
   */
  crl?: TLSMaterial | TLSMaterial[];

  /**
   * Whether a compressed response is decoded before it is handed over, as `fetch`
   * decodes it. Defaults to `true`: `Accept-Encoding: gzip, deflate, br` is sent (`br`
   * over https only; `identity` on a `Range` request) unless the request sets its own,
   * and a `gzip` / `deflate` / `br` / `zstd` body is decoded.
   *
   * `false` hands over every body exactly as it arrived - to save a server's `.gz` as
   * sent, say - and sends no `Accept-Encoding` of its own (a request's own still goes
   * out). `maxResponseBytes` then counts the bytes as received. The client still reads a
   * buffered body by its `Content-Type`, so the compressed bytes of a JSON or text
   * response are decoded as UTF-8 text; use `streamResponse` to keep them.
   */
  decompress?: boolean;

  /**
   * Set to false to accept self-signed certificates in dev/test environments. Set to
   * true to verify certificates whatever `NODE_TLS_REJECT_UNAUTHORIZED` says. Left unset,
   * the runtime's default applies: certificates are verified unless the environment sets
   * `NODE_TLS_REJECT_UNAUTHORIZED=0`. With `mtls`, unset verifies as `true` does.
   */
  rejectUnauthorized?: boolean;
}

// ---------------------------------------------------------------------------
// NodeAdapter
// ---------------------------------------------------------------------------

/** The fields a {@link NodeAdapterConfig} takes; any other is refused as misspelled. */
const NODE_ADAPTER_CONFIG_FIELDS = fieldNames<NodeAdapterConfig>({
  socketPath: true,
  mtls: true,
  ca: true,
  servername: true,
  crl: true,
  decompress: true,
  rejectUnauthorized: true,
});

export class NodeAdapter implements HTTPAdapter {
  private _config: NodeAdapterConfig;

  constructor(config: NodeAdapterConfig = {}) {
    assertOptionsObject(config, 'NodeAdapter config');
    assertKnownFields(config, NODE_ADAPTER_CONFIG_FIELDS, 'NodeAdapter config');
    // Not an array's: its indices would be read as unknown fields. One is refused as the
    // non-object it is, with every other `mtls` that is no object, below.
    const mtlsCandidate: unknown = readUnknownMember(config, 'mtls');
    assertKnownFields(
      Array.isArray(mtlsCandidate) ? undefined : mtlsCandidate,
      fieldNames<NonNullable<NodeAdapterConfig['mtls']>>({
        cert: true,
        key: true,
        passphrase: true,
        ca: true,
      }),
      'NodeAdapter mtls',
    );
    // Reject malformed initial configuration before it can enter request retries.
    // Still normalize per request below so callers can refresh their revocation list.
    if (config.crl !== undefined) {
      normalizeCRL(config.crl, this);
    }
    assertTrustAnchors(copyArrayValue(config.ca, 'NodeAdapter ca'), 'ca');
    assertTrustAnchors(
      copyArrayValue(config.mtls?.ca, 'NodeAdapter mtls.ca'),
      'mtls.ca',
    );

    // Held to their types here and again as each request reads them (see
    // `assertBooleanOption`, `assertSocketPath`, `assertServername` and
    // `readClientCertificate`), so a value set on the config later is held to them too.
    assertBooleanOption(config.decompress, 'decompress');
    assertBooleanOption(config.rejectUnauthorized, 'rejectUnauthorized');
    assertSocketPath(config.socketPath);
    assertServername(config.servername);
    readClientCertificate(config.mtls);

    this._config = config;

    // Its class's `send`, as defined, so the client hands it the request body uncopied
    // while that is the `send` called (see `isBuiltInNetworkSend`).
    markBuiltInNetworkAdapter(this, DEFINED_SEND);
  }

  public getType(): AdapterType {
    return 'node';
  }

  public async send(adapterRequest: AdapterRequest): Promise<AdapterResponse> {
    // Every member read once, here, where a getter that throws rejects this send. Read
    // later, from an emitter or `AbortSignal` callback, the same throw would be an
    // uncaught exception and the send would never settle. See `snapshotAdapterRequest`.
    // The fields every adapter reads, by the rules they share (see
    // `readAdapterRequestFields`), and this adapter's own on a carrier as those are.
    const fields = readAdapterRequestFields(adapterRequest);
    // `HTTPClient`'s, when it built this request: told when the multipart writer parks on
    // its source, so the client's wait on this upload's outcome does not count a slow
    // `Blob.stream()` read as an upload that has stopped. Read once, here, as the request's
    // other members are. See `listenForUploadSourceWait`.
    const uploadSourceWaitListener =
      readUploadSourceWaitListener(adapterRequest);
    // `HTTPClient`'s own bytes, when it built this request: written as they are. The
    // mark read once, here, against the body as read (see `markClientOwnedBody`).
    const isOwnedBody = isClientOwnedBody(adapterRequest, fields.body);
    // `HTTPClient`'s, when it built this request: told when a stream failure is settled,
    // before the factory's signal fires (see `listenForStreamFailureSettled`).
    const streamFailureSettledListener =
      readStreamFailureSettledListener(adapterRequest);
    // `HTTPClient`'s, when it built this request: told as the request is handed on, so a
    // redirect hop ended before then counts as not followed (see `listenForSendDispatch`).
    const sendDispatchListener = readSendDispatchListener(adapterRequest);
    let request: AdapterRequest;
    try {
      request = snapshotAdapterRequest(adapterRequest, fields);
    } catch (error) {
      throw nonRetryableAdapterErrorFrom(error);
    }
    dropBodilessContentLength(request);

    // An unusable URL is refused first, then a body this adapter cannot send, then a
    // refused header and the method: the order FetchAdapter refuses the headers its
    // `fetch` refuses in, and `HTTPClient` its own in a browser. XHRAdapter refuses the
    // URL and body first too, and no header by name; MockAdapter refuses a body first,
    // then the URL.
    //
    // On a carrier, as the scheme refusal below and `urlToHttpOptions` are: a malformed
    // URL fails the same way on every attempt. In its own words, without the parser's
    // error, which carries the whole URL as its `input` - userinfo and query with it.
    let parsedURL: URL;
    try {
      parsedURL = parseURL(request.requestURL);
    } catch {
      throw nonRetryableAdapterErrorFrom(
        new TypeError('NodeAdapter request URL is not a valid absolute URL'),
      );
    }

    // Refused, not sent: any other scheme would go out as plaintext HTTP - a `wss://` URL
    // to port 80. `HTTPClient` checks this first; a caller
    // driving the adapter directly does not.
    if (parsedURL.protocol !== 'http:' && parsedURL.protocol !== 'https:') {
      throw nonRetryableAdapterErrorFrom(
        new TypeError(
          `NodeAdapter sends http: and https: URLs only (got ${parsedURL.protocol})`,
        ),
      );
    }

    // Refused, not sent: Node's and Bun's `http` read a port of `0` as no port and dial
    // the scheme's default instead, so a request for `host:0` - its `Authorization` and
    // `Cookie` with it - would reach whatever listens on `:80` or `:443`, while the
    // client takes `host:0` as the origin it answered for. No server listens on port 0.
    // Refused over `socketPath` too, which dials no port, so one rule holds for every
    // URL and the origin the client records is never `host:0`.
    if (parsedURL.port === '0') {
      throw optionRefusal('NodeAdapter cannot send a request to port 0');
    }

    // Credentials go in an `Authorization` header, as every adapter takes them: Node's
    // `http` would send `user:pass@` as Basic auth, where `fetch` refuses such a URL.
    // Refused, unless the request sets that header, which is sent in their place.
    if (hasURLCredentials(parsedURL)) {
      if (!hasAuthorizationHeader(request.headers)) {
        throw optionRefusal(urlCredentialsMessage('NodeAdapter'));
      }
      parsedURL.username = '';
      parsedURL.password = '';
    }

    const urlOptions = urlToHttpOptions(parsedURL);

    // Refused rather than dropped: anything else - an `ArrayBuffer`, a `Blob`, a plain
    // object, a `Proxy` over a `FormData` - would go out as no body at all, and the
    // request would succeed without it. `HTTPClient` serializes bodies first; this is the
    // adapter called directly. Here, before the config is read, the 0% upload event and
    // the request is created, so a request refused before it is sent reports no upload
    // start and opens no connection, as in FetchAdapter and XHRAdapter. Read once, by
    // both the branch that opens the upload's outcome and the one that writes the body,
    // and refused by it: a body it does not classify is one it would not write.
    const classifiedBody = classifyRequestBody(request.body);
    if (
      classifiedBody === undefined &&
      request.body !== undefined &&
      request.body !== null
    ) {
      throw unsendableBodyError('NodeAdapter');
    }

    // This adapter frames every body itself with a `Content-Length`. A caller's
    // `Transfer-Encoding` would go out beside it - both on one message, which RFC 9112
    // 6.1 forbids a sender to do: strict servers answer 400, and a lenient proxy chain
    // can read the two framings differently (request smuggling). Refused, as undici
    // refuses it, and not retried: every attempt carries the same header.
    //
    // Nor a protocol switch: an `Upgrade` header or a `CONNECT` request is answered with a
    // socket handed over through `'upgrade'` / `'connect'`, not a response, and this
    // adapter reads responses - such a request would never settle, or would settle as a
    // timeout standing in for the `101` the server sent.
    //
    // Nor `Expect`: Node sends the headers at once for one, so the `Content-Length` the
    // adapter sets afterwards would throw on a request with a body (a string body as an
    // `adapter_error`, a `FormData` one as a transport failure, retried and failing the
    // same each time), and a bodiless one would go out chunked rather than with no
    // length - and RFC 9110 has no `100-continue` on a request without content anyway.
    //
    // Nor `Trailer`: Node allows one only on a chunked message, so with the
    // `Content-Length` set here the first body write throws (`ERR_HTTP_TRAILER_INVALID`),
    // which would surface as a transport failure retried the same each time, before the
    // server is reached - and a bodiless request fails the same way at `end()`.
    const refusalMessage = framingRefusedHeaderMessage(
      'NodeAdapter',
      Object.keys(request.headers),
    );
    if (refusalMessage !== undefined) {
      throw optionRefusal(refusalMessage);
    }

    if (asciiUppercase(request.method) === 'CONNECT') {
      throw connectRefusal('NodeAdapter');
    }

    // A factory that is not a function would fail only once the server has answered - a
    // `POST` already applied - when it is called. `HTTPClient` checks it as the request is
    // built; a caller driving the adapter directly does not.
    const streamResponse: unknown = request.streamResponse;
    if (
      streamResponse !== undefined &&
      streamResponse !== null &&
      typeof streamResponse !== 'function'
    ) {
      throw optionRefusal(
        `NodeAdapter streamResponse must be a function (got ${describeValue(streamResponse)})`,
      );
    }

    // Guarded once, at the boundary, so every call site below is covered - including the
    // ones handed to `streamResponseBody`, `writeRequestBodyChunked` and
    // `serializeMultipartFormData`. See `readAdapterRequestFields`.
    //
    // `maxResponseBytes` is the most a buffered body may hold, decoded.
    const { guardedUploadProgress, guardedDownloadProgress, maxResponseBytes } =
      fields;
    // Read once per request, as the rest of the config is: see `decompress`.
    const decompressOption: unknown = this._config.decompress;
    assertBooleanOption(decompressOption, 'decompress');
    const isDecompressing = decompressOption !== false;
    const socketPath = this._config.socketPath;
    assertSocketPath(socketPath);

    const isHTTPS = parsedURL.protocol === 'https:';
    const httpModule = isHTTPS ? https : http;

    const requestHeaders = materializeRequestHeaders(request.headers);

    // Checked here, by Node's own rules, so a header `http.request` would refuse is
    // refused in this adapter's words: Node's error quotes the name - text pasted in whole
    // as one, `Authorization: Bearer …` - and a carrier's message and `cause` reach logs.
    // Non-retryable, as the same headers fail the same way on every attempt.
    for (const [name, value] of Object.entries(requestHeaders)) {
      let part: 'name' | 'value' = 'name';
      try {
        http.validateHeaderName(name);
        part = 'value';
        http.validateHeaderValue(name, value);
      } catch {
        throw nonRetryableAdapterErrorFrom(
          new TypeError(
            `NodeAdapter refused ${describeRefusedHeader(name, part)}`,
          ),
        );
      }
    }

    // Asked for as `fetch` asks for it, and decoded as it decodes (see
    // `createResponseBodySource`); a caller's own `Accept-Encoding` stands - `identity`
    // to ask for none. Undici and browsers send `identity` for a `Range` request and offer
    // `br` only over https too (see `defaultAcceptEncoding`).
    const headerNames = Object.keys(requestHeaders).map((name) =>
      lowerCaseHeaderName(name),
    );
    if (isDecompressing && !headerNames.includes('accept-encoding')) {
      requestHeaders['accept-encoding'] = defaultAcceptEncoding(
        headerNames,
        isHTTPS,
      );
    }

    const options: http.RequestOptions = {
      method: request.method,
      headers: requestHeaders,
      // Timeout is managed by the client via abort signal — the adapter does
      // not impose its own timeout so the client retains full control.
    };

    // Whether this attempt is a redirect hop to an origin the caller never named.
    //
    // Two things are scoped by it: the TLS identity (`servername`, `mtls.cert` /
    // `mtls.key`) and the configured `socketPath` - a hop to another origin is refused.
    // Both are addressed to an origin the caller chose, and a `Location` header is the
    // remote server's choice. Asked here rather than only inside the `https:` branch
    // below, because `socketPath` applies to plain `http:` too.
    //
    // `servername` and `mtls.cert` / `mtls.key` are the caller's TLS *identity*: the name
    // it meant to talk to and the certificate it authenticates with. Applied to every
    // `https:` request, they would follow a `Location` header wherever it pointed - a
    // cross-origin redirect would have the adapter present the caller's client
    // certificate to, and send the configured SNI to, a host the caller never named and
    // the remote server chose. The client passes `initialURL` so a hop can be told from
    // the request that started it; the identity is withheld when the origin (scheme, host
    // and port) differs.
    //
    // Absent `initialURL` - the adapter driven directly - is the request itself, so the
    // identity applies unconditionally. An `initialURL` that cannot be parsed is treated
    // as cross-origin (`isCrossOrigin`): it cannot be shown to be the same origin, and
    // failing closed withholds an identity rather than presenting one.
    //
    // Each hop is compared with `initialURL`, not with the hop before it, so a chain that
    // leaves and comes back (A, then B, then A) has the identity again on its return,
    // with a path and query B chose. Browsers do the same with an origin's credentials,
    // and the chain has to have been sent away by the origin the caller trusts first.
    const isCrossOriginHop =
      request.initialURL !== undefined &&
      isCrossOrigin(request.initialURL, parsedURL);

    // Unix socket: the connection goes to the socket path, not the host. The URL's host
    // and port are kept all the same, so Node writes the `Host` header a virtual-hosted
    // service behind the socket routes by.
    //
    // A redirect hop to another origin is refused, before anything is sent, as a
    // non-retryable `adapter_error`: the socket is the caller's chosen endpoint, often a
    // local daemon (`/var/run/docker.sock`), and a `Location` is the remote server's
    // choice. Sent over the socket, the redirect would become a request the caller never
    // made against that daemon, only its request line and `Host` header changed; sent
    // over TCP, it would leave the daemon for the network, with a `307`/`308` replaying
    // the body there. A caller that means to follow it sets `followRedirects: false` and
    // sends the `detectedRedirectURL` itself. Same-origin hops keep the socket.
    if (socketPath && isCrossOriginHop) {
      throw optionRefusal(
        'NodeAdapter does not follow a redirect to another origin from a socketPath request: the socket is the endpoint the request addressed. To follow one, set followRedirects: false and send the detectedRedirectURL yourself',
      );
    }

    const dialedSocketPath = socketPath || undefined;

    options.hostname = urlOptions.hostname;
    options.path = requestTarget(parsedURL);

    if (dialedSocketPath !== undefined) {
      options.socketPath = dialedSocketPath;
      options.port = urlOptions.port;
    } else {
      options.port = urlOptions.port ?? (isHTTPS ? 443 : 80);
    }

    if (isHTTPS) {
      const httpsOptions = options as https.RequestOptions;

      // On a redirect hop to an origin the caller never named, the configured *trust* (`ca`,
      // `mtls.ca`, `crl`, `rejectUnauthorized`) still applies - it says which servers to
      // believe, and that is the caller's rule for every connection this adapter opens. The
      // configured *identity* does not, and neither does `socketPath` above: see
      // `isCrossOriginHop`.

      // Custom CA trust store. An empty one is refused rather than skipped: skipped, it
      // would fall back to the public roots - a client meant to trust one private CA,
      // whose loader came back empty, would then trust every public one.
      // Each read once, so the value checked is the value sent - a list's entries too,
      // copied by index (see `copyArrayValue`). A hole stays a hole, which
      // `assertTrustAnchors` reads as the `undefined` it is, and refuses.
      const trustedCA = copyTrustList(this._config.ca, 'NodeAdapter ca');
      const mtls = this._config.mtls;
      // Its certificate, key and passphrase read once, as checked.
      const clientCertificate = readClientCertificate(mtls);
      const mtlsCA = copyTrustList(mtls?.ca, 'NodeAdapter mtls.ca');
      const servername = this._config.servername;
      assertServername(servername);
      assertTrustAnchors(trustedCA, 'ca');
      assertTrustAnchors(mtlsCA, 'mtls.ca');
      // `mtls.ca` adds to `ca` rather than replacing it, so a client that trusts a partner
      // CA through `ca` keeps it when it also configures mTLS.
      // Each as TLS takes it (see `tlsMaterial`), named by the option it came from.
      const ownAnchors = [
        ...anchorList(trustedCA, 'ca'),
        ...anchorList(mtlsCA, 'mtls.ca'),
      ];
      if (ownAnchors.length > 0) {
        httpsOptions.ca = ownAnchors.length === 1 ? ownAnchors[0] : ownAnchors;
      }

      // SNI hostname — required when dialing by IP with a DNS-named cert. Withheld on a
      // cross-origin hop: it names the host the caller configured, and sending it to
      // another host would both mislead that host's SNI routing and verify its
      // certificate against a name it was never meant to carry.
      if (servername && !isCrossOriginHop) {
        httpsOptions.servername = servername;
      }

      if (clientCertificate !== undefined) {
        // mTLS: present the client certificate and default server verification to true.
        // The caller's explicit `rejectUnauthorized: false` may still override that
        // default below; client authentication and server verification are independent.
        //
        // The certificate and key are the caller's identity, presented only to the origin
        // the caller addressed. A cross-origin hop gets the trust anchor and the
        // verification rule but no client certificate - a `Location` header is the
        // remote server's choice, not the caller's, and must not be able to make this
        // adapter authenticate to a third party.
        if (!isCrossOriginHop) {
          // Each already as TLS takes it (see `readClientCertificate`).
          httpsOptions.cert = clientCertificate.cert;
          httpsOptions.key = clientCertificate.key;
          if (clientCertificate.passphrase !== undefined) {
            httpsOptions.passphrase = clientCertificate.passphrase;
          }
        }

        httpsOptions.rejectUnauthorized = true;
      }

      // Read once, outside the `try`: only the validation of the value read is terminal.
      const crl = this._config.crl;

      if (crl !== undefined) {
        try {
          httpsOptions.crl = normalizeCRL(crl, this);
        } catch (error) {
          // A refreshed value that fails validation is configuration, not transport:
          // retrying would read the same bad value again, and a network error would hide
          // what is wrong. Terminal, as the constructor's own check is. Only this
          // adapter's own refusal is: a throw from caller code read while normalizing
          // keeps its usual retryable adapter-error behavior, and its error is not tagged.
          if (
            crlValidationErrors.has(error as Error) ||
            isArrayLengthRefusal(error)
          ) {
            markNonRetryableAdapterError(error);
          }

          throw error;
        }
      }

      const rejectUnauthorizedOption: unknown = this._config.rejectUnauthorized;
      assertBooleanOption(rejectUnauthorizedOption, 'rejectUnauthorized');
      if (rejectUnauthorizedOption === false) {
        // Dev-only: accept self-signed certs. Explicit false required — we do
        // not default to insecure, this must be an intentional opt-in.
        httpsOptions.rejectUnauthorized = false;
      } else if (rejectUnauthorizedOption === true) {
        // Explicit true verifies whatever the environment says: left unset, the
        // runtime's default applies, which `NODE_TLS_REJECT_UNAUTHORIZED=0` turns off.
        httpsOptions.rejectUnauthorized = true;
      }
    }

    /**
     * How the request body ended, for a response that is resolved before it does.
     *
     * Carried on the response as {@link AdapterResponse.requestBodySettled} and never
     * waited for: the response is the server's real answer and is delivered as soon as
     * it is complete, which is usually before the upload it answered over has finished.
     * Waiting for the writer instead is what this must not do - it would turn a `413`
     * that stopped reading into a network error with the server's explanation dropped,
     * and let an abort during the wait discard a response that had already arrived in
     * full.
     *
     * Resolves, never rejects: a caller that ignores it must not be handed an unhandled
     * rejection for an upload it never asked about.
     *
     * Held out here rather than inside the executor because a `Promise` executor rejects
     * on a *synchronous* throw as well as through `reject`, and that path touches none of
     * the executor's own handlers: `httpModule.request` validates headers and the path
     * synchronously (`ERR_INVALID_HTTP_TOKEN`, `ERR_UNESCAPED_CHARACTERS`), `Buffer.from`
     * can raise a `RangeError` on a huge body, and `req.setHeader` can throw - all after
     * the outcome promise has been opened. Reached from here, `settleRequestBodyForThrow`
     * below is the one choke point every rejection passes through, whatever raised it.
     */
    const upload: {
      outcome: Promise<Error | undefined> | null;
      settle: ((failure: Error | undefined) => void) | null;
    } = { outcome: null, settle: null };

    /**
     * The `'abort'` listener this request put on `request.signal`, as the means to take
     * it off again.
     *
     * Attached with `{ once: true }`, so an abort removes it itself; without this remover,
     * nothing would remove it when the request ends any other way. The client's signal
     * is per attempt, so that would be one dead listener on a signal about to be
     * collected rather than a growing pile - but `XHRAdapter` takes its listener off on
     * `loadend` and `MockAdapter` on exit, and a caller driving this adapter directly
     * with a long-lived signal is owed the same.
     *
     * Released by {@link releaseAbortListeners}, which runs on every terminal path and
     * removes nothing until the response promise and the upload have settled and no
     * answered `205` is still being read (see `isDrainingAnsweredResponse`). Not
     * at resolve alone: an early-ack `2xx` is delivered while the body is still going out,
     * and the abort listener is then the one thing that can tear that upload down - the
     * client's settle deadline fires the attempt signal for exactly that, see
     * `abortAttempt` in `HTTPClient`. Not at the upload alone: a bodiless request has
     * nothing to wait for there, and a response still streaming in needs its abort path.
     * The later of the two is the first moment the listener has no work left.
     *
     * Out here rather than in the executor because the sync-throw `catch` below is a
     * terminal path too, reached after the listener is on: `req.setHeader` can throw
     * after it was attached.
     */
    const abortListenerRemovers: Array<() => void> = [];
    let didSettleRequest = false;
    /**
     * Whether a stray `205`'s bytes are still being read behind its answer (see
     * `answerAndDrainStray205`): the caller's signal can still end that, as it ends the
     * same read behind a `fetch` answer.
     */
    let isDrainingAnsweredResponse = false;

    /**
     * Take this request's `'abort'` listener off `request.signal`, once both the
     * response promise and the upload have settled, and no answered `205` is still being
     * read. Idempotent: the removers are drained on the first call that finds all three
     * met, and a call that finds one unmet leaves everything in place for the next
     * terminal event.
     *
     * `upload.settle === null` reads as "no body write is outstanding": it is `null` for
     * a bodiless request, which opens no outcome, and cleared the moment a bodied one
     * settles. A writer that is still running after its outcome settled - a post-response
     * write failure, its request torn down or left to the consumer of its response (see
     * `reportWriteErrorAfterResponse`) - is already on a teardown path of its own, so no
     * abort is needed to finish it.
     */
    const releaseAbortListeners = (): void => {
      if (
        !didSettleRequest ||
        upload.settle !== null ||
        isDrainingAnsweredResponse
      ) {
        return;
      }

      for (const remove of abortListenerRemovers.splice(0)) {
        try {
          remove();
        } catch {
          // A signal whose `removeEventListener` refuses is not one this adapter can do
          // anything more for; the listener it leaves behind is inert once settled.
        }
      }
    };

    /**
     * Settle the upload and tag the error with it, for a request that is rejecting.
     *
     * The request is being torn down, so this body is not going out - whether a writer was
     * mid-flight, or had not started at all. Settling with the throw itself is both the
     * honest answer and what keeps the promise from hanging: opened with the request and
     * never ended, `await response.requestBodySettled` would wait for a writer that is
     * never going to run. Idempotent, so a real write failure already recorded by
     * `endBodyWrite` wins over this.
     */
    const settleRequestBodyForThrow = (error: Error): Error => {
      const settle = upload.settle;

      upload.settle = null;
      settle?.(error);

      // Every rejection passes through here, so this is where a rejecting request is
      // marked settled; the upload was just settled above, so both conditions hold.
      didSettleRequest = true;
      releaseAbortListeners();

      if (upload.outcome) {
        try {
          // A symbol key, so this never reaches the wire: `serializeError` walks
          // `getOwnPropertyNames` on purpose - non-enumerability would not have kept an
          // internal `Promise` out of an IPC payload - and `JSON.stringify` ignores symbol
          // keys outright. `Symbol.for`, not `Symbol`, so an adapter copy and a client copy
          // from different bundle chunks agree on it.
          defineHiddenValue(
            error,
            REQUEST_BODY_SETTLED_KEY,
            upload.outcome,
            true,
          );
        } catch {
          // Frozen, sealed, or an exotic host object. The throw is what matters.
        }
      }

      return error;
    };

    let requestForCleanup: http.ClientRequest | undefined;
    const operation = new Promise<AdapterResponse>((resolve, reject) => {
      // A synchronous throw from setting the request up - Node's own validation of a
      // header value (`ERR_INVALID_CHAR`) or of the method, a body `Buffer.from` refuses -
      // comes before anything is sent and fails the same way every time: tagged
      // non-retryable here, as FetchAdapter tags `fetch`'s refusal to build the request,
      // rather than retried as a transport failure.
      try {
        let activeResponseStream:
          | {
              status: number;
              headers: Record<string, string | string[]>;
              writable: WritableLike;
              /** Fire the factory's stream signal, so its cleanup listeners run. */
              abortStream: () => void;
            }
          | undefined;
        let activeBufferedResponse:
          | {
              status: number;
              headers: Record<string, string | string[]>;
            }
          | undefined;
        /**
         * A `streamResponse` factory that is still setting up its sink, or `undefined`
         * outside that await. Set a microtask before the factory is called (it is not
         * called if the request ends in that microtask) and cleared the moment it returns
         * or throws; from there `streamResponseBody`'s handlers have the response.
         */
        let pendingStreamSetup:
          | {
              /** Fire the factory's stream signal, so its cleanup listeners run. */
              abort: () => void;

              /** The answer the factory was called for, carried on a setup failure. */
              status: number;
              headers: Record<string, string | string[]>;

              /**
               * Whether the factory has been called. Not until a microtask after the setup
               * begins, and an abort before that is the response's, not the factory's.
               */
              didCallFactory: boolean;

              /**
               * Settle a socket failure that lands during the setup.
               *
               * The one window where "the response side always settles on its own" is not
               * true. `res`'s own `'error'`, `'aborted'` and `'close'` handlers are
               * installed by `streamResponseBody`, which does not run until the factory
               * has resolved. Without this, a socket reset during an `await`ed factory
               * would reach nothing: the request `'error'` handler stands down on
               * {@link didReceiveResponse}, `res` has no listeners to see it, and the
               * adapter promise would never settle - the caller would hang until its own
               * signal.
               *
               * One-shot: cleared on its first call, while the setup itself stays pending.
               * Aborting the stream signal is what lets the factory's own cleanup listeners
               * run, and the `streamAbort.signal.aborted` check after the await then
               * destroys a writable that arrived too late.
               *
               * `error` is the failure itself, which decides the teardown; `errorCause`,
               * when given, is what the answer reports for it.
               */
              failOnSocketError:
                ((error: Error, errorCause?: Error) => void) | undefined;

              /**
               * Whether the response has arrived in full. A socket failure after that -
               * an upload reset by a server that answered and closed - leaves a complete
               * body to stream once the factory resolves, as `'close'` during the setup
               * does.
               */
              isResponseComplete: () => boolean;
            }
          | undefined;

        /**
         * The request's abort listener, set once it is. The stream setup runs it itself for
         * a signal that reads as aborted without having dispatched `abort` - otherwise the
         * factory would still be called, or its sink kept, for a request nothing answers.
         */
        let answerAbort: (() => void) | undefined;

        /**
         * Set as the first of the request is written: at the first `write()` of a body
         * with bytes in it (see `bodyWritable`), or before `end()` for one with none,
         * after its 100% callback. What `wereHeadersSent` answers for a request that does not report
         * `headersSent` (an instrumented one).
         */
        let hasStartedSending = false;

        /** Set once an abort has told the client the request went out unsent. */
        let wasAbortReportedUnsent = false;

        /**
         * Whether any of the request went out: its headers, which Node and Bun send with
         * the first `write()` or `end()`, as `headersSent` reports. An abort before then -
         * from the 0% callback, while a form is prepared, or from a bodiless or empty
         * body's 100% callback - sent nothing. Read guarded, and where the request does
         * not report it, answered by whether sending had begun.
         */
        const wereHeadersSent = (): boolean => {
          let headersSent: unknown;
          try {
            headersSent = req.headersSent;
          } catch {
            headersSent = undefined;
          }

          return typeof headersSent === 'boolean'
            ? headersSent
            : hasStartedSending;
        };

        /**
         * The `AbortError` for an abort before any response, tagged with the headers sent
         * once they were (see `wereHeadersSent`): before then observers are shown the
         * client's.
         */
        const makeRequestAbortError = (): Error =>
          wereHeadersSent()
            ? makeSentRequestAbortError(req, request.headers)
            : makeAbortError();

        /**
         * Whether the server has already answered.
         *
         * A body write that fails after this is not the failure worth reporting. A server
         * is free to send a complete early response - a 413 or a 401 with `Connection:
         * close` - while the body is still uploading, and tearing that socket down is how
         * it says so. The writers then reject (the chunk truly was not accepted). Were
         * the write-failure path (`onBodyWriteFailure`) to answer that with
         * `req.destroy()` and a synthetic `status: 0, isTransportError: true`, racing the
         * real response to `resolve`, the caller would get a fabricated transport error
         * instead of the server's actual status, and the destroy would tear down the
         * connection the response is still arriving on. With a response in hand the
         * response path is the one that gets to answer.
         */
        let didReceiveResponse = false;

        /**
         * Whether the response has finished arriving.
         *
         * Distinct from {@link didReceiveResponse}, which says only that the headers came
         * back. Tearing the request down while the body is still coming in is what the
         * early-response handling exists to prevent, so the one place that may destroy an
         * unfinished request is a write failure *after* this - by which point the response
         * has been read and the socket has nothing left to deliver.
         */
        let didResponseClose = false;
        /** The response, once it has arrived; see `reportWriteErrorAfterResponse`. */
        let receivedResponse: http.IncomingMessage | undefined;
        /**
         * The request's last `'error'` once the response had arrived - a parser error in
         * the body (`HPE_INVALID_CHUNK_SIZE`), a reset - kept as the cause of a body that
         * then fails with none of its own: the runtime reports such a failure on the
         * request, and the response may see only `'aborted'` or `'close'`.
         */
        let requestErrorAfterResponse: Error | undefined;
        /**
         * Lets go of a decoded response body - its decoders and the response under it - when
         * the request no longer wants it: a cancel, a timeout, a teardown. Without it, a
         * small compressed body that had arrived whole would go on inflating after the
         * request settled.
         */
        let releaseResponseBody: (() => void) | undefined;
        /**
         * Whether the response body tore its unfinished response - and so the connection -
         * down over a failure of its own: a decoding failure, a coding chain refused as too
         * long. See {@link isOwnTeardownAfterResponse}.
         */
        let didResponseBodyDestroyResponse: (() => boolean) | undefined;

        /**
         * Whether a body writer is still running.
         *
         * An early response does not mean the server stopped reading: with request buffering
         * disabled - nginx `proxy_request_buffering off`, or an endpoint that acks a
         * streaming upload as soon as it has what it needs - the answer arrives while the
         * upload is still going and the server goes on consuming it. Destroying the request
         * there truncates a body the client was still writing, against a `Content-Length`
         * already on the wire, and the caller is handed the early status as a clean success.
         *
         * So a writer that is still going is left to finish: it ends the request itself on
         * success, and on failure `onBodyWriteFailure` destroys what is left. Nothing is
         * leaked either way, which is what that destroy is there for.
         */
        let isWritingBody = false;

        /** The most recent `loaded` any upload-progress report carried. */
        let uploadedBytesSeen = 0;

        /**
         * When the body writer last parked on its *source* - a `Blob.stream()` read still
         * outstanding - or `undefined` while it is not. Set by the multipart writer through
         * `onSourceWait`; see {@link watchForStalledUpload}.
         */
        let sourceWaitSince: number | undefined;

        /**
         * When the body writer first parked on its source since the socket last accepted
         * bytes, or `undefined` once it has accepted some. The source grace runs from here
         * rather than from {@link sourceWaitSince}: a read that comes back with nothing - a
         * `stream()` yielding empty chunks - has given the socket nothing to accept, and
         * timed from each read, such a source would never be out of its grace. See
         * {@link watchForStalledUpload}.
         */
        let sourceStallSince: number | undefined;

        /**
         * When the body writer last came back from its source, so the socket's own grace
         * starts there rather than at a tick that landed mid-read; see
         * {@link watchForStalledUpload}.
         */
        let sourceWaitEndedAt: number | undefined;

        /**
         * The stall watchdog's pending tick, cleared once the writer is done; see
         * {@link watchForStalledUpload}.
         */
        let stallWatchdogTimer: ReturnType<typeof setTimeout> | undefined;

        /**
         * Stops the deadline `reportWriteErrorAfterResponse` arms, once the response has
         * closed and it has nothing left to look at.
         */
        let stopFailedUploadDeadline: (() => void) | undefined;

        /** Whether a post-response write failure has already been reported and scheduled. */
        let didReportWriteErrorAfterResponse = false;
        /**
         * Set when this adapter destroyed the request itself after the response arrived -
         * a stream factory that cancelled, threw or failed, a stream error - so the upload
         * failure that teardown causes is not reported to the host as a transport failure.
         */
        let didTearDownAfterResponse = false;
        const tearDownAfterResponse = (): void => {
          didTearDownAfterResponse = true;
          releaseConnectionAfterResponse();
        };

        /**
         * The same teardown, for a connection that already failed on its own - a socket
         * error or a response cut short while a stream factory was still opening its sink.
         * Not marked as this adapter's: the upload failure that follows is the network's,
         * and is reported as it is when the same reset lands on a buffered body.
         */
        const releaseConnectionAfterResponse = (): void => {
          releaseResponseBody?.();
          destroyRequestQuietly(req);
        };

        /**
         * Whether this adapter ended the connection itself after the response arrived:
         * one of the teardowns above, or a decoded body that destroyed its response over a
         * decoding failure. Either one fails an upload still running on that connection,
         * and that failure settles `requestBodySettled` without being reported to the
         * host as a transport failure.
         */
        const isOwnTeardownAfterResponse = (): boolean =>
          didTearDownAfterResponse ||
          didResponseBodyDestroyResponse?.() === true;

        /**
         * Whether the answer ended the upload: it said it would close the connection -
         * see `isAnswerClosingConnection` - and the connection's writing side is gone,
         * ended as the answer ended (Node half-closes it, Bun closes it) or destroyed.
         * An upload that fails then was stopped by the close the answer asked for,
         * which ends it as surely as this adapter's own teardown does, and is not
         * reported to the host either.
         */
        const isUploadEndedByAnswer = (): boolean =>
          isAnswerClosingConnection(receivedResponse, request.method) &&
          (req.destroyed ||
            req.socket?.writableEnded === true ||
            req.socket?.destroyed === true);

        /**
         * Destroy an upload the server has stopped reading, once the response is in.
         *
         * The two cases an early response splits into look identical from here for the first
         * instant. A proxy that answers `413` and stops reading leaves the write parked on a
         * callback that will never come, and `req.end()` only ever runs on the write
         * path's success - so without this the socket is held, unfinished and unusable, until
         * the server's own timeout. An endpoint that acks a streaming upload early and *goes
         * on consuming it* looks the same at the moment the answer lands, and destroying it
         * there truncates a body against a `Content-Length` already on the wire.
         *
         * Progress is what tells them apart: the first makes none, the second keeps making it.
         * So the upload is given {@link UPLOAD_STALL_GRACE_MS} to move, re-armed for as long
         * as it does, and destroyed the first time it does not. That grace is what decides
         * how slow a receiver may be before it is mistaken for one that has stopped; see the
         * constant.
         *
         * Progress is bytes the socket accepted, and a writer parked on its *source* makes
         * none either: a multipart `File` on a slow or contended disk can leave
         * `Blob.stream()`'s `read()` outstanding for longer than the grace, with the
         * socket perfectly willing. Treated as a stall, that would destroy a healthy
         * upload the server had already acked, cut short over a slow read. So the
         * writer says when it is waiting on the source, and that wait is given
         * {@link UPLOAD_SOURCE_STALL_GRACE_MS} instead: long, because a disk read that has
         * not answered in a minute is stuck rather than slow, and bounded, because a
         * source that never answers is the parked writer whose hang is described below.
         * When the read comes back, the socket's grace starts over from that moment: the
         * writer has only then turned to the socket.
         *
         * The source grace runs from the first wait since the socket last accepted bytes,
         * not from each read, so reads that answer with nothing do not keep a source in it.
         * Waits from before the response count, as they do for the client's inactivity
         * clock: a read already outstanding for a whole grace when the watchdog starts is
         * stuck rather than slow, and is settled at the first look. While the writer is
         * waiting, the next look comes no later than that grace's end, so an upload whose
         * source has stopped is settled when the grace runs out, not on whichever regular
         * look comes after it.
         */
        const watchForStalledUpload = (): void => {
          let bytesAtLastTick = uploadedBytesSeen;

          /** What is left of the source grace while the writer waits, else `Infinity`. */
          const sourceGraceLeftMS = (): number =>
            sourceWaitSince === undefined || sourceStallSince === undefined
              ? Infinity
              : Math.max(
                  0,
                  UPLOAD_SOURCE_STALL_GRACE_MS -
                    (performance.now() - sourceStallSince),
                );

          const tick = (): void => {
            stallWatchdogTimer = undefined;

            if (!isWritingBody || req.writableEnded) {
              return;
            }

            // Destroyed - by this adapter's teardown or by the peer closing - is not done
            // with while the outcome is still open. The writer usually notices the close and
            // settles it itself; one that never hears of it, parked on a source read with no
            // pending `req.write` to reject, is the hang this watchdog bounds, so it is
            // watched on and settled below once its grace runs out.
            if (req.destroyed && upload.settle === null) {
              return;
            }

            if (
              uploadedBytesSeen === bytesAtLastTick &&
              sourceWaitSince !== undefined &&
              sourceGraceLeftMS() > 0
            ) {
              // Not the socket's fault. Watched on, so a source that never answers is still
              // caught below once its own grace runs out.
              arm();

              return;
            }

            // The socket's grace runs from when the writer turned to it. A source read
            // that ends part-way through this window - after a tick that landed mid-read,
            // or between two ticks - leaves the chunk it produced only the rest of the
            // window to be accepted; were it judged at the window's end, a healthy upload
            // would be destroyed as stalled with the socket given a fraction of its grace.
            // Watched on for what remains of it.
            if (
              uploadedBytesSeen === bytesAtLastTick &&
              sourceWaitSince === undefined &&
              sourceWaitEndedAt !== undefined
            ) {
              const socketWaitMS = performance.now() - sourceWaitEndedAt;

              if (socketWaitMS < UPLOAD_STALL_GRACE_MS) {
                arm(UPLOAD_STALL_GRACE_MS - socketWaitMS);

                return;
              }
            }

            if (uploadedBytesSeen === bytesAtLastTick) {
              // Answered here, as `reportWriteErrorAfterResponse` answers it, and for the
              // same reason: the destroy below is not guaranteed to reach the writer. A
              // writer parked inside `Blob.stream()`'s `read()` has no pending
              // `req.write` to reject, so it never returns to run `endBodyWrite`, and
              // `await response.requestBodySettled` would wait forever on an upload this
              // watchdog has already given up on. Settled first, so a `destroy()` that
              // throws cannot leave the caller waiting - which also makes this the answer
              // the caller sees: `settleBodyOutcome` is first-call-wins, so a writer that
              // does notice the destroy and reports its own `EPIPE` afterwards is
              // recorded nowhere. That is the trade this makes deliberately. An upload
              // the watchdog reached had made no progress for a full grace window, so
              // "stalled after the response arrived" is the failure worth reporting, and
              // the alternative - waiting for a writer that may never return - is the
              // hang this closes.
              const stalled = new Error(
                sourceWaitSince === undefined
                  ? 'Request body upload stalled after the response arrived'
                  : 'Request body source stopped answering after the response arrived',
              );

              settleBodyOutcome(stalled);

              // On the host's `'error'` channel too, as `reportWriteErrorAfterResponse`
              // puts every other late upload failure there: the docs promise that a
              // failure after the response is reported whether or not anyone awaits
              // `requestBodySettled`, and this one - the watchdog cutting an upload short
              // seconds after a clean `2xx` was read - is the example they give. Settling
              // the promise alone would make it the one late failure that says nothing
              // else, so a caller who never awaits it would hear nothing. Rendered for
              // the console rung for the reason given there. After the settle, so a
              // report that throws cannot leave the caller waiting; before the destroy,
              // so a writer that notices the teardown and reports its own `EPIPE` finds
              // the one-shot already taken and does not put a second line on the channel
              // for the same upload. The one-shot is honoured in the other direction too:
              // a write failure reported from the request's `'error'` handler settles the
              // outcome but leaves `isWritingBody` set on purpose (see
              // `settleBodyOutcome`), and leaves the request up while its response is
              // behind its consumer, so this tick can still run and would otherwise say
              // "stalled" over an upload already reported as reset. The settle and the
              // destroy still happen here: the first is a no-op the second time, the
              // second a teardown of a request nothing is finishing.
              // Not for an upload this adapter tore down itself, which
              // `reportWriteErrorAfterResponse` does not report either.
              if (
                !didReportWriteErrorAfterResponse &&
                !isOwnTeardownAfterResponse()
              ) {
                didReportWriteErrorAfterResponse = true;

                try {
                  reportToHost(stalled, () => describeError(stalled));
                } catch {
                  // Nothing left to report with; the outcome is already settled.
                }
              }

              // Quietly, because this one runs from a timer. Every other `req.destroy()`
              // here is inside the request's own promise chain, where a throw is rejected
              // into it. This one has no such home: a socket already gone can answer
              // `ERR_SOCKET_CLOSED` from `destroy()` on some runtimes, and a throw out of a
              // timer callback is the uncaught exception the rest of this file's absorbers
              // exist to prevent - taking the process down over a teardown that had already
              // happened.
              destroyRequestQuietly(req);

              return;
            }

            bytesAtLastTick = uploadedBytesSeen;
            arm();
          };

          const arm = (delayMS = UPLOAD_STALL_GRACE_MS): void => {
            let timer: ReturnType<typeof setTimeout>;

            try {
              timer = setTimeout(tick, Math.min(delayMS, sourceGraceLeftMS()));
            } catch {
              // No way to schedule the next look, so the upload is left to its writer,
              // which ends or fails it on its own. Not thrown: this runs from the
              // response's `'close'` and from this watchdog's own timer, where a throw
              // is an uncaught exception.
              return;
            }

            // Never a reason for the process to stay up: the response has already been
            // delivered by the time this is armed.
            timer.unref?.();
            stallWatchdogTimer = timer;
          };

          arm();
        };

        /**
         * Open the outcome promise, so it exists from the moment the request has a body.
         *
         * Opened here rather than at the first write: the write branches are the last
         * thing in this executor, so opened there, everything that can throw before
         * them - a signal that was already aborted, a `streamResponse` factory that
         * refused - would throw with no promise to tag, `HTTPClient` would omit the
         * field, and `await` would answer `undefined`, the documented value for a body
         * that went out in full, when nothing had gone out at all.
         *
         * Idempotent: the two write branches still announce themselves through
         * {@link beginBodyWrite}, and the promise they find is the one already handed to
         * whatever has since been resolved or thrown.
         */
        const openBodyOutcome = (): void => {
          if (upload.outcome) {
            return;
          }

          upload.outcome = new Promise<Error | undefined>((settle) => {
            upload.settle = settle;
          });
        };

        /**
         * A writer is running. Distinct from having a body: `isWritingBody` is what tells
         * the response-close handler to leave an upload alone rather than destroying it
         * mid-write, and that is only true once a writer actually exists.
         */
        const beginBodyWrite = (): void => {
          isWritingBody = true;
          openBodyOutcome();
        };

        /**
         * Answer `requestBodySettled` and nothing else.
         *
         * Split from {@link endBodyWrite} because one caller must settle the promise
         * *without* declaring the writer finished: a write error that lands after the
         * response has arrived is reported and its request torn down (see
         * `reportWriteErrorAfterResponse`), and
         * `isWritingBody` still gates the response-close handler's choice between the
         * stall watchdog and an immediate `destroy`. Flipping it there would change that
         * teardown as a side effect of answering the caller.
         *
         * Idempotent through `upload.settle`, which is cleared on the first call: a
         * promise resolves once, and the second settle would be silently dropped anyway.
         */
        const settleBodyOutcome = (failure?: unknown): void => {
          const settle = upload.settle;

          upload.settle = null;
          settle?.(failure === undefined ? undefined : normalizeError(failure));

          // The upload side of the "both settled" condition; see `releaseAbortListeners`.
          releaseAbortListeners();
        };

        /**
         * The writer is done, one way or the other. Idempotent, as
         * {@link settleBodyOutcome} is.
         */
        const endBodyWrite = (failure?: unknown): void => {
          isWritingBody = false;

          // The stall watchdog has nothing left to watch. Its next tick would only
          // return, but until then the timer would hold this whole executor - the
          // delivered response body among it - for up to a grace window after the upload
          // has ended.
          if (stallWatchdogTimer !== undefined) {
            clearTimeout(stallWatchdogTimer);
            stallWatchdogTimer = undefined;
          }

          settleBodyOutcome(failure);
        };

        /**
         * Resolve with an adapter response, carrying the upload outcome on every one.
         *
         * {@link AdapterResponse.requestBodySettled} is documented as present on every
         * bodied request, and attaching it at the individual `resolve` sites would only
         * put it on the two that succeed. The responses that most need it are the other
         * ones: an early-ack `200` whose *response* body then fails resolves through
         * `isStreamError`, and that is exactly the shape where the writer is still
         * running and its failure is the only record of a body that never went out.
         * `await undefined` is `undefined`, so omitting it there would report a clean
         * upload.
         *
         * Spread first so a caller that passes its own value still wins.
         */
        const settleResponse = (
          response: Omit<AdapterResponse, 'effectiveRequestHeaders'>,
        ): void => {
          resolveAdapterResponse(
            resolve,
            req,
            request.requestURL,
            request.headers,
            {
              ...(upload.outcome ? { requestBodySettled: upload.outcome } : {}),
              ...response,
            },
          );

          // After the resolve, so nothing here can stand between the caller and its
          // response. The response side of the "both settled" condition; see
          // `releaseAbortListeners`.
          didSettleRequest = true;
          releaseAbortListeners();
        };

        /**
         * Reject with the upload outcome attached, the mirror of {@link settleResponse}.
         *
         * Every throw raised by this adapter's own handlers goes through here for the same
         * reason every resolve goes through `settleResponse`: `requestBodySettled` is
         * documented as present on every bodied request, and the paths that throw are the
         * ones where it carries the most - a cancel or a timeout tears the request down
         * mid-upload, and the writer's failure is then the only record that the body
         * never went out. With the promise stranded in this closure, `HTTPClient` would
         * build its response without the field, and `await undefined` would report a
         * clean upload for a body that was cut off.
         *
         * A synchronous throw out of this executor cannot reach here - it never runs another
         * handler - so the work itself lives in `settleRequestBodyForThrow`, which the
         * enclosing `catch` shares.
         */
        const failRequest = (error: Error): void => {
          reject(settleRequestBodyForThrow(error));
        };

        /**
         * Runs a teardown of the response, reporting a throw to the host channel rather
         * than letting it replace the answer the caller is about to settle with.
         */
        const runTeardownGuarded = (teardown: () => void): void => {
          try {
            teardown();
          } catch (error) {
            reportCallbackError('NodeAdapter response task', error);
          }
        };

        /**
         * Settles the request with a failure of the stream its factory started, through
         * `settle` once `teardown` has run, each under its own guard, and tells
         * `HTTPClient` it did (see `listenForStreamFailureSettled`) - only when it is
         * this failure that settled it, not one a timeout or a cancel had already
         * answered, nor one the teardown caused - before the factory's signal fires, so a
         * cleanup listener on it that cancels the request cannot stand in for the
         * failure. Then fires it. A throw fails the request with that throw instead - or,
         * for one already answered, is reported to the host channel, as the response
         * task's own failures are - and the signal still fires: this runs from a socket's
         * or a stream's own event, where a throw would be an uncaught exception, the
         * factory's cleanup never run.
         */
        const settleStreamFailure = (
          teardown: () => void,
          settle: () => void,
          abortStream: () => void,
        ): void => {
          // A teardown that throws is reported, and the failure still settles: it is the
          // answer, whatever tearing the response down then did.
          runTeardownGuarded(teardown);
          // Read after the teardown: a settle the teardown itself caused - an answer its
          // destroy ran - is no settle of this failure's.
          const wasOpen = !didSettleRequest;
          try {
            settle();
          } catch (error) {
            if (didSettleRequest) {
              reportCallbackError('NodeAdapter response task', error);
            } else {
              // Not retried, as the failure it took the place of was not: the factory
              // was called, and its sink may hold part of the body.
              failRequest(nonRetryableAdapterErrorFrom(error));
            }
          }
          // Told whenever this call is what settled the request, with the failure or a
          // throw that took its place: either ends it - both are flagged non-retryable, or
          // are a stream the client does not retry - and a cleanup cancel stands in for
          // neither.
          if (wasOpen && didSettleRequest) {
            notifyStreamFailureSettled(streamFailureSettledListener);
          }
          abortStream();
        };

        /**
         * Whether the caller's signal has aborted, read guarded: a read that throws counts
         * as "not aborted".
         *
         * The signal is the caller's, and one that is not a native `AbortSignal` can refuse
         * the read. Both readers run where a throw escapes - `req.on('error')` as an emitter
         * listener, the write task's failure handler as caller-unobserved recovery - so the
         * read is guarded once, here. Both readers hold a real failure of their own - the
         * socket's error, or the body write's - and a refusal read as "not aborted" lets
         * that failure answer the request and `requestBodySettled`, where the getter's
         * error would have discarded it. A real abort still reaches the request through
         * its own listener, and once a response has arrived what follows - a pending stream
         * setup's `failOnSocketError`, the write failure reported by
         * `reportWriteErrorAfterResponse` - still runs.
         */
        const readIsAborted = (): boolean =>
          isSignalAbortedQuietly(request.signal);

        /**
         * Answer an abort {@link readIsAborted} found, as the request's abort listener
         * answers one dispatched: an answer that arrived is kept with its status and
         * headers, so its `Set-Cookie` is still stored, and a stream setup's factory
         * signal fires. A signal that reads as aborted without dispatching `abort` would
         * otherwise fail the request with a bare `AbortError` and leave that answer held.
         * The listener is on before anything can fail, so the fallback is for completeness.
         */
        const answerAbortRead = (): void => {
          if (answerAbort !== undefined) {
            answerAbort();

            return;
          }

          failRequest(makeRequestAbortError());
          destroyRequestQuietly(req);
        };

        /**
         * Answers a request that got no readable response - a transport error, or a status
         * line no server may send - with `status: 0` and `isTransportError`, a TLS
         * certificate failure with a non-retryable `495`. Declared before the response
         * handler that may call it, so no order of events finds it uninitialized.
         */
        const answerTransportError = (error: Error): void => {
          // The body writer is over too, for the reason `reportWriteErrorAfterResponse`
          // settles it: the request is failing and about to be torn down, and a writer
          // parked inside `Blob.stream()`'s `read()` has no pending `req.write` to
          // reject, so it never returns to run `endBodyWrite`. Nothing else would answer
          // here - the stall watchdog is armed only from the response's `'close'`, which
          // a request that never got a response does not reach - so
          // `await response.requestBodySettled` would wait forever, and the client's own
          // `settleUploadBeforeNextDispatch` would wait with it: a retryable `PUT` whose
          // socket resets mid-upload would hang instead of retrying. First-call-wins, so
          // a writer that does notice the teardown and reports its own `EPIPE` afterwards
          // changes nothing.
          //
          // `isWritingBody` is deliberately left as it is: this answers the caller and does
          // not claim the writer has stopped.
          if (upload.settle !== null) {
            settleBodyOutcome(error);
          }

          // TLS certificate errors → 495. This is non-standard but widely
          // understood for client cert / server cert validation failures. We
          // preserve the diagnostic 495 status, but still flag it as a transport
          // failure so the client routes it through the failed/error path and
          // never retries it.
          if (isTLSCertificateError(error)) {
            settleResponse({
              status: 495,
              isTransportError: true,
              isRetryable: false,
              headers: {},
              body: null,
              errorCause: error,
            });
            return;
          }

          // Only `wasDefinitelyNotSent` is claimed here, and only the transport
          // error code can supply it. No `isRetryable: false` alongside: that flag
          // blocks every method, so it would stop retrying an idempotent PUT after
          // an ordinary socket error and override retryNonIdempotentMethods.
          // Whether a partly-sent request may be replayed is the client's method
          // rule to answer, and withholding the proof is what answers it.
          //
          // A body-byte count cannot supply it in either direction: an empty-body
          // POST writes headers and nothing else, and the counter tracks bytes
          // handed to the stream rather than bytes on the wire. The error code is
          // also the only signal that behaves the same on Node and Bun, where
          // `socket.bytesWritten` and `socket.connecting` are unreliable.
          //
          // Set only when proven, never as `false` — absence means "not known", so
          // an explicit `false` would read as proof of delivery.
          const wasDefinitelyNotSent = isPreConnectionError(
            error,
            dialedSocketPath !== undefined,
          );

          // All other transport errors (ECONNREFUSED, ENOTFOUND, etc.) → status 0
          settleResponse({
            status: 0,
            isTransportError: true,
            ...(wasDefinitelyNotSent ? { wasDefinitelyNotSent: true } : {}),
            headers: {},
            body: null,
            errorCause: error,
          });
        };

        const observeTaskFailure = (
          task: Promise<void>,
          onFailure: (error: unknown) => void,
        ): void => {
          observeRejection(task, (error: unknown) => {
            // Taken before the handler runs, because the handler may answer the request
            // itself before it throws, and `reject` is first-call-wins: which of the two
            // failures reached the caller decides what is left to report.
            const wasAnswered = didSettleRequest;

            try {
              onFailure(error);
            } catch (error_) {
              // Recovery also reads caller-owned values.
              const failure = normalizeError(error_);

              if (!wasAnswered) {
                // The request was still open when the task failed, so it is failing now and
                // is torn down as the handler meant to. Answered first, before a teardown
                // that can throw.
                const didHandlerAnswer = didSettleRequest;

                failRequest(failure);
                destroyRequestQuietly(req);

                // Delivered: the caller has the recovery failure, so it is not reported on
                // the host channel as well. Only when the handler had already answered with
                // the task's own error did `failure` go nowhere, and only then is it said.
                if (didHandlerAnswer) {
                  reportCallbackError(
                    'NodeAdapter task failure handler',
                    failure,
                  );
                }

                return;
              }

              // Already answered - an early-ack response resolved while the body was still
              // going out, or a response delivered before its task's tail threw - so a
              // reject would be a no-op and the host channel is the only place either
              // failure can go.
              reportCallbackError(
                'NodeAdapter task failure handler',
                new AggregateError(
                  [error, failure],
                  'Task failed and its recovery handler also failed',
                ),
              );

              // And no blanket teardown: an answered request may still be uploading to a
              // server that is reading it, or streaming its response in, and destroying
              // it here would cut both short. Once a response has arrived its `'close'`
              // handler owns that decision, and hands a writer still running to the stall
              // watchdog. A request answered without one has nothing left in flight to
              // protect.
              if (!didReceiveResponse) {
                destroyRequestQuietly(req);
              }
            }
          });
        };

        // Every bodied request has its outcome from here on, whichever branch below writes
        // it and whatever throws before they run. The condition mirrors the write branches
        // at the end of this executor; the `else` there is the genuinely bodiless request,
        // which has no upload to report and correctly carries no field.
        if (classifiedBody !== undefined) {
          openBodyOutcome();
        }

        // Signal already aborted before the request is made (a pre-cancelled builder, say):
        // refused before `httpModule.request`, so no connection is opened for it, and after
        // the outcome above, so a bodied one carries it. By the rule every reader of the
        // caller's signal shares: exactly `true`, and a getter that throws refused on a
        // carrier (see `isSignalAborted`).
        if (isSignalAborted(request.signal)) {
          failRequest(makeAbortError());
          return;
        }

        /**
         * A body write that failed after the server had already answered.
         *
         * Not fabricated into a transport error - the response path answers with the real
         * status, which is the whole point of {@link didReceiveResponse} - but not
         * dropped either. The writers raise more than socket teardown:
         * `serializeMultipartFormData` throws when a `File` yields fewer bytes than its
         * `Blob.size`, which is a body that went out short of its `Content-Length` with
         * no transport failure anywhere, and returning here would leave that on nothing -
         * not the response, not `errorCause`, not the global channel - while the caller
         * reads the status as a clean success.
         *
         * Reported here rather than carried on the response: the response is the server's
         * real answer, and the client treats any `isTransportError` as a network failure -
         * body dropped, `isNetworkError` set - so a `413` that stopped reading mid-upload
         * would reach the caller as a connection error with its explanation thrown away.
         * That is the outcome `didReceiveResponse` exists to prevent.
         */
        const reportWriteErrorAfterResponse = (error: unknown): void => {
          // Once per request, because a single upload-side socket failure arrives twice:
          // the writer's own per-write `req.once('error', ...)` rejects with it, and this
          // request's `'error'` handler is handed the same error a tick later. Unguarded,
          // both would render the same failure onto the host's `'error'` channel and arm
          // a grace deadline of their own, so one reset would read as two and the request
          // would carry two pending destroys. The body is over after the first, and
          // everything below is about ending a request that has already been given up on.
          if (didReportWriteErrorAfterResponse) {
            return;
          }

          didReportWriteErrorAfterResponse = true;

          const failure = normalizeError(error);

          // The adapter's own teardown caused this failure, and the request is already
          // destroyed and answered: only the upload outcome is left to settle.
          if (isOwnTeardownAfterResponse()) {
            settleBodyOutcome(failure);

            return;
          }

          // This body is over, so answer `requestBodySettled` now rather than leaving it
          // to the writer. Nothing below settles it: the request is reported and then torn
          // down, or left to its response's consumer, and a writer blocked in
          // `Blob.stream()`'s `read()` never returns to notice - `await
          // response.requestBodySettled` would then hang on an upload that is already
          // dead.
          // Settled before the report, so a failure in reporting cannot leave the caller
          // waiting.
          settleBodyOutcome(failure);

          // Not reported when the answer ended the upload (see `isUploadEndedByAnswer`),
          // whether or not its response has closed yet: an nginx `413` with `Connection:
          // close` would otherwise report every upload it refused. A failure of its own on
          // a connection still up - a body source that did not match its size - is still
          // reported.
          if (!isUploadEndedByAnswer()) {
            try {
              // Rendered for the console rung, the convention every other `reportToHost`
              // caller follows. Without it that rung is handed the raw `Error`, and a
              // process with no `'error'` listener would print `stack`, `cause` and
              // whatever they carry - a request URL and its query string among them - in
              // the clear, which is the one thing the rendered line exists to avoid. The
              // listener still gets the `Error` itself, so a consumer's own redaction
              // settings are unaffected.
              reportToHost(failure, () => describeError(failure));
            } catch {
              // Nothing left to report with; the response still carries the real status.
            }
          }

          // Only once the response is fully in. See `didResponseClose`.
          if (didResponseClose) {
            destroyUnfinishedRequestQuietly(req);

            return;
          }

          // The response has *not* closed, and now nothing will finish this request: the
          // writer is gone, so `req.end()` will never run, and a failure that did not also
          // kill the socket - a `Blob` that yields fewer bytes than its `size`, which
          // destroys nothing - leaves the request neither ended nor destroyed. Against an
          // endpoint that answers while it is still reading, the server waits for the rest of
          // a `Content-Length` that will never arrive, `res` never closes, and nothing settles
          // this promise at all: the caller hangs until its own signal fires, and the adapter
          // imposes no timeout of its own by design.
          //
          // Torn down now, as `fetch` and Node's own `pipeline` tear a request down when its
          // body source fails: a request whose body cannot be completed is not one the
          // server can finish answering, so a response still arriving is cut there, and the
          // response path reports it as the stream error it is.
          //
          // Not while the response is behind its own consumer, though - fully arrived, paused
          // under a slow sink's backpressure, or buffered for a stream factory still opening
          // its sink. Destroying the request then dumps the bytes that have not been read
          // yet: a download cut short and reported as a success, or a factory left waiting
          // on a response that has already ended. That response is not waiting on the body;
          // its `'close'` destroys the request once it has been consumed, and until then it
          // is looked at again every {@link UPLOAD_STALL_GRACE_MS}, so one that goes back to
          // waiting on the network is torn down then.
          const isResponseBehindItsConsumer = (): boolean =>
            receivedResponse !== undefined &&
            (receivedResponse.complete ||
              receivedResponse.isPaused() ||
              receivedResponse.readableLength > 0);

          // The response is destroyed first, so it is cut as a stream error on every
          // runtime: Bun, destroying the request alone, ends a response with no length of
          // its own (`Connection: close`, HTTP/1.0) as if it had arrived in full.
          const cutResponseAndRequest = (): void => {
            try {
              receivedResponse?.destroy();
            } catch {
              // Already torn down, which is the state this was trying to reach.
            }

            destroyUnfinishedRequestQuietly(req);
          };

          if (!isResponseBehindItsConsumer()) {
            cutResponseAndRequest();

            return;
          }

          try {
            stopFailedUploadDeadline = watchGraceWindows(() => {
              if (didResponseClose) {
                return false;
              }

              if (isResponseBehindItsConsumer()) {
                return true;
              }

              cutResponseAndRequest();

              return false;
            });
          } catch {
            // No way to schedule it, so the request is torn down now rather than left to
            // hang. A response mid-flight is the lesser loss of the two, and cut as the
            // stream error it is, as the watch would have cut it.
            cutResponseAndRequest();
          }
        };

        // Once a writer has reported 100%, any further report is dropped: the caller
        // hears of the upload's end once.
        let didFireUpload100 = false;

        const reportUploadProgress = (event: AdapterProgressEvent): void => {
          // Tracked before the dedupe gate, so the stall watchdog sees every report the
          // writers make rather than only the ones the caller is told about. Bytes the
          // socket accepted end a run of source waits; see `sourceStallSince`. The built-in
          // writers report bytes only before they turn to the source, but a report made
          // while one is parked there starts a new run from now rather than none, which
          // would leave that wait without a grace to run out - as `noteUploadProgress` does
          // in the client.
          if (event.loaded > uploadedBytesSeen) {
            sourceStallSince =
              sourceWaitSince !== undefined ? performance.now() : undefined;
          }

          uploadedBytesSeen = event.loaded;

          if (didFireUpload100) {
            return;
          }

          if (event.progress === 1) {
            didFireUpload100 = true;
          }

          guardedUploadProgress?.(event);
        };

        // The http callback is typed as (res: IncomingMessage) => void, so we
        // cannot make it async directly. Its work runs as a named task whose failure
        // `observeTaskFailure` routes back to the outer promise's reject.
        notifySendDispatch(sendDispatchListener, true);
        const req = (requestForCleanup = httpModule.request(options, (res) => {
          // A `101` is a protocol switch whatever headers come with it. One without an
          // `Upgrade` header reaches here as a response rather than through `'upgrade'`
          // (see `onSocketHandover`), and is refused the same way: what follows it on the
          // connection is not HTTP this adapter can read. Answered before the teardown,
          // so nothing the destroy sets off can answer in its place.
          if (res.statusCode === 101) {
            failRequest(protocolSwitchRefusal());
            destroyRequestQuietly(req);

            return;
          }

          // A status no server may send (see `isMalformedServerStatus`): the response is
          // malformed, as a status line Node's parser cannot read is, and is answered as
          // that one is - a transport error - rather than handed on for the client to
          // refuse as this adapter's own invalid answer.
          // A response with no status at all is as malformed. An upload it cuts short ends
          // as that transport error, its progress where it stopped, as one a reset cuts
          // short does: this adapter reports the bytes sent, so no final event claims the
          // rest, which the browser adapters, knowing no bytes, send with any answer.
          if (
            res.statusCode === undefined ||
            isMalformedServerStatus(res.statusCode)
          ) {
            // The abort path first, as `req.on('error')` gives it priority: a cancel that
            // landed as the answer did stays the cancel.
            if (readIsAborted()) {
              answerAbortRead();
            } else {
              answerTransportError(invalidServerStatusError(res.statusCode));
            }

            destroyRequestQuietly(req);

            return;
          }

          didReceiveResponse = true;
          receivedResponse = res;

          // A body write that fails after the response arrived is answered by the response
          // path (see `didReceiveResponse`), which deliberately does not tear the request
          // down - the response may still be streaming in on that socket. But `req.end()`
          // only ever runs on the write path's success, so nothing else finishes this
          // request either: with keep-alive the socket is held, unfinished and unusable,
          // until the server's own timeout - one leaked descriptor per early response.
          // Once the response has been consumed the request has no further use, so an
          // unfinished one is destroyed here, where it can no longer cut a response short.
          res.on('close', () => {
            didResponseClose = true;
            stopFailedUploadDeadline?.();

            if (req.writableEnded) {
              return;
            }

            // A writer still running is left alone while it is getting anywhere; see
            // `watchForStalledUpload`. It ends the request when it finishes, and
            // `reportWriteErrorAfterResponse` destroys it if it fails.
            if (isWritingBody) {
              // Except once the answer has ended the upload (see `isUploadEndedByAnswer`):
              // it cannot finish whatever the server reads. Ended now rather than left for
              // the watchdog to call it stalled five seconds on against a server that
              // neither reads nor closes. Settled first, with that reason, so a writer the
              // destroy wakes, or one parked on a source read it does not wake - a custom
              // `stream()` whose reader ignores `cancel()` - is not reported as failing
              // otherwise; the writer's own failure that follows meets the same predicate
              // in `reportWriteErrorAfterResponse`. The upload only: the response has all
              // its bytes, and a decoded body may still be decoding them. Not when this
              // adapter already ended the connection - a body that failed to decode -
              // whose own failure the upload reports.
              if (!isOwnTeardownAfterResponse() && isUploadEndedByAnswer()) {
                settleBodyOutcome(
                  new Error(
                    'Request body upload ended: the answer closed the connection',
                  ),
                );
                destroyRequestQuietly(req);

                return;
              }

              // Once: a stray `205` arms it as it is answered (see
              // `answerAndDrainStray205`).
              if (stallWatchdogTimer === undefined) {
                watchForStalledUpload();
              }

              return;
            }

            destroyRequestQuietly(req);
          });

          // The stream signal's trigger, once a `streamResponse` factory is in play, so the
          // failure handler below can reach it from outside the task that created it.
          let abortResponseStream: (() => void) | undefined;

          const responseTask = (async () => {
            const status = res.statusCode ?? 0;
            const headers = normalizeResponseHeaders(res.headers);
            keepFirstNonEmptyLocation(headers, res.rawHeaders);
            // Its bytes read as UTF-8, as `fetch` follows it (see `locationText`).
            decodeWireLocation(headers);
            // The answer when taking delivery of the body fails: a stream error with the
            // real status and headers, since the server answered.
            const streamErrorResponse = (
              streamErrorCode: NonNullable<AdapterResponse['streamErrorCode']>,
              errorCause: Error,
            ): AdapterResponse => ({
              status,
              headers,
              body: null,
              isStreamError: true,
              streamErrorCode,
              errorCause,
            });
            // A `HEAD` answer, a `204` / `205` / `304` and an informational status carry
            // no body: none to decode, measure or hand over.
            const hasBody = hasResponseBody(request.method, status);
            // The body as `fetch` would hand it over: decoded when the server compressed
            // it. Headers are reported as received, `Content-Encoding` included, as
            // `fetch` reports them.
            const {
              source: body,
              isDecoded,
              release,
            } = createResponseBodySource(
              res,
              // With `decompress: false`, no coding is decoded: the body as it arrived.
              isDecompressing && hasBody
                ? headers['content-encoding']
                : undefined,
            );
            releaseResponseBody = release;
            didResponseBodyDestroyResponse = () =>
              body.didDestroyUnfinishedResponse?.() === true;

            // --- Response streaming (NodeAdapter-only feature) ---
            //
            // Only offered on 2xx responses that may carry a body, a `206` to a resumed
            // download among them - a `HEAD` answer has none, and a factory called for it
            // would open (or truncate) a sink for nothing. An empty body with a
            // `Content-Length: 0` still is one: an empty file downloads as an empty file,
            // as `fetch` and got hand over an empty stream. All others bypass the factory and
            // return a normal buffered response. This prevents:
            //   1. Accidentally streaming error bodies (you'd lose the error detail)
            //   2. The mistake of buffering a large success into memory when you forgot
            //      to check the status — factory null = cancel, not buffer
            if (request.streamResponse && isSuccessStatus(status) && hasBody) {
              // Per-attempt abort controller for the stream context signal. This is
              // separate from the top-level request signal so we can fire it on local
              // write failures (disk full, etc.) without aborting the request itself —
              // the factory's cleanup listener fires, and we resolve with isStreamError.
              //
              // Guarded before the factory sees it: the factory's `'abort'` listeners run
              // inside `abortStream()`, and on an ordinary signal one that throws is an
              // uncaught exception rather than an error this adapter can catch. The guard
              // reports it on the host `'error'` channel and runs the listeners after it.
              const streamAbort = new AbortController();

              guardAbortListeners(
                streamAbort.signal,
                'NodeAdapter streamResponse abort listener',
              );

              const abortStream = (): void => {
                streamAbort.abort(undefined);
              };

              abortResponseStream = abortStream;

              // External cancellation (user abort, timeout) reaches the factory's
              // signal through the request's own abort listener, which fires it while
              // the factory is setting up (`pendingStreamSetup`) or its writable is
              // streaming (`activeResponseStream`) - and not once the stream has
              // finished, so a factory's abort cleanup never undoes a completed body.
              // A signal that reads as aborted without having dispatched `abort` would hold
              // the request open: read at each step of the setup, and answered by that
              // listener as it answers one dispatched then - the first answer stands.
              // Answers whether the factory's signal is aborted once that is done.
              const answerAbortIfRead = (): boolean => {
                if (!streamAbort.signal.aborted && readIsAborted()) {
                  answerAbort?.();
                }

                return streamAbort.signal.aborted;
              };

              let writable: WritableLike | null | StreamResponseCancel;
              // Whether the factory's return is a cancel, decided once: a `cancel` getter
              // that answers differently on a later read cannot carry a non-sink past the
              // shape check below and into `streamResponseBody`.
              let isCancelReturn = false;
              // A decoding failure found while the factory set up its sink is the body's
              // own error, held for the reader that never attached; left to the raw
              // response's close that follows, it would be reported as a generic one, the
              // cause dropped.
              let stopWatchingDecodeFailure: (() => void) | undefined;
              // Reported as the body's failure is once it streams, or as a buffered one:
              // `'Response stream error'` with the failure on its `cause`.
              const setupFailed = (error: Error): void => {
                const failure = body.heldError?.() ?? error;

                pendingStreamSetup?.failOnSocketError?.(
                  failure,
                  makeResponseStreamError('Response stream error', failure),
                );
              };
              const setupClosed = (): void => {
                const held = body.heldError?.();

                if (held !== undefined) {
                  setupFailed(held);
                } else if (!res.complete) {
                  pendingStreamSetup?.failOnSocketError?.(
                    makeResponseStreamError(
                      'Response stream closed during setup',
                    ),
                  );
                }
              };

              try {
                const setup: NonNullable<typeof pendingStreamSetup> = {
                  abort: abortStream,
                  status,
                  headers,
                  didCallFactory: false,
                  isResponseComplete: () => res.complete,
                  failOnSocketError: (
                    error: Error,
                    errorCause: Error = error,
                  ): void => {
                    setup.failOnSocketError = undefined;
                    // Guarded, because this one runs from inside `req.on('error', ...)`.
                    // Every other destroy on this path is in the request's own promise
                    // chain, where a throw is rejected into it; a throw out of an event
                    // handler is the uncaught exception the rest of this file's absorbers
                    // exist to prevent - and a socket already gone can answer
                    // `ERR_SOCKET_CLOSED` from `destroy()` on some runtimes, which is
                    // precisely the state this is reached in.
                    //
                    // A decoding failure is this adapter's own teardown, whether or not the
                    // response had finished arriving: the destroy here is what cuts an
                    // upload still running on a connection that was otherwise fine. Any
                    // other failure - a socket error, a response cut short - is the
                    // connection failing on its own, and an upload still running on it is
                    // reported as it is for a buffered body.
                    // The factory's signal after the settle: a cleanup listener the factory
                    // added that cancels the request cannot stand in for the failure. The
                    // teardown run first, under its guard.
                    settleStreamFailure(
                      () => {
                        if (isDecodeFailure(error)) {
                          tearDownAfterResponse();
                        } else {
                          releaseConnectionAfterResponse();
                        }
                      },
                      () => {
                        settleResponse(
                          streamErrorResponse(
                            'stream_response_error',
                            errorCause,
                          ),
                        );
                      },
                      abortStream,
                    );
                  },
                };

                pendingStreamSetup = setup;
                // Already cancelled: the factory is not asked to open a sink nothing will
                // write to, and the status and headers that arrived are kept, so the
                // client stores the cookies.
                if (answerAbortIfRead()) {
                  return;
                }
                // Response-side termination may never emit a request-side error.
                // Listen before awaiting caller code so a stalled factory cannot hide it.
                res.once('error', setupFailed);
                res.once('aborted', setupClosed);
                res.once('close', setupClosed);
                // And the decoded body's own failure: a corrupt body that finished
                // arriving fails in decoding after the raw response's last event, so
                // setup would hear of it from nothing and an async factory would wait
                // until the timeout - or for ever with none.
                stopWatchingDecodeFailure = body.onFailure?.(setupFailed);
                // Called from a microtask, not from the response event's own turn: a sink
                // the factory fails before handing it over - `destroy(error)`, sync or
                // before an async factory's first `await` - emits that error on a
                // `nextTick`, and Node and Bun run those only once the microtasks queued
                // ahead of them are done. From here, the continuation that attaches this
                // request's listener is one of them; from the event's own turn the error
                // would go first, to no listener at all - an uncaught exception.
                await Promise.resolve(undefined);
                // Cancelled, timed out, or the response failed meanwhile: the factory is
                // not asked for a sink nothing will write to.
                if (answerAbortIfRead()) {
                  return;
                }
                setup.didCallFactory = true;
                const returned = request.streamResponse(
                  {
                    status,
                    // A copy, arrays too: the record is the response's own, delivered
                    // with it and read by the cookie jar, so a factory that writes into
                    // it - a `set-cookie` added - changes neither.
                    headers: copyHeaderRecord(headers),
                    url: request.requestURL,
                    attempt: request.attemptNumber ?? 1,
                    requestID: request.requestID ?? '',
                  },
                  { signal: streamAbort.signal },
                );
                const pending = adoptResult(returned);
                if (pending instanceof UnreadableReturn) {
                  // Match await's rejection reason, as RetryRunner does: the factory's
                  // own error, not the wrapper describing it, becomes the setup failure
                  // the caller sees on `error.cause`.
                  throw pending.cause;
                }
                if (pending !== undefined) {
                  writable = (await pending).value as
                    WritableLike | null | StreamResponseCancel;
                } else {
                  // Not adopted again, and no turn added: the one before the call above
                  // is a sync factory's handoff, so its listeners attach in that turn.
                  writable = returned as
                    WritableLike | null | StreamResponseCancel;
                }

                // While the setup is still pending: an abort read now, the factory's own
                // sync code having flipped it included, is one during setup. The sink it
                // handed over is closed by the abort check after this setup settles.
                answerAbortIfRead();

                // A factory that forgot its `return` hands back `undefined`, which is neither
                // a cancel nor a sink. Refused here, as a setup failure of the factory's own,
                // rather than let through to `streamResponseBody`: there its first use would
                // throw inside a promise executor and reach the caller as a retryable error,
                // calling the factory again on every attempt, each leaving its connection
                // open. The same goes for an object that is neither a cancel object nor
                // something with callable `write` and `end` - `{}`, or `{ cancel: false }` -
                // which would get as far as the first `write` and settle as a
                // `stream_write_error` on a 2xx, blaming the sink for the factory's mistake.
                isCancelReturn =
                  writable !== null && isStreamResponseCancel(writable);
                if (
                  writable !== null &&
                  !isCancelReturn &&
                  !isWritableShaped(writable)
                ) {
                  throw new TypeError(
                    'streamResponse factory must return a writable, null, or ' +
                      `{ cancel: true }, but returned ${describeFactoryReturn(writable)}`,
                  );
                }
              } catch (error) {
                // Cleared here as well as in `finally`, ahead of the teardown: aborting the
                // stream signal runs the factory's listeners, and an abort they raise on
                // the request's own signal is not one that landed mid-setup.
                pendingStreamSetup = undefined;
                // Factory threw — non-retryable setup error, equivalent to an
                // interceptor throw. Destroy the request, propagate it as a setup failure,
                // then abort the stream signal so any partial cleanup listeners run.
                // The factory's signal after the reject: a cleanup listener that cancels
                // the request cannot stand in for the factory's error. The teardown
                // run first, under its guard.
                settleStreamFailure(
                  tearDownAfterResponse,
                  () => {
                    failRequest(
                      markStreamFactoryError(error, req, request.headers, {
                        status,
                        headers,
                      }),
                    );
                  },
                  abortStream,
                );
                return;
              } finally {
                pendingStreamSetup = undefined;
                res.removeListener('error', setupFailed);
                res.removeListener('aborted', setupClosed);
                res.removeListener('close', setupClosed);
                stopWatchingDecodeFailure?.();
              }

              // The request may have been cancelled, timed out or lost its socket while
              // an async factory was still setting up its sink. In that case the outer
              // promise has already settled through the abort listener or the setup's
              // `failOnSocketError`; close the newly created writable and stop here. This
              // is the one exit between the factory returning and `streamResponseBody`
              // attaching its listeners that holds a writable - the others hold `null`, a
              // cancel object, or nothing - so it is the one that must cover the
              // writable's `'error'` itself: see `discardUnstreamedWritable`.
              if (streamAbort.signal.aborted) {
                if (writable && !isCancelReturn) {
                  discardUnstreamedWritable(writable as WritableLike);
                }

                return;
              }

              if (writable === null || isCancelReturn) {
                // Factory declined to stream — user-initiated cancel. Reject with an
                // AbortError so the client's cancel path takes over (isCancelled: true),
                // then fire the stream signal so any cleanup listeners wired in the
                // factory run.
                const cancelReason =
                  writable !== null
                    ? readUnknownMember(writable, 'reason')
                    : undefined;

                // The headers the request went out with, as a factory that threw reports
                // them.
                const effectiveHeaders = snapshotEffectiveRequestHeaders(
                  req,
                  request.headers,
                );
                // A teardown that throws is reported, and the decline still answers.
                runTeardownGuarded(tearDownAfterResponse);
                const abortErr = makeAbortError(
                  'Request cancelled by streamResponse factory',
                );
                // Hidden, as the tags beside it are: the caller's reason is not carried
                // into `JSON.stringify`, `Object.keys` or a spread of the error. With it,
                // the answer it declined, so its `Set-Cookie` is still stored, and the
                // headers that were sent, for the observers.
                defineHiddenTags(abortErr, {
                  [STREAM_FACTORY_CANCEL_KEY]: cancelReason ?? true,
                  [STREAM_ABORT_STATUS_KEY]: status,
                  [STREAM_ABORT_HEADERS_KEY]: headers,
                  [EFFECTIVE_REQUEST_HEADERS_KEY]: effectiveHeaders,
                });
                failRequest(abortErr);
                // After the reject, as for a factory that threw.
                abortStream();
                return;
              }

              // A sink from here on: neither `null` nor a cancel, and checked for shape.
              const sink = writable as WritableLike;

              const streaming = {
                status,
                headers,
                writable: sink,
                abortStream,
              };
              activeResponseStream = streaming;

              const totalBytes = declaredBodyLength(headers, isDecoded) ?? 0;

              // Answered in the same turn the stream ends, not after an `await`: an abort
              // in between would find the stream still active and answer a finished
              // body as aborted, running the factory's cleanup on it. Nothing here for a
              // stream the abort listener already took: it answered the request, and
              // destroyed the sink once.
              // Whether it answered the request as delivered: not for a stream the abort
              // listener already took, nor for a failure.
              const answerStreamResult = (
                streamResult: StreamResponseBodyResult,
              ): boolean => {
                if (activeResponseStream !== streaming) {
                  return false;
                }

                activeResponseStream = undefined;

                if (streamResult === true) {
                  settleResponse({
                    status,
                    headers,
                    body: null,
                    isStreamed: true,
                  });
                  return true;
                }

                // Body streaming failure after headers (disk full, writable
                // destroyed, upstream socket reset, etc.)
                //
                // The server already returned a real 2xx response, so retries are no
                // longer safe: the caller's sink may already contain partial bytes.
                // We therefore preserve the real HTTP status and resolve with
                // isStreamError rather than throwing/retrying.
                //   - The stream signal fires so factory cleanup listeners run
                //   - Non-retryable once streaming has started
                // The factory's signal after the settle, as every teardown that runs
                // caller code is: a cleanup listener that cancels the request cannot
                // stand in for the failure. The teardown run first, under its guard.
                //
                // The teardown is this adapter's own for a sink that failed or a body
                // that failed to decode, as it is during the setup. A response the
                // connection cut short - a reset, a parser error - is the connection
                // failing on its own, and an upload still running on it is reported as
                // it is for a buffered body.
                const { cause } = streamResult;
                if (
                  streamResult.code === 'stream_response_error' &&
                  cause.cause === undefined &&
                  requestErrorAfterResponse !== undefined
                ) {
                  // Not enumerable, as `makeResponseStreamError` defines it: a parser
                  // error's `rawPacket` holds the response bytes, which a spread or
                  // `JSON.stringify` of the error would otherwise write into logs.
                  defineHiddenValue(
                    cause,
                    'cause',
                    requestErrorAfterResponse,
                    true,
                  );
                }
                const isConnectionFailure =
                  streamResult.code === 'stream_response_error' &&
                  !(
                    cause.cause instanceof Error && isDecodeFailure(cause.cause)
                  );
                settleStreamFailure(
                  isConnectionFailure
                    ? releaseConnectionAfterResponse
                    : tearDownAfterResponse,
                  () => {
                    settleResponse(
                      streamErrorResponse(streamResult.code, cause),
                    );
                  },
                  abortStream,
                );
                destroyWritableQuietly(sink);
                return false;
              };

              // Pipe the response into the caller's writable. Extracted to a
              // module-level function to keep callback nesting within ESLint's
              // max-nested-callbacks limit. Settles with true on success, or the
              // writable error when the local sink fails (disk full, etc.).
              await streamResponseBody(
                body,
                sink,
                totalBytes,
                streamAbort.signal,
                guardedDownloadProgress,
                answerStreamResult,
              );

              return;
            }

            // --- Normal buffered response ---

            // Settles the buffered response with `response`, letting it go first. With
            // `shouldTearDown`, the response is torn down between the two - its socket,
            // and any decoder still inflating it - as for a body whose rest is not read,
            // so the rest is neither read nor decoded into nothing: let go before the
            // teardown, so nothing the teardown sets off answers it first. Without it, for
            // a body whose stream has already ended or failed, nothing is left to tear
            // down.
            const settleBufferedResponse = (
              response: Omit<AdapterResponse, 'effectiveRequestHeaders'>,
              { shouldTearDown }: { shouldTearDown: boolean },
            ): void => {
              activeBufferedResponse = undefined;
              if (shouldTearDown) {
                runTeardownGuarded(tearDownAfterResponse);
              }
              settleResponse(response);
            };

            // A body too large to hold: the server answered, and what failed is taking
            // delivery of what it sent.
            const refuseTooLargeBody = (): void => {
              settleBufferedResponse(
                streamErrorResponse(
                  'response_too_large',
                  // `streamResponse` is only offered where it would help: a factory is
                  // called for a 2xx alone, so any other status is buffered whatever
                  // the request asked for.
                  makeResponseTooLargeError(
                    maxResponseBytes,
                    isSuccessStatus(status),
                  ),
                ),
                { shouldTearDown: true },
              );
            };

            // Refused before a byte is read when the body says up front that it is over
            // the limit, once an abort has had its say below, and the progress total
            // further on - read once, for both.
            const declaredLength = declaredBodyLength(headers, isDecoded);

            activeBufferedResponse = {
              status,
              headers,
            };

            // Aborted before this answer could be read - an abort the listener answered
            // before the response arrived, or a signal that reads as aborted without
            // having dispatched `abort` - is answered by that listener now, as a stream
            // setup answers it (`answerAbortIfRead`): the answer is let go, and no
            // download progress, the bodiless answers' 100% among it, is reported for a
            // request that is already over.
            if (readIsAborted()) {
              answerAbort?.();

              if (activeBufferedResponse === undefined) {
                return;
              }
            }

            if (
              hasBody &&
              declaredLength !== undefined &&
              declaredLength > maxResponseBytes
            ) {
              refuseTooLargeBody();
              return;
            }

            // A bodiless answer, with no body handed over: complete at `0` bytes, as one
            // that ends on its own reports it, and its connection let go.
            const answerBodiless = (): void => {
              guardedDownloadProgress?.(completeProgressEvent(0));

              // Cancelled from that event: the request is already answered.
              if (activeBufferedResponse === undefined) {
                return;
              }

              settleBufferedResponse(
                { status, headers, body: null },
                { shouldTearDown: true },
              );
            };

            // Whether a body is still going out: being written, or written and ended with
            // its last bytes not yet flushed to the socket. Not one whose writer has failed
            // and returned.
            const isUploading = (): boolean =>
              (isWritingBody || req.writableEnded) && !req.writableFinished;

            // A stray `205`'s answer (see below): settled now, its bytes read and dropped
            // until they end. An upload still going out goes on, its writer watched by
            // the stall watchdog, armed now rather than once the answer closes; one whose
            // writer fails tears the connection down with it (see
            // `reportWriteErrorAfterResponse`). The read is bounded by the caller's
            // signal, which ends it as it ends the same read behind a `fetch` answer,
            // and, once the upload has gone out, by `maxResponseBytes` and the same
            // five-second windows: past the limit - as the upload's last bytes go out, or
            // as a byte arrives after them - after a whole window with no bytes, or at
            // the end of the {@link STRAY_205_DRAIN_WINDOWS}th window however the bytes
            // trickle, the connection is let go. The request's timeout stopped with the
            // answer, so nothing else would end a read that a server keeps alive a byte
            // at a time. Bytes past the limit during an upload are dropped as they come,
            // so they cost no memory; `isDeclaredPastLimit` counts a `Content-Length`
            // saying they will pass it as passing it.
            const answerAndDrainStray205 = (
              isDeclaredPastLimit: boolean,
            ): void => {
              guardedDownloadProgress?.(completeProgressEvent(0));

              // Cancelled from that event: the request is already answered.
              if (activeBufferedResponse === undefined) {
                return;
              }

              activeBufferedResponse = undefined;

              let drainedBytes = 0;
              isDrainingAnsweredResponse = true;

              const isPastLimit = (): boolean =>
                isDeclaredPastLimit || drainedBytes > maxResponseBytes;

              // Unset until the windows are armed, and for good when they cannot be.
              let stopDrainWatch: (() => void) | undefined;

              const stopDraining = (): void => {
                stopDrainWatch?.();
                req.off('finish', letGoIfPastLimit);

                if (isDrainingAnsweredResponse) {
                  isDrainingAnsweredResponse = false;
                  releaseAbortListeners();
                }
              };

              const letGoOfConnection = (): void => {
                stopDraining();
                runTeardownGuarded(tearDownAfterResponse);
              };

              // Past the limit once nothing is being uploaded: as a byte arrives, or as the
              // upload's last bytes go out.
              function letGoIfPastLimit(): void {
                if (
                  isDrainingAnsweredResponse &&
                  isPastLimit() &&
                  !isUploading()
                ) {
                  letGoOfConnection();
                }
              }

              // Whether the writer is done with the body: nothing being uploaded, or the
              // request ended with its last bytes not yet flushed. Those bytes may never
              // flush - a server that stopped reading - and the stall watchdog does not
              // watch an ended request, so the windows such an upload runs through count
              // toward the drain's cap; only a quiet window and the limit wait for them.
              const isWriterDone = (): boolean =>
                !isUploading() || req.writableEnded;

              // Read at each window's end, so a window counts only when the upload was
              // already done as it began - not one it ran through until just before its
              // end.
              let wasUploadingAtLastTick = isUploading();
              let wasWriterDoneAtLastTick = isWriterDone();
              // Whole windows run with the writer done, quiet or not.
              let windowsAfterUpload = 0;

              body.on('data', (chunk: Buffer) => {
                if (!isDrainingAnsweredResponse) {
                  return;
                }

                drainedBytes += chunk.length;
                letGoIfPastLimit();
              });
              body.on('end', stopDraining);
              body.on('error', stopDraining);
              body.on('aborted', stopDraining);
              body.on('close', stopDraining);
              req.on('finish', letGoIfPastLimit);

              try {
                stopDrainWatch = watchGraceWindows(
                  (didProgress) => {
                    if (!isDrainingAnsweredResponse) {
                      return false;
                    }

                    // Torn down already, by a teardown or the peer: nothing left to read.
                    if (req.destroyed) {
                      stopDraining();

                      return false;
                    }

                    const isStillUploading = isUploading();
                    const isStillWriterDone = isWriterDone();

                    if (!isStillUploading && isPastLimit()) {
                      letGoOfConnection();

                      return false;
                    }

                    if (isStillWriterDone && wasWriterDoneAtLastTick) {
                      windowsAfterUpload++;

                      const isQuietAfterUpload =
                        !didProgress &&
                        !isStillUploading &&
                        !wasUploadingAtLastTick;

                      if (
                        isQuietAfterUpload ||
                        windowsAfterUpload >= STRAY_205_DRAIN_WINDOWS
                      ) {
                        letGoOfConnection();

                        return false;
                      }
                    }

                    wasUploadingAtLastTick = isStillUploading;
                    wasWriterDoneAtLastTick = isStillWriterDone;

                    return true;
                  },
                  () => drainedBytes,
                );
              } catch {
                // No way to schedule the windows, so nothing would bound the read: the
                // connection is let go now, as a quiet window would let it go, its abort
                // listeners with it.
                letGoOfConnection();
              }

              if (isUploading() && stallWatchdogTimer === undefined) {
                watchForStalledUpload();
              }

              settleResponse({ status, headers, body: null });
            };

            // A `205` has no body (RFC 9110), yet to anything but a `HEAD` Node's parser
            // reads what one carries as a body - it reads none for a `HEAD`, a `204` or a
            // `304`, whatever their `Content-Length` says, so those end on their own and
            // keep their connection. Answered as its headers arrive, as `fetch` answers
            // it, and its bytes read and dropped behind the answer, as `fetch` reads them,
            // so the connection is let go as they end - kept for the next request where it
            // can be - and an upload still going out goes on, as it does after an early
            // `200`. One that says up front its bytes pass `maxResponseBytes` has its
            // connection let go at once, as a body that says so is refused, once nothing
            // is being uploaded on it.
            if (status === 205 && asciiUppercase(request.method) !== 'HEAD') {
              const isDeclaredPastLimit =
                declaredLength !== undefined &&
                declaredLength > maxResponseBytes;

              if (isDeclaredPastLimit && !isUploading()) {
                answerBodiless();
              } else {
                answerAndDrainStray205(isDeclaredPastLimit);
              }

              return;
            }

            // Small chunks copied into shared blocks (see `BodyBytes`): Node emits one
            // `Buffer` per chunk the server sent, and a body sent a byte at a time would
            // otherwise hold an object per byte, far past `maxResponseBytes` in memory.
            const gathered = new BodyBytes(maxResponseBytes);
            let loadedBytes = 0;

            // Deduplication guard — when Content-Length is known and the last
            // `data` chunk fills the body exactly, progress: 1 fires there.
            // The `end` event fires unconditionally afterward, so skip the
            // completion event if the last chunk already reported 100%.
            let didFireDownload100 = false;

            const totalBytes = declaredLength ?? 0;

            // The body failed after the headers arrived: resolve with the real status as
            // a stream error. The first of `'error'`, `'aborted'` and `'close'` answers, as do
            // a body that cannot be joined at `'end'` and a chunk that cannot be kept, for
            // which the rest is not read (`isRestUnread`).
            const settleBufferedStreamError = (
              message: string,
              cause?: Error,
              { isRestUnread = false }: { isRestUnread?: boolean } = {},
            ): void => {
              // The pieces let go, as `'end'` lets them go: an early-ack upload still
              // running keeps this closure alive, and a body that failed part-way - a
              // decoding failure near its end - would be held whole until the upload
              // finishes.
              // Also on the guarded way out, for a response a cancel or timeout already
              // answered: its abort listener cannot reach these.
              gathered.clear();

              if (!activeBufferedResponse) {
                return;
              }

              const error = makeResponseStreamError(
                message,
                cause ?? requestErrorAfterResponse,
              );

              // Torn down when the rest of the body is not read, as for one past the
              // limit.
              settleBufferedResponse(
                streamErrorResponse('stream_response_error', error),
                { shouldTearDown: isRestUnread },
              );
            };

            body.on('data', (chunk: Buffer) => {
              // Nothing kept, or reported, for a response the request no longer has.
              if (activeBufferedResponse === undefined) {
                return;
              }

              loadedBytes += chunk.length;

              // Counted before the chunk is kept, so a body over the limit is never held
              // whole: what was gathered is dropped with it.
              if (loadedBytes > maxResponseBytes) {
                gathered.clear();
                refuseTooLargeBody();
                return;
              }

              // A block that cannot be allocated is a stream error, as a join that fails
              // at `'end'` is: thrown from this listener, it would be an uncaught
              // exception, and the request would never settle. The rest of the body is
              // not read, as for one past the limit.
              try {
                gathered.append(chunk, chunk.length);
              } catch (error) {
                settleBufferedStreamError(
                  'Response body could not be kept',
                  error as Error,
                  { isRestUnread: true },
                );
                return;
              }

              // progress: -1 when Content-Length is absent (chunked transfer,
              // compressed response, etc.) — callers treat -1 as "length unknown".
              const event = byteProgressEvent(loadedBytes, totalBytes);

              // Track whether the final chunk already closed out 100% so the
              // `end` handler can skip a duplicate event.
              if (event.progress === 1) {
                didFireDownload100 = true;
              }

              guardedDownloadProgress?.(event);
            });

            body.on('end', () => {
              // Nothing for a response the request no longer has: a cancel or timeout that
              // landed after the last chunk already failed it, and Node still emits `'end'`.
              // What it gathered is let go, as on every other way out.
              if (activeBufferedResponse === undefined) {
                gathered.clear();
                return;
              }

              // Final 100% download event — skipped when the last `data` chunk
              // already reported it (Content-Length known, body filled exactly).
              // Sent while the response is still the active one, as the `data` handler's
              // is: a cancel from it then fails the request with the answer's status and
              // headers, so its `Set-Cookie` is stored whether or not a Content-Length
              // let the 100% event fire from a chunk.
              if (!didFireDownload100) {
                guardedDownloadProgress?.(completeProgressEvent(loadedBytes));
              }

              // Cancelled from that event: the request is already answered, and the body
              // is not copied for no one.
              if (activeBufferedResponse === undefined) {
                gathered.clear();
                return;
              }

              // Copied once, into a fresh array: `Buffer.concat` and a copy of its result
              // would hold the body twice over. Empty bytes for a body that arrived
              // empty, as FetchAdapter and XHRAdapter hand one over; `null` for an answer
              // with no body (`HEAD`, `204`, `205`, `304`), as they hand that over. One
              // that cannot be joined is a stream error, as a body that failed while
              // arriving is: thrown from this listener, it would be an uncaught exception,
              // and the request would never settle. Kept a `stream_response_error`, and
              // terminal, when it is too large for one array (a `RangeError`, under a
              // `maxResponseBytes` of `Infinity`): as `response_too_large` a retryable
              // status would fetch the same body again. Its message says what would take
              // it instead, where a factory is called - for a 2xx alone.
              let responseBody: Uint8Array | null;
              try {
                responseBody = hasBody ? gathered.bytes() : null;
              } catch (error) {
                settleBufferedStreamError(
                  error instanceof RangeError
                    ? `Response body is too large to hold in one array${isSuccessStatus(status) ? '; use streamResponse' : ''}`
                    : 'Response body could not be joined',
                  error as Error,
                );
                return;
              }

              // The pieces let go once copied: an early-ack upload still running keeps
              // this closure alive, and would hold the body twice over until it finishes.
              gathered.clear();

              settleBufferedResponse(
                { status, headers, body: responseBody },
                { shouldTearDown: false },
              );
            });

            body.on('error', (err: Error) => {
              settleBufferedStreamError('Response stream error', err);
            });

            body.on('aborted', () => {
              settleBufferedStreamError('Response stream aborted');
            });

            body.on('close', () => {
              settleBufferedStreamError(
                'Response stream closed before completion',
              );
            });
          })();
          observeTaskFailure(responseTask, (error: unknown) => {
            // Already answered, so the host channel is the only place the failure can go.
            // Checked before `failRequest`, whose reject is then a no-op but which would
            // still settle the upload with this error and take off the abort listener an
            // early-ack upload still needs. The response's `'close'` handler owns
            // teardown, as it does in `observeTaskFailure`'s recovery, and firing the
            // factory's signal now would run its abort cleanup over a stream that
            // completed.
            if (didSettleRequest) {
              reportCallbackError('NodeAdapter response task', error);

              return;
            }

            // Not retried once a factory's stream is in play, as `settleStreamFailure`
            // does not retry the failure such a throw takes the place of: the factory was
            // called, and its sink may hold part of the body.
            failRequest(
              abortResponseStream === undefined
                ? normalizeError(error)
                : nonRetryableAdapterErrorFrom(error),
            );

            // Every exit the task means to take tears down what it opened. This one - a
            // throw out of code with no `catch` of its own - tears them down here, so the
            // socket is not left open and the factory's cleanup listeners run. Torn down
            // after the reject, so neither can stand in for the failure. The client is
            // told first, once a factory's stream is in play, as `settleStreamFailure`
            // tells it: this throw ended that stream, and a cancel the factory's cleanup
            // listener makes is no stand-in for it.
            if (abortResponseStream !== undefined) {
              notifyStreamFailureSettled(streamFailureSettledListener);
            }
            abortResponseStream?.();
            tearDownAfterResponse();
          });
        }));

        // A socket handed over instead of a response - a `101` the server sent unasked - is
        // not one this adapter can read. Unhandled, Node destroys it and emits neither
        // `'response'` nor `'error'`, so the request would never settle. (`'connect'`, the
        // other handover, comes only for a `CONNECT` request, refused before this.)
        const onSocketHandover = (
          _response: unknown,
          socket: { destroy?: () => void } | undefined,
        ): void => {
          try {
            socket?.destroy?.();
          } catch {
            // The failure below is what the caller needs to see.
          }
          failRequest(protocolSwitchRefusal());
        };
        req.on('upgrade', onSocketHandover);

        // Network / transport errors (DNS failure, connection refused, cert errors)
        req.on('error', (error) => {
          // Abort signal fired before network error — prioritises the abort path. Read
          // guarded: this runs as an emitter listener, where a throw is an uncaught
          // exception and the request never settles. See `readIsAborted`.
          if (readIsAborted()) {
            answerAbortRead();
            return;
          }

          // The server has already answered, so the response path is the one that gets to
          // answer - the same rule the write-failure path follows, reached from
          // the other entry point. An upload-side `EPIPE` / `ECONNRESET` fires *both*:
          // those handlers stand down on `didReceiveResponse`, and were this one to go on
          // resolving a fabricated `{ status: 0, isTransportError: true }` - `resolve` is
          // first-call-wins - then whenever that error lands before the response body is
          // fully in, a real `413` with a truncated body would be replaced by a transport
          // error, its status and the server's explanation thrown away. Against a server
          // that answers `413` and then resets mid-upload, that reads `status: 0`,
          // `read ECONNRESET`.
          //
          // The response side always settles on its own - `'end'`, or the `'error'`,
          // `'aborted'` and `'close'` handlers that answer with the real status and
          // `isStreamError` - so standing down here cannot leave the promise hanging.
          // Reported rather than dropped, and the request torn down once the response has
          // been consumed: see `reportWriteErrorAfterResponse`.
          if (didReceiveResponse) {
            requestErrorAfterResponse = normalizeError(error);

            // Except in the one window where the response side has nobody listening yet:
            // see `pendingStreamSetup`.
            if (
              pendingStreamSetup?.failOnSocketError &&
              !pendingStreamSetup.isResponseComplete()
            ) {
              const failure = normalizeError(error);
              // Reported as a failure the response side sees during setup is.
              pendingStreamSetup.failOnSocketError(
                failure,
                makeResponseStreamError('Response stream error', failure),
              );

              // And the upload failure reported, as it is below for a buffered body.
              if (upload.settle !== null) {
                reportWriteErrorAfterResponse(error);
              }

              return;
            }

            // Only a request whose body writer is still unfinished can have a body write
            // to report. Without this, an ordinary interrupted download - a bodiless GET
            // whose connection resets mid-response, already answered correctly by the
            // `res` handlers with the real status and `isStreamError` - would also be
            // rendered onto the global `'error'` channel and arm a grace deadline for a
            // writer that never existed.
            //
            // `upload.settle`, not `upload.outcome`: the outcome promise is opened for
            // every bodied request and stays set for the life of it, so a POST whose body
            // went out in full and was `end()`-ed, then cut short by a reset while the
            // response was still arriving, would hit the same false positive this guard
            // exists to prevent - and burn the one-shot
            // `didReportWriteErrorAfterResponse` on a writer that has already finished.
            // `settle` is cleared the moment the writer settles, so it reads as exactly
            // "a body write is still outstanding".
            if (upload.settle !== null) {
              reportWriteErrorAfterResponse(error);
            }

            return;
          }

          answerTransportError(error);
        });

        // Wire abort signal — destroy the underlying socket when fired.
        // Reject immediately rather than waiting for the 'error' event; some
        // runtimes (e.g. Bun) do not emit 'error' on req.destroy(), so waiting
        // leaves the promise unsettled. Promise resolution is idempotent, so any
        // subsequent error event is a safe no-op.
        if (request.signal) {
          // One already aborted was refused before the request was made, above.
          const signal = request.signal;

          // Not answered only once: it answers whatever the request holds when it runs, so
          // an abort answered before the response arrived is answered again, by a setup
          // step (`answerAbortIfRead`), for the stream setup that late response starts.
          // Each step is safe to repeat - the first settle stands, and a torn-down request
          // or released body is left as it is.
          const onAbort = (): void => {
            // A factory still setting up has its stream signal fired after the request
            // settles, as an active stream's is below, and before the body is released:
            // a cleanup listener that cancels the request cannot stand in for this abort.
            const setupToAbort = pendingStreamSetup;
            if (activeResponseStream) {
              // Nothing more is decoded for a request that was cancelled or timed out.
              releaseResponseBody?.();
              const { status, headers, writable, abortStream } =
                activeResponseStream;
              activeResponseStream = undefined;
              destroyWritableQuietly(writable);
              // Guarded, as its writable sibling one line up already is, and for the
              // reason the stall watchdog's destroy is: this whole listener runs from an
              // `AbortSignal` event, where a throw is an uncaught exception rather than a
              // rejection into this request's promise - and a socket torn down by the same
              // abort can answer `ERR_SOCKET_CLOSED` from `destroy()` on some runtimes.
              destroyRequestQuietly(req);
              failRequest(
                makeResponseStreamAbortError(
                  req,
                  request.headers,
                  status,
                  headers,
                ),
              );
              // Fired here, not left to `streamResponseBody` to report back: that would
              // hang on a destroyed writable that never calls its `end` callback, and the
              // factory's cleanup would never run. After the reject, as every path that
              // fires it settles first: nothing a cleanup listener does then can stand in
              // for this abort. The client is not told a stream failure settled it, as
              // `settleStreamFailure` tells it: this is a cancel or a timeout.
              abortStream();
              return;
            }

            // Below, the request is destroyed and the body released once the request has
            // settled: destroying the request ends the response, and releasing a decoded
            // body destroys it, and a runtime may emit the response's `'aborted'` or
            // `'close'` at once - which the stream setup's own listener would otherwise
            // answer first, as a stream error.

            // An answer whose body is buffering, or whose stream setup has not called
            // its factory yet: an abort of the response either way - not a failure of a
            // factory that never ran.
            const unreadAnswer =
              activeBufferedResponse ??
              (setupToAbort?.didCallFactory === false
                ? setupToAbort
                : undefined);
            if (unreadAnswer !== undefined) {
              const { status, headers } = unreadAnswer;
              const isBuffering = unreadAnswer === activeBufferedResponse;
              activeBufferedResponse = undefined;
              failRequest(
                makeResponseStreamAbortError(
                  req,
                  request.headers,
                  status,
                  headers,
                  isBuffering
                    ? undefined
                    : 'Request aborted before the streamResponse factory was called',
                ),
              );
              destroyRequestQuietly(req);
              setupToAbort?.abort();
              releaseResponseBody?.();
              return;
            }

            if (setupToAbort) {
              const { status, headers } = setupToAbort;
              const abortErr = makeAbortError(
                'Request aborted during streamResponse setup',
              );
              failRequest(
                markStreamFactoryError(abortErr, req, request.headers, {
                  status,
                  headers,
                }),
              );
              destroyRequestQuietly(req);
              setupToAbort.abort();
              releaseResponseBody?.();
              return;
            }

            // Cancelled before any of it went out (see `wereHeadersSent`): the client is
            // told, once, though a body writer that fails under the cancel answers it here
            // again.
            if (!wereHeadersSent() && !wasAbortReportedUnsent) {
              wasAbortReportedUnsent = true;
              notifySendDispatch(sendDispatchListener, false);
            }
            failRequest(makeRequestAbortError());
            destroyRequestQuietly(req);
            releaseResponseBody?.();
          };

          abortListenerRemovers.push(listenForAbort(signal, onAbort));
          answerAbort = onAbort;

          // Aborted since the check before the request was made - by code that ran while
          // it was (an instrumented `http.request`, say): its event has already fired.
          if (readIsAborted()) {
            onAbort();
            return;
          }
        }

        // 0% upload progress before any bytes leave the process, once a signal already
        // aborted has been refused above: no upload starts for it. One that cancels here
        // reaches the listener above, which destroys the request - or, for a signal that
        // reads as aborted without dispatching `abort`, is answered here as that listener
        // answers it.
        reportUploadProgress({ loaded: 0, total: 0, progress: 0 });

        if (readIsAborted()) {
          answerAbortRead();

          return;
        }

        // A form is read and sized here, once that callback has run - so an entry it adds
        // or removes is sent as the form then holds it - and before any of the request is
        // written: Node sends nothing, its headers included, until the first write. One
        // whose file the caller's code cannot name or size (see `prepareMultipartFormData`)
        // is refused with none of it sent, the request let go of unwritten; a cancel that
        // code makes is answered as the cancel, whether or not it then throws.
        let preparedForm: PreparedMultipart | undefined;
        let boundary = '';
        if (classifiedBody?.kind === 'form') {
          boundary = generateMultipartBoundary();
          try {
            preparedForm = prepareMultipartFormData(
              classifiedBody.body,
              boundary,
            );
          } catch (error) {
            if (readIsAborted()) {
              answerAbortRead();
              return;
            }

            notifySendDispatch(sendDispatchListener, false);
            failRequest(error as Error);
            destroyRequestQuietly(req);
            return;
          }

          if (readIsAborted()) {
            answerAbortRead();
            return;
          }
        }

        if (req.destroyed) {
          return;
        }

        const onBodyWriteFailure = (error: unknown): void => {
          endBodyWrite(error);

          // The abort path first, the same priority `req.on('error')` gives it: a
          // caller tearing its own request down - or a per-attempt timeout doing it -
          // parks the writer's rejection here too, and against an endpoint that answers
          // early (a `413`, a redirect, an early `2xx`) `didReceiveResponse` is already
          // true, so without this every cancelled upload would put a spurious transport
          // failure on the host's global `'error'` channel for a teardown that was asked
          // for. The outcome is settled above either way; `failRequest` is
          // first-call-wins, so the abort listener's own answer stands where it got there
          // first.
          //
          // Read guarded, as `req.on('error')` reads it, so the write failure is reported
          // below rather than escaping to `observeTaskFailure`. See `readIsAborted`.
          if (readIsAborted()) {
            answerAbortRead();

            return;
          }

          // See `didReceiveResponse`: the server has already answered, so the
          // write failing is how that answer arrived, not a transport failure
          // to report over it. The response path resolves with the real status.
          // Said rather than dropped, and the leftovers cleaned up: see
          // `reportWriteErrorAfterResponse`.
          if (didReceiveResponse) {
            reportWriteErrorAfterResponse(error);

            return;
          }

          destroyRequestQuietly(req);

          // A body source that did not match its size is the caller's value, and reads the
          // same again: thrown as the non-retryable error it is tagged as, not settled as a
          // transport failure to retry.
          if (
            readUnknownMember(error, NON_RETRYABLE_HTTP_ADAPTER_ERROR_FLAG) ===
            true
          ) {
            failRequest(normalizeError(error));

            return;
          }

          settleResponse({
            // No isRetryable veto: that would stop retrying an idempotent
            // PUT or DELETE. Delivery is unproven rather than disproven, so
            // nothing is claimed and the client's method rule decides.
            status: 0,
            isTransportError: true,
            headers: {},
            body: null,
            errorCause: normalizeError(error),
          });
        };

        // Both body shapes finish the same way. Finalization can throw even after every
        // body write succeeded, so the one-shot upload outcome stays pending until it can
        // include that failure.
        // The request the body writers write to, telling `hasStartedSending` of the first
        // `write()`: a header the writer sets before it - a form's `Content-Type` - sends
        // nothing. Each write first checks the signal, so a cancel whose `abort` event
        // this request did not hear - stopped by a listener added before its own, on a
        // signal that does not honor `addAbortListener`'s option - writes no more of the
        // body: the writer fails with the abort, which `onBodyWriteFailure` answers.
        const bodyWritable: RequestBodyWritable = {
          setHeader: (name, value) => {
            req.setHeader(name, value);
          },
          write: (data, callback) => {
            if (readIsAborted()) {
              throw makeAbortError();
            }

            hasStartedSending = true;
            return req.write(data, callback);
          },
          once(event: 'close' | 'error', listener: (error: Error) => void) {
            req.once(event, listener);
            return this;
          },
          off(event: 'close' | 'error', listener: (error: Error) => void) {
            req.off(event, listener);
            return this;
          },
          get destroyed() {
            return req.destroyed;
          },
        };

        // The progress the body writers report, each report followed by a check of the
        // signal. A cancel made from that callback, whose `abort` event this request did
        // not hear (see `bodyWritable`), fails the writer there - before it waits on a
        // form's file for the next chunk, a read that may never answer - rather than at
        // its next write.
        const reportWrittenProgress = (event: AdapterProgressEvent): void => {
          reportUploadProgress(event);
          if (readIsAborted()) {
            throw makeAbortError();
          }
        };

        // A cancel from the last progress callback - an empty body's 100%, which comes
        // before anything is written - whose `abort` event a listener added before this
        // request's stopped is answered before `end()`, rather than sent.
        const runBodyWrite = (write: () => Promise<void>): void => {
          beginBodyWrite();

          const writeTask = (async (): Promise<void> => {
            await write();
            if (readIsAborted()) {
              throw makeAbortError();
            }
            hasStartedSending = true;
            req.end();
            endBodyWrite();
          })();
          observeTaskFailure(writeTask, onBodyWriteFailure);
        };

        // Write request body - by the classification that opened its outcome above, so a
        // body written here always has one.
        if (preparedForm !== undefined) {
          // FormData → multipart/form-data with exact Content-Length so upload
          // progress is length-computable (not chunked-transfer guesswork). Written as it
          // was prepared above.
          const form = preparedForm;

          runBodyWrite(() =>
            serializeMultipartFormData(
              form,
              bodyWritable,
              boundary,
              reportWrittenProgress,
              (isWaiting) => {
                if (isWaiting) {
                  sourceWaitSince = performance.now();
                  sourceStallSince ??= sourceWaitSince;
                } else {
                  sourceWaitSince = undefined;
                  sourceWaitEndedAt = performance.now();
                }

                notifyUploadSourceWait(uploadSourceWaitListener, isWaiting);
              },
              // Before a file is opened, and before each read of it. A cancel this
              // request did not hear (see `bodyWritable`) - made since the last check,
              // from a microtask the progress callback queued, say - fails the writer
              // before it opens the file or waits on a read that may never answer.
              () => {
                if (readIsAborted()) {
                  throw makeAbortError();
                }
              },
            ),
          );
        } else if (classifiedBody?.kind === 'bytes') {
          // String or Uint8Array body — write in chunks so upload progress fires
          // at meaningful granularity rather than one giant 100% event at the end.
          const body = classifiedBody.body;
          // The client's own bytes, marked as its copy, are written as they are: nothing
          // else holds them (see `markClientOwnedBody`). Any other request's - one this
          // adapter is driven with directly - are copied here, before `send()` first
          // awaits, so a change the caller makes after the call does not reach the wire.
          const bytes =
            typeof body === 'string'
              ? Buffer.from(body, 'utf8')
              : isOwnedBody
                ? viewBytesOf(body)
                : plainBodyBytes(body);

          req.setHeader('Content-Length', bytes.length.toString());

          runBodyWrite(() =>
            writeRequestBodyChunked(bytes, bodyWritable, reportWrittenProgress),
          );
        } else {
          // No body (any other was refused above) — fire 100% upload immediately and end
          // the request. (A caller's `Content-Length` has been taken off the request; see
          // `dropBodilessContentLength`.)
          // Node's `http` frames it with `Content-Length: 0` itself for most methods; set
          // here, the same header, so the effective headers reported show it once it is
          // sent. A cancel from the 100% callback, before `end()` sends anything, reports
          // the client's headers (see `wereHeadersSent`).
          if (isBodilessContentLengthSent(asciiUppercase(request.method))) {
            req.setHeader('Content-Length', '0');
          }
          reportUploadProgress(completeProgressEvent(0));
          // Cancelled from that callback, with its `abort` event stopped before this
          // request's listener (see `answerAbortRead`): not sent.
          if (readIsAborted()) {
            answerAbortRead();
            return;
          }
          hasStartedSending = true;
          req.end();
        }
      } catch (error) {
        // This adapter's own refusal goes out as it is; anything else may be the caller's
        // (a header value's `toString`, a hostile signal) and goes out on a carrier.
        if (
          readUnknownMember(error, NON_RETRYABLE_HTTP_ADAPTER_ERROR_FLAG) ===
          true
        ) {
          throw error;
        }

        throw nonRetryableAdapterErrorFrom(error);
      }
    });
    return await operation.catch((error: unknown) => {
      // The one rejection path the executor's own handlers cannot see: a `Promise`
      // executor rejects on a synchronous throw too, and `httpModule.request`,
      // `Buffer.from` and `req.setHeader` can all raise one after the outcome promise has
      // been opened. Re-thrown unchanged apart from the tag, so classification upstream is
      // untouched.
      if (requestForCleanup !== undefined) {
        destroyRequestQuietly(requestForCleanup);
      } else {
        // No request was made - `http.request` threw on its arguments, or the executor
        // failed before calling it - so none of it went out.
        notifySendDispatch(sendDispatchListener, false);
      }
      throw settleRequestBodyForThrow(normalizeError(error));
    });
  }
}

/**
 * `send` as the class defined it, read once when the module loads: read from the
 * prototype as each adapter is constructed, a wrapper installed there first - by
 * instrumentation, say - would be taken for the class's own and handed the request's
 * bytes uncopied, free to change what a retry or a replay sends.
 */
const DEFINED_SEND: unknown = Reflect.get(NodeAdapter.prototype, 'send');

/**
 * Listens for `signal`'s abort, and returns what stops it listening. Through
 * `events.addAbortListener`, so a listener added before it that calls
 * `stopImmediatePropagation()` does not keep the request from hearing a cancel - one that
 * came mid-upload would otherwise leave the rest of the body to be written.
 *
 * `addAbortListener` is handed a view of the signal that reads `aborted` as `false` and
 * passes its listener, with the option that keeps it from being stopped, to the signal's
 * own `addEventListener`. It would otherwise read `signal.aborted` itself, and answer a
 * signal whose `aborted` reads truthy from a microtask without listening for the real
 * abort - a native signal with an own `aborted` of `'false'`, say. Reading the signal's
 * state is left to the request, which checks for an abort already in place itself, so
 * this needs no `AbortSignal` of its own realm: a signal from the host of a `vm` context
 * is heard the same way. Once stopped, it is not told of an abort.
 */
function listenForAbort(signal: AbortSignal, listener: () => void): () => void {
  let isListening = true;
  const onAbort = (): void => {
    if (isListening) {
      listener();
    }
  };

  const unabortedView = {
    aborted: false,
    addEventListener: (
      type: string,
      callback: () => void,
      options?: AddEventListenerOptions,
    ): void => {
      signal.addEventListener(type, callback, options);
    },
    removeEventListener: (type: string, callback: () => void): void => {
      signal.removeEventListener(type, callback);
    },
  };

  const listening = addAbortListener(
    unabortedView as unknown as AbortSignal,
    onAbort,
  );

  return () => {
    isListening = false;
    listening[Symbol.dispose]();
  };
}

/**
 * The request line's target: the path and query, as `fetch` and browsers send them. An
 * empty query (`/search?`) keeps its `?`, which `urlToHttpOptions` drops, as `search`
 * reads `''` for it: the target sent is the one the URL - and any signature over it -
 * names.
 */
function requestTarget(url: URL): string {
  if (url.search !== '') {
    return url.pathname + url.search;
  }

  const hashIndex = url.href.indexOf('#');
  const withoutHash =
    hashIndex === -1 ? url.href : url.href.slice(0, hashIndex);
  return withoutHash.endsWith('?') ? `${url.pathname}?` : url.pathname;
}

/**
 * Whether `response` says its connection closes after it: `Connection: close`, an HTTP/1.0
 * answer without `Connection: keep-alive`, as Node's parser reads it, or a body only the
 * connection's close can end (RFC 9112 §6.3) - one with neither a `Content-Length` nor a
 * `Transfer-Encoding` (a `205` among them, which the parser reads to the close though it
 * names no content), or one whose `Transfer-Encoding` does not end in `chunked`.
 */
function isAnswerClosingConnection(
  response: http.IncomingMessage | undefined,
  method: string,
): boolean {
  if (response === undefined) {
    return false;
  }

  const status = response.statusCode ?? 0;
  const transferEncoding: unknown = response.headers['transfer-encoding'];
  const canHaveBody =
    hasResponseBody(method, status) ||
    (status === 205 && asciiUppercase(method) !== 'HEAD');

  if (transferEncoding === undefined) {
    if (response.headers['content-length'] === undefined && canHaveBody) {
      return true;
    }
  } else if (
    canHaveBody &&
    (typeof transferEncoding === 'string' || Array.isArray(transferEncoding)) &&
    headerListTokens(transferEncoding as string | string[])
      .map(asciiLowercase)
      .at(-1) !== 'chunked'
  ) {
    return true;
  }

  const connection: unknown = response.headers.connection;
  const tokens =
    Array.isArray(connection) || typeof connection === 'string'
      ? headerListTokens(connection as string | string[]).map(asciiLowercase)
      : [];

  if (tokens.includes('close')) {
    return true;
  }

  return response.httpVersion === '1.0' && !tokens.includes('keep-alive');
}

/**
 * Calls `onWindow` at the end of every {@link UPLOAD_STALL_GRACE_MS} window for as long
 * as it answers `true`, telling it whether `readProgress`, when given, moved during that
 * window. The timer never keeps the process up. Returns a function that stops it, safe to
 * call from `onWindow` and more than once.
 */
function watchGraceWindows(
  onWindow: (didProgress: boolean) => boolean,
  readProgress: () => number = () => 0,
): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let isStopped = false;

  const arm = (): void => {
    const progressAtStart = readProgress();

    timer = setTimeout(() => {
      timer = undefined;

      if (
        !isStopped &&
        onWindow(readProgress() !== progressAtStart) &&
        !isStopped
      ) {
        arm();
      }
    }, UPLOAD_STALL_GRACE_MS);
    timer.unref?.();
  };

  arm();

  return (): void => {
    isStopped = true;

    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };
}

// ---------------------------------------------------------------------------
// Streaming pipe helper
// ---------------------------------------------------------------------------

// Extracted to module scope so its internal callback nesting starts from 1,
// keeping each level within ESLint's max-nested-callbacks limit of 3.
//
// Settles with true when the response body was fully written to the writable, or the
// underlying streaming failure when delivery fails after headers (disk full,
// writable destroyed, upstream response stream error, etc.) - handed to `onSettled`
// in the turn it is decided, then resolved. The caller maps that error into
// isStreamError rather than throwing, so the real HTTP status is preserved and the
// failure stays non-retryable once streaming has started.
async function streamResponseBody(
  res: ResponseBodySource,
  writable: WritableLike,
  totalBytes: number,
  stopSignal: AbortSignal,
  onProgress: ((e: AdapterProgressEvent) => void) | undefined,
  onSettled: (result: StreamResponseBodyResult) => boolean,
): Promise<StreamResponseBodyResult> {
  return await new Promise((resolve, reject) => {
    let loadedBytes = 0;
    // Every byte handed to `write`, whether or not its optional callback is ever called:
    // a sink that reports failure by `'error'` alone never calls it, and the terminal
    // event below, sent once `end` has called back clean, would read only the callbacks'
    // count and say `loaded: 0` for a body the sink had taken whole.
    let handedBytes = 0;

    let isPaused = false;
    let isSettled = false;
    let didReceiveEnd = false;
    // Whether `end` has been called on the sink: later than `didReceiveEnd` while a write
    // promise is still running (see `isEndWaitingOnWrites`).
    let didCallEnd = false;
    // Whether `onWritableDrain` is attached. A sink whose `on('drain', ...)` threw has no
    // way to say it is ready again, so its backpressure is not honoured: the response is
    // not paused for a `'drain'` nothing would deliver.
    let hasDrainChannel = false;

    const cleanup = (): void => {
      // Before the removal, and on *every* settle path, the `write`/`end` failure paths
      // among them. `cleanup` takes `onWritableError` off unconditionally, so
      // the moment it runs the writable has no `'error'` listener of ours left - and an
      // `'error'` event with no listener is an uncaught exception that ends the process.
      // (A writable with no removal method is the one shape this does not cover, and
      // does not need to: `absorbPendingWritableError` puts the permanent fan-out listener
      // from `attachWritableListener` on it instead, where it is not on already, and that
      // listener stays on the writable whatever this request does, so the `'error'`
      // channel is never unhandled there.
      // A late error reaches it with no request registered and is reported through the
      // host error reporter, as the absorber would report it.)
      //
      // Those failure paths are the ones where a `write`/`end` error makes the late error
      // obvious, and relying on them alone would leave the ordinary paths
      // uncovered: `settle(true)` on success, and all four response-side settles. A real
      // `fs.WriteStream` closes its descriptor asynchronously *after* `'finish'`, so
      // streaming a 200 to a file, then having `fs.close(fd)` fail with `EIO` or
      // `ENOSPC`, emits `'error'` into exactly that gap. Nothing about that path throws,
      // so nothing about it looks like it needs an absorber.
      //
      // The one call each settle path needs, as every one runs `cleanup`, and before the
      // `'error'` listener below is detached. Keyed on the writable through a `WeakMap`,
      // it extends the window of an absorber already attached rather than adding a
      // second, and the absorber takes itself back off on delivery or on `'close'`.
      absorbPendingWritableError(writable);

      detachWritableListener(writable, 'drain', onWritableDrain);
      detachWritableListener(writable, 'error', onWritableError);
      detachWritableListener(writable, 'close', onWritableClose);

      res.off('data', onResponseData);
      res.off('end', onResponseEnd);
      res.off('error', onResponseError);
      res.off('aborted', onResponseAborted);
      res.off('close', onResponseClose);
      stopSignal.removeEventListener('abort', onStop);
    };

    // Whether `result` was answered as delivered (see `answerStreamResult`): not when the
    // stream had settled already, when the abort listener had taken it, or when
    // answering it threw and rejected the stream instead.
    const settle = (result: StreamResponseBodyResult): boolean => {
      if (isSettled) {
        return false;
      }

      isSettled = true;
      cleanup();
      // In this turn, before the promise's continuation: see `answerStreamResult`. Run
      // from a writable's or the response's own event, where a throw would be an
      // uncaught exception: one is the promise's rejection instead, which the caller's
      // task failure handling answers as it answers any throw of its own.
      let isDelivered: boolean;
      try {
        isDelivered = onSettled(result);
      } catch (error) {
        reject(normalizeError(error));
        return false;
      }
      resolve(result);
      return isDelivered;
    };

    // Register the drain handler once at this level (depth 2) rather than
    // inside the data callback (depth 3+). Uses a flag instead of a one-shot
    // .once() to handle spurious drains gracefully.
    const onWritableDrain = (): void => {
      if (isPaused) {
        isPaused = false;
        // Still held for a write promise not yet fulfilled (see `observeSinkReturn`).
        if (pendingWriteReturns === 0) {
          res.resume();
        }
      }
    };

    // Writable write failure (disk full, closed stream, etc.) resolves the
    // original error instead of rejecting so the caller can return the real
    // HTTP status code in an isStreamError response rather than surfacing a
    // thrown error.
    const onWritableError = (error: Error): void => {
      // Claimed before `settle`, which runs `cleanup` and can let the absorber see this
      // same event.
      claimWritableError(writable, error);

      // Normalized like every other failure path in this function. The parameter is typed
      // `Error` because `WritableLike` declares the listener that way, but the value is
      // whatever the writable emitted, and a hand-written one is under no obligation to
      // emit an `Error` at all - so left raw, this would be a route by which a
      // non-`Error` could reach `AdapterResponse.errorCause`, which also declares an
      // `Error`.
      settle({
        code: 'stream_write_error',
        cause: normalizeError(error),
      });
    };

    // A writable that closes with no error before the body is through - destroyed by
    // its owner, a proxied client that went away - would otherwise leave a response
    // paused for backpressure waiting on a `'drain'` that never comes, and the request
    // open until its timeout, or forever with none.
    //
    // Once `end` has been called - not merely once the response ended, as `end` waits
    // on a write promise still running - it is still a failure when the writable says it
    // did not finish: a Node stream destroyed with writes still queued calls neither those
    // writes' callbacks nor `end`'s, so the `end` callback never comes to answer. A sink
    // that does not track `writableFinished` is left to its `end` callback - the docs
    // ask a hand-written one to emit `'close'` when it is finished, and it may do so
    // before calling that callback.
    const onWritableClose = (): void => {
      if (didCallEnd) {
        const finished = readUnknownMember(writable, 'writableFinished');

        if (finished === true || typeof finished !== 'boolean') {
          return;
        }
      }

      settle({
        code: 'stream_write_error',
        cause: new Error(
          'Writable closed before the response body was fully written',
        ),
      });
    };

    // A hand-written sink whose `write` or `end` is `async` reports a failure as the
    // promise it returns rejecting, not through the callback or `'error'`: that rejection
    // fails the download as one through the callback does, rather than leaving a
    // truncated body delivered and the rejection unhandled. So the download is delivered
    // only once every promise `write` or `end` returned has fulfilled
    // (`pendingSinkReturns`, counted from before `end` is called, as its callback may
    // come from inside it). `end`'s callback is still what says the sink is finished, as
    // a Node stream's is: an `async` `end` may hand it to an inner stream that is still
    // closing, so its promise fulfilling says nothing about that. The attempt timeout
    // bounds a promise or a callback that never comes.
    //
    // A promise `write` returns is also backpressure, as an `await` on each write would
    // make it: the response is paused until it fulfils (`pendingWriteReturns`), so writes
    // reach the sink one at a time and in order, and `end` is called only once every
    // write has fulfilled (`isEndWaitingOnWrites`), never over one still running.
    let pendingSinkReturns = 0;
    let pendingWriteReturns = 0;
    let isEndWaitingOnWrites = false;
    let isEndDelivered = false;

    const deliverIfWritesDone = (): void => {
      if (isEndDelivered && pendingSinkReturns === 0 && settle(true)) {
        // Settled first: the body is delivered, so a cancel the 100% event makes finds
        // the stream finished - its factory's signal does not fire over a whole body, as
        // the docs promise - and is the client's late cancel, not this stream's abort.
        // Then the 100% download progress, which no chunk sends.
        onProgress?.(completeProgressEvent(handedBytes));
      }
    };

    const failSinkReturn = (error: unknown): void => {
      if (isSettled) {
        return;
      }

      claimWritableError(writable, error);
      settle({
        code: 'stream_write_error',
        cause: normalizeError(error),
      });
    };

    const onWriteReturnFulfilled = (): void => {
      pendingWriteReturns--;
      if (pendingWriteReturns !== 0 || isSettled) {
        return;
      }

      if (isEndWaitingOnWrites) {
        isEndWaitingOnWrites = false;
        endSink();
      } else if (!isPaused) {
        res.resume();
      }
    };

    /**
     * Whether `returned` is a promise the adapter now waits on. `onFulfilled` runs when it
     * fulfils, before the adapter moves on. One whose `then` cannot be read fails the
     * download as a rejection would, with the error reading it threw, as `await` rejects
     * with it: it is no plain value the sink returned.
     */
    const observeSinkReturn = (
      returned: unknown,
      kind: 'write' | 'end',
      onFulfilled: () => void = noop,
    ): boolean => {
      const pending = adoptResult(returned);
      if (pending === undefined) {
        return false;
      }
      if (pending instanceof UnreadableReturn) {
        failSinkReturn(pending.cause);
        return true;
      }

      pendingSinkReturns++;
      if (kind === 'write') {
        pendingWriteReturns++;
      }

      void pending
        .then(
          () => {
            pendingSinkReturns--;
            onFulfilled();
            if (kind === 'write') {
              onWriteReturnFulfilled();
            }
            deliverIfWritesDone();
          },
          (error: unknown) => {
            pendingSinkReturns--;
            if (kind === 'write') {
              pendingWriteReturns--;
            }
            failSinkReturn(error);
          },
        )
        .then(noop, noop);

      return true;
    };

    const onResponseData = (chunk: Buffer): void => {
      if (isSettled) {
        return;
      }

      // Read as `pipe()` reads it: `false` asks for a pause until `'drain'`, and a promise
      // holds the response until it fulfils (see `observeSinkReturn`). A hand-written sink
      // may return nothing, and pausing for that would wait on a `'drain'` it never emits.
      let canContinue: unknown;
      handedBytes += chunk.length;
      // Marked before the write, and cleared below unless it asks for a pause: a sink that
      // returns `false` may emit `'drain'` from inside `write`, before it returns, and
      // `onWritableDrain` must see that the pause it undoes has been asked for.
      isPaused = true;

      // A chunk is written once `write`'s callback reports it, or the promise `write`
      // returned fulfils, whichever comes first: an async sink need not call the callback.
      let isCounted = false;
      const countWritten = (): void => {
        if (isCounted || isSettled) {
          return;
        }

        isCounted = true;
        loadedBytes += chunk.length;

        // progress: -1 when Content-Length is absent — callers treat -1 as
        // "length unknown". The 100% event is the end's, sent once the body is
        // delivered (see below), never this chunk's: a cancel from it then finds the
        // stream finished, not one to abort over a sink still ending.
        const event = byteProgressEvent(loadedBytes, totalBytes);

        if (event.progress !== 1) {
          onProgress?.(event);
        }
      };

      try {
        canContinue = writable.write(chunk, (error) => {
          if (isSettled) {
            return;
          }

          // `write`'s callback is a failure channel in its own right, as `WritableLike`
          // says: a write fails "either through the callback given to `write`/`end` or as
          // an `'error'` event". Dropping the error here would leave a hole in the set of
          // signals this function honours - `end`'s callback and `errored` - and settle a
          // truncated download as a success for a writable that reports only this way. A
          // real Node stream also emits `'error'`, and `settle` is idempotent, so the two
          // cannot both take effect. That event, arriving on the next tick once `settle`
          // has detached the `'error'` listener, meets the absorber `cleanup` attaches.
          if (error) {
            claimWritableError(writable, error);
            settle({
              code: 'stream_write_error',
              cause: normalizeError(error),
            });

            return;
          }

          countWritten();
        });
      } catch (error) {
        // The throw came out of `write`, which means the stream is being torn down and
        // its own `error` event is still on the way - carrying this same object, which is
        // why it is claimed here rather than left for the absorber to report again.
        claimWritableError(writable, error);
        settle({
          code: 'stream_write_error',
          cause: normalizeError(error),
        });
        return;
      }

      const isWriteAsync = observeSinkReturn(
        canContinue,
        'write',
        countWritten,
      );

      // `isSettled` as well as the backpressure signal. `WritableLike` allows a write to
      // fail through the callback given to `write`, and nothing obliges that callback to
      // be asynchronous: a writable that calls it with an error and then returns `false`
      // settles this request from inside the `write` above and still arrives here. The
      // pause would then be applied after `settle` ran `cleanup`, so the `'drain'`
      // listener that undoes it is already detached and nothing can ever resume the
      // response. A real Node stream does not do this - it is a hand-written writable
      // that reports synchronously - and the caller destroys the request on a stream
      // failure, so without the check this would only pause a response that is about to
      // be torn down anyway.
      // Pausing a stream whose resume path has been dismantled is wrong regardless of
      // who cleans up after it, and so is pausing one that never had it: see
      // `hasDrainChannel`.
      // And not once the `'drain'` that answers it has come, from inside the `write`.
      if (canContinue === false && hasDrainChannel && !isSettled && isPaused) {
        // Writable signalled backpressure — pause the readable until the
        // drain event fires (handled above) to keep memory bounded.
        res.pause();
      } else {
        isPaused = false;
        // A write promise still running holds the response until it fulfils.
        if (isWriteAsync && !isSettled && pendingWriteReturns !== 0) {
          res.pause();
        }
      }
    };

    const onResponseEnd = (): void => {
      if (isSettled) {
        return;
      }

      didReceiveEnd = true;

      // Not over a write still running: called once the last one has fulfilled.
      if (pendingWriteReturns !== 0) {
        isEndWaitingOnWrites = true;
        return;
      }

      endSink();
    };

    const endSink = (): void => {
      didCallEnd = true;
      try {
        // Held open across the call, so a callback `end` makes from inside it does not
        // deliver before the promise it returns is counted.
        pendingSinkReturns++;
        let ended: unknown;
        try {
          ended = writable.end(onSinkEnded);
        } finally {
          pendingSinkReturns--;
        }
        observeSinkReturn(ended, 'end');
        deliverIfWritesDone();
      } catch (error) {
        // Same reasoning as the `write` throw above: a throw out of `end` means the
        // stream is being torn down, and its own `error` event is still on the way -
        // after `settle` has removed every listener this function registered.
        claimWritableError(writable, error);
        settle({
          code: 'stream_write_error',
          cause: normalizeError(error),
        });
      }
    };

    // `end`'s callback: the sink is finished, and the download is delivered once every
    // promise its `write` or `end` returned has fulfilled.
    const onSinkEnded = (endError?: Error | null): void => {
      if (isSettled || isEndDelivered) {
        return;
      }

      // The callback's error argument is not optional to honour. A write that
      // failed destroys the stream, so `end` reports here rather than succeeding -
      // and the writable's own `error` event may not have been delivered yet, so
      // ignoring this settles a broken download as a success. `errored` is
      // consulted too, for a runtime that destroys the stream without passing the
      // error along - read through a guard, like every other member of a
      // caller-supplied writable, because this callback runs on a later tick with
      // no `try` above it: a throwing accessor here would be an uncaught exception
      // rather than a failed download.
      // Handed back as-is for the truthiness test and normalization below, rather
      // than narrowed to `Error` here: a runtime that records a failure as something
      // other than an `Error` would have its broken download settled as a success.
      const writeFailure = endError ?? readUnknownMember(writable, 'errored');

      if (writeFailure) {
        claimWritableError(writable, writeFailure);
        settle({
          code: 'stream_write_error',
          cause: normalizeError(writeFailure),
        });

        return;
      }

      // Delivered once any write still pending has fulfilled.
      isEndDelivered = true;
      deliverIfWritesDone();
    };

    const onResponseError = (err: Error): void => {
      // Response stream error after headers is terminal for streamed 2xx
      // responses too: bytes may already have been written to the caller's
      // sink, so retrying would risk duplicate/corrupt output.
      settle({
        code: 'stream_response_error',
        cause: makeResponseStreamError('Response stream error', err),
      });
    };

    const onResponseAborted = (): void => {
      settle({
        code: 'stream_response_error',
        cause: makeResponseStreamError('Response stream aborted'),
      });
    };

    const onResponseClose = (): void => {
      if (didReceiveEnd || isSettled) {
        return;
      }

      settle({
        code: 'stream_response_error',
        cause: makeResponseStreamError(
          'Response stream closed before completion',
        ),
      });
    };

    // The request is over - cancelled or timed out - and has already been answered. Settled
    // here rather than left to the sink: a hand-written one whose `end` has not called back
    // and whose `destroy()` emits no `'close'` would otherwise leave this pipe open, its
    // listeners on the sink and the response task pending, for as long as the sink lived.
    const onStop = (): void => {
      settle({
        code: 'stream_response_error',
        cause: makeResponseStreamError('Response stream aborted'),
      });
    };

    // A sink that failed before a byte was handed to it - one its factory destroyed with
    // an error - settles with that error at once, the response never resumed: written to,
    // it fails only with a destroyed-stream error that hides the real one. Claimed, so the
    // late-error absorber `settle` attaches - in the turn a sync factory returned it, so
    // before that error's `nextTick` emit - absorbs it without reporting it again. For a
    // sink with no listener-removal method that absorber is the fan-out listener.
    // Truthy, as the end-of-stream read of the same field takes it: a sink that reports
    // `errored: false` is a healthy one.
    const erroredAtStart: unknown = readUnknownMember(writable, 'errored');
    if (erroredAtStart) {
      claimWritableError(writable, erroredAtStart);
      settle({
        code: 'stream_write_error',
        cause: normalizeError(erroredAtStart),
      });
      return;
    }

    // And one destroyed with no error, its `'close'` emitted already or still to come: an
    // empty body would hand it nothing but an `end` that a destroyed stream never calls
    // back, so the download would wait on it until the timeout, or forever with none. Not
    // one that finished first - a sink reused after a download - whose own error says so.
    if (
      readUnknownMember(writable, 'destroyed') === true &&
      readUnknownMember(writable, 'writableFinished') !== true
    ) {
      settle({
        code: 'stream_write_error',
        cause: new Error(
          'Writable was destroyed before the response body was written to it',
        ),
      });
      return;
    }

    // Through `attachWritableListener`, which for a writable that defines neither `off`
    // nor `removeListener` registers with one permanent listener per event instead of
    // adding another of its own. `off` and `removeListener` are both optional on
    // `WritableLike`, and a sink reused across requests would otherwise accumulate two
    // listeners plus the retained request closure behind each of them, request after
    // request.
    hasDrainChannel = attachWritableListener(
      writable,
      'drain',
      onWritableDrain,
    );
    attachWritableListener(writable, 'error', onWritableError);
    attachWritableListener(writable, 'close', onWritableClose);
    stopSignal.addEventListener('abort', onStop, { once: true });

    // Stopped already, by caller code that ran in the setup above - a sink's getter that
    // cancels the request: the signal fired before `onStop` was on it, and will not fire
    // again.
    if (stopSignal.aborted) {
      onStop();
      return;
    }

    res.on('data', onResponseData);
    res.on('end', onResponseEnd);
    res.on('error', onResponseError);
    res.on('aborted', onResponseAborted);
    res.on('close', onResponseClose);
  });
}

/**
 * Absorb an `error` the writable has not delivered yet.
 *
 * A failed write destroys the stream and emits its `error` on a later tick, usually
 * after this request has settled and its listeners are gone - and an `error` event
 * with no listener is an uncaught exception that takes the process down.
 *
 * Module-level, not inside {@link streamResponseBody}, because that function is not the
 * only owner of a writable it has to cover: a sink the factory hands back after its
 * request was already torn down never reaches it, and is destroyed by
 * {@link discardUnstreamedWritable} with this attached first.
 *
 * Keyed on the writable rather than on the request, because `streamResponse` may hand
 * the same sink to several requests at once. With a per-request absorber, a dozen
 * concurrent failures on one shared writable would attach a dozen listeners within the
 * same turn, before any removal ran, which is the `MaxListenersExceededWarning` this
 * is meant to avoid. One absorber per writable is also all that is needed: it is
 * attached with `on`, not `once`, so it keeps absorbing for as long as it is there
 * instead of standing down after the first error and leaving a sibling's unhandled.
 *
 * Its lifetime is bounded: each delivered error schedules its removal a turn later (a
 * `setImmediate`, so a sibling error in the same turn is still absorbed), a `'close'`
 * listener removes it once the stream has finished tearing down, and a backstop timer
 * (1 s, extended by later requests that settle on the same writable, up to 5 s) removes
 * it from a writable that emits neither - a hand-written {@link WritableLike} that throws
 * from `write` or `end` is not obliged to emit anything afterwards. See the file head.
 *
 * Skipped entirely for a writable fanned out for `'error'`, and for one with no
 * listener-removal method (see `getWritableListenerRemover`), because an absorber
 * attached to one could never be taken back: the `setImmediate` would drop
 * the `WeakMap` entry while the listener stayed, and the next failure would attach
 * another, which is the unbounded growth this exists to prevent. Nothing is lost by
 * skipping it - such a writable is listened to through the permanent fan-out at
 * {@link attachWritableListener}, whose listener stays attached whatever this request
 * does, and which this attaches to one without a remover that has none yet: a sink that
 * settled before {@link streamResponseBody} attached its listeners, or one discarded
 * unstreamed. A late error reaches it once `cleanup` has deregistered
 * `onWritableError`, finds no request behind it, and is reported through the host error
 * reporter exactly as this absorber would report it, within the same
 * {@link PENDING_WRITABLE_ERROR_WINDOW_MS} - restarted here, as this absorber's would be.
 */
function absorbPendingWritableError(writable: WritableLike): void {
  // A writable fanned out for `'error'` has that permanent listener to absorb and report
  // a late error - another here would report it twice - so its reporting window is
  // restarted instead, as a request leaving its set restarts it: this one may never
  // have joined the set (a discarded writable, or one attached through `on` before the
  // fan-out began).
  const fannedOut = sharedWritableListeners.get(writable)?.get('error');
  if (fannedOut !== undefined) {
    fannedOut.reportUnclaimedUntil = Math.max(
      fannedOut.reportUnclaimedUntil,
      performance.now() + PENDING_WRITABLE_ERROR_WINDOW_MS,
    );
    return;
  }

  // Captured once, here, rather than looked up again inside the removal below. Two
  // lookups is two answers: the member is caller code and could be gone, or changed,
  // by the time the removal runs, and a removal that cannot find its method is one
  // that silently does not happen.
  const removeListener = getWritableListenerRemover(writable);

  if (removeListener === null) {
    // Not fanned out yet - a sink that settled before `streamResponseBody` attached its
    // listeners, or one discarded unstreamed - so the permanent fan-out listener is put
    // on now: registered and at once deregistered, it reports an `'error'` arriving with
    // no request registered, and starts its reporting window.
    try {
      attachWritableListener(writable, 'error', ignoreWritableError);
      detachWritableListener(writable, 'error', ignoreWritableError);
    } catch {
      // Not a value a listener can be tracked on - a factory that returned a primitive.
      // Nothing of ours can be attached to it, and nothing can emit on it either.
    }

    return;
  }

  try {
    const existing = pendingWritableErrorAbsorbers.get(writable);

    if (existing !== undefined && existing.extend()) {
      // One is already attached to this writable and still absorbing. Its deadline is
      // pushed out to a full window from *here*, because this request is now relying
      // on it and has no listener of its own left.
      return;
    }

    // `extend` answered that the absorber was out of lifetime and took itself off, so
    // there is nothing on this writable now. Falling through attaches a fresh one,
    // which is exactly the path a writable with no absorber at all takes - a new
    // request getting its own window is what the cap is for, as against one absorber
    // extending itself forever.
  } catch {
    // Not a usable `WeakMap` key, so it cannot be tracked or protected.
    return;
  }

  // Whether the `WeakMap` still names this absorber. A read that throws answers `true`
  // - the safe direction, since the cost of believing an absorber is present is one
  // late error absorbed twice, and the cost of believing it is gone is a second
  // listener attached on top of one that never came off.
  const isStillAttached = (): boolean => {
    try {
      return pendingWritableErrorAbsorbers.get(writable)?.absorb === absorb;
    } catch {
      return true;
    }
  };

  // Takes the absorber back off, whichever signal got here first. Guarded on the
  // `WeakMap` still naming this absorber so a second call, or a removal that has
  // already run, does nothing.
  const detach = (): void => {
    try {
      if (pendingWritableErrorAbsorbers.get(writable)?.absorb !== absorb) {
        return;
      }
    } catch {
      return;
    }

    try {
      removeListener('error', absorb);
    } catch {
      // The removal itself is caller code and can refuse. The listener is therefore
      // still attached, so the bookkeeping that says so is kept: dropping it would
      // let the next failure add a second listener on top of one that never came
      // off, which is the accumulation being prevented. The one still attached goes
      // on absorbing, so nothing is left uncovered.
      return;
    }

    try {
      removeListener('close', onClose);
    } catch {
      // Not the same trade as the `'error'` removal above, because the `'error'`
      // listener is already off by the time this runs. Keeping the entry here would say
      // an absorber is attached when none is, so every later failure on this writable
      // would short-circuit and attach nothing - and `cleanup` has taken that
      // request's own `onWritableError` off too, leaving the late `'error'` event
      // with no listener at all, which is the uncaught exception this exists to
      // prevent. A stale `onClose` is the lesser cost and an inert one: it only
      // calls `detach`, which returns immediately once the entry below is gone.
    }

    pendingWritableErrorAbsorbers.delete(writable);

    // Nothing left for it to do, and it holds this closure until it fires otherwise.
    if (backstop !== undefined) {
      clearTimeout(backstop);
      backstop = undefined;
    }
  };

  // Detach on the next turn of the loop rather than now, so an error delivered in
  // this one still finds the listener. `unref` so a pending removal cannot hold the
  // process open.
  //
  // Cancelled by a renewal, which is what `generation` counts. The queued removal
  // only knows that *at the time it was scheduled* nothing further was expected; a
  // request settling in the meantime calls `extend` and is handed a fresh window, and
  // tearing the absorber down anyway would leave that request covered by nothing - the
  // same uncaught-`'error'` gap, reached from the other side. The `'close'` and backstop
  // paths call `detach` directly and are unaffected: those are deliveries, not guesses
  // about one.
  const scheduleDetach = (): void => {
    const scheduledAt = generation;

    try {
      const removal = setImmediate(() => {
        if (generation !== scheduledAt) {
          return;
        }

        detach();
      });

      removal.unref?.();
    } catch {
      // No way to schedule it, so the listener stays. `'close'` may still take it off,
      // and holding one absorber is the safe direction of the two.
    }
  };

  const absorb = (error?: unknown): void => {
    // Reported, then absorbed. The error cannot be assumed already reported through
    // `settle`: the absorber is attached on the success path too, so a sink that
    // accepted every byte and then failed its own `close(fd)` inside this window - a
    // truncated file, reported to the caller as a completed download - would otherwise
    // have its error discarded here with no trace anywhere: not on the response, not on
    // the global `'error'` channel, not in the log. Absorbing an event so it cannot kill
    // the process is the job; deciding nobody needs to know is not.
    //
    // Guarded, and deliberately not allowed to rethrow: this runs as an `'error'`
    // listener, and a listener that throws is the uncaught exception this whole
    // mechanism exists to prevent.
    reportUnclaimedWritableError(writable, error);

    // Beyond the report, this exists to keep the event from going unhandled.
    //
    // Stands down a turn after delivery, not on it. `streamResponse` may hand the same
    // writable to several requests at once and one absorber covers them all, so
    // detaching the moment the first error lands would leave a sibling's unhandled -
    // but staying attached until a `'close'` that a writable is not obliged to emit
    // keeps this listener on the caller's stream for as long as the writable lives.
    // Deferring by one turn covers the siblings and still bounds it.
    scheduleDetach();
  };

  const onClose = (): void => {
    // The stream has finished tearing down, so nothing further is coming.
    detach();
  };

  // Restarts the backstop from now, within the absorber's own lifetime cap. Called once
  // below for the request that attaches the absorber, and again by every later request
  // that finds it already in place, so the window each of them gets is its own full one
  // rather than the remainder of the first request's.
  let backstop: ReturnType<typeof setTimeout> | undefined;
  const attachedAt = performance.now();

  // Bumped by every renewal, so a `detach` already queued by `scheduleDetach` knows
  // its answer is stale. See `scheduleDetach`.
  let generation = 0;

  /**
   * @param isRenewal Whether a *later* request is asking, rather than the attach below.
   *        Only a renewal invalidates a queued detach: the attach path runs after the
   *        `'close'` fallback may have scheduled one, and that fallback is the only
   *        bound a writable refusing listeners has.
   * @returns Whether an absorber is still attached afterwards.
   */
  const extend = (isRenewal: boolean = false): boolean => {
    const remainingLifetime =
      MAX_PENDING_WRITABLE_ERROR_LIFETIME_MS - (performance.now() - attachedAt);

    // Out of lifetime, so this is the last word rather than another window: see
    // `MAX_PENDING_WRITABLE_ERROR_LIFETIME_MS` for why an unconditional restart is a
    // deadline that never arrives. Too little left for a whole window counts as out:
    // renewed with the remainder, a request settling near the cap would be covered for a
    // few milliseconds, and a late error inside the window it relied on would go
    // uncaught. Out, it attaches a fresh absorber with a whole window of its own.
    if (remainingLifetime < PENDING_WRITABLE_ERROR_WINDOW_MS) {
      detach();

      // Not simply `false`: `detach` returns early when the writable refuses to give
      // the listener back, and the bookkeeping is deliberately kept in that case
      // because the listener really is still attached and still absorbing. The caller
      // is covered, so it must not add a second one on top.
      return isStillAttached();
    }

    try {
      // Scheduled before the old one is cleared, never after. A `setTimeout` that
      // refuses would otherwise leave this absorber with the bound it already had
      // cleared and no replacement - unbounded, by way of the code that bounds it.
      const next = setTimeout(detach, PENDING_WRITABLE_ERROR_WINDOW_MS);

      next.unref?.();

      if (backstop !== undefined) {
        clearTimeout(backstop);
      }

      backstop = next;

      if (isRenewal) {
        generation++;
      }
    } catch {
      // No way to schedule it. Whatever was already pending still stands, and on the
      // attach path that is nothing - the two signals above, delivery and `'close'`, are
      // then the bound, with the turn-counted removal queued there in place of a refused
      // `'close'`.
    }

    return true;
  };

  try {
    writable.on('error', absorb);
    pendingWritableErrorAbsorbers.set(writable, {
      absorb,
      extend: () => extend(true),
    });
  } catch {
    // A writable that will not take a listener cannot be protected. Nothing else
    // here depends on it.
    return;
  }

  // Bounded by delivery, and by the stream's own teardown, rather than by a turn of
  // the loop counted from here.
  //
  // A `setImmediate` scheduled at this point would remove it unconditionally, on the
  // assumption that a failed write emits within the same turn. That is not true of
  // every stream: a real `fs.WriteStream` destroys itself through an asynchronous
  // `fs.close(fd)` before it emits, so the error lands a poll phase later - after the
  // removal has run and after `cleanup` has taken `onWritableError` off too. With no
  // listener left, Node would turn a `stream_write_error` this had already reported
  // correctly into an uncaught exception that kills the process. Nor would a Bun run
  // catch it: Bun emits inside the window, so a suite run there never sees it.
  //
  // Both signals are used because neither alone is enough. `absorb` cannot cover a
  // writable that is never going to emit at all - a hand-written {@link WritableLike}
  // that throws from `write` or `end` is not obliged to. `'close'` cannot cover one
  // that emits `'error'` and nothing after it, and waiting on a close that never comes
  // is what would pin this absorber to the writable's lifetime.
  try {
    writable.on('close', onClose);
  } catch {
    // Neither bound is available: this writable would not take the `'close'` listener,
    // and `absorb` only fires if the error actually arrives. A writable that emits
    // nothing at all would keep the absorber for as long as it lives - so fall back to
    // the turn-counted removal. That timing is wrong for a real stream, and a writable
    // that refuses a listener is not one.
    scheduleDetach();
  }

  // A last bound, because the two above only cover streams that eventually say
  // something. A writable handed to `streamResponse` belongs to the *caller* and may
  // well outlive the request without ever closing - `process.stdout`, a pooled sink, a
  // long-lived socket - and for one of those neither `'error'` nor `'close'` is coming.
  // Left unbounded, this absorber would stay on the caller's stream for the life of the
  // process, taking over the first genuine error it emits long after this request
  // succeeded. That is the hazard the comment above names.
  //
  // Long enough for the case the `'close'` listener exists for - a real `fs.WriteStream`
  // destroys itself through an asynchronous `fs.close(fd)` and emits a poll phase later,
  // which a `setImmediate` lands before - and short enough that "for the life of the
  // process" is never the answer. `unref` so a pending removal cannot hold the process
  // open on its own.
  extend();
}

/**
 * Destroy a writable the `streamResponse` factory handed back after its request was
 * already over - cancelled, timed out, or its socket lost while an async factory was
 * still awaiting - covered first by the listener {@link streamResponseBody} would have
 * left behind.
 *
 * `destroy()` does not stop an error the stream is already on its way to emitting: a
 * `fs.createWriteStream()` into a missing directory fails its asynchronous `open` and
 * emits `'error'` whether or not it has been destroyed in the meantime. This sink never
 * reached `streamResponseBody`, so nothing of ours is listening, and that event would be
 * an uncaught exception. The same bounded absorber a settled request leaves covers it -
 * reported through the host error reporter, since the request it belonged to has already
 * answered - and a writable with no listener-removal method joins the permanent fan-out
 * from {@link attachWritableListener} instead, exactly as a streamed request leaves it.
 * Never throws.
 */
function discardUnstreamedWritable(writable: WritableLike): void {
  absorbPendingWritableError(writable);
  destroyWritableQuietly(writable);
}

/** Registered and at once deregistered, so only the permanent fan-out stays behind. */
function ignoreWritableError(): void {
  // Intentionally empty.
}

/**
 * The request without a caller's `Content-Length` when it has no body, as the bodied
 * paths replace it: sent with no body after it, the server would wait for bytes that
 * never come, and on a pooled keep-alive socket take them from the next request. Taken
 * off the request itself - its headers are this adapter's own copy, so in place - so the
 * effective headers reported to observers do not put it back.
 */
function dropBodilessContentLength(request: AdapterRequest): void {
  if (request.body === undefined || request.body === null) {
    deleteHeader(request.headers, 'content-length');
  }
}

/**
 * The kind of request body this adapter writes: multipart for a `FormData`, bytes for a
 * string or `Uint8Array` (another realm's included; see `isRequestBodyBytes`), and
 * `undefined` for none. Read once, by both the branch that
 * opens the upload's outcome and the one that writes it, so a body is never written
 * without one.
 */
function classifyRequestBody(
  body: unknown,
):
  | { kind: 'form'; body: FormData }
  | { kind: 'bytes'; body: string | Uint8Array }
  | undefined {
  if (isFormData(body)) {
    return { kind: 'form', body };
  }

  return typeof body === 'string' || isRequestBodyBytes(body)
    ? { kind: 'bytes', body }
    : undefined;
}

/**
 * Every member of an {@link AdapterRequest} read once, into a plain object this adapter
 * owns: the members every adapter reads, from `fields` (see `readAdapterRequestFields`,
 * where any new rule for them belongs, so it reaches every adapter), and the three only
 * this one reads - `streamResponse`, `attemptNumber`, `requestID`. The progress callbacks
 * are left off: `send` reads their guarded forms from `fields`, the one place they live.
 *
 * `send()` is public, and the request it is handed may be any object: its members can be
 * getters. Most of them are consulted again long after `send()` has returned - the URL
 * and headers when the response settles, the signal from the request's `'error'` handler,
 * the headers from the abort listener - and those run as emitter or `AbortSignal`
 * callbacks, where a throw is an uncaught exception rather than a rejection, and the
 * request never settles. Read here, inside `send()`'s own promise, a member that throws
 * fails this send instead.
 *
 * `streamResponse` is called on the caller's request rather than on this copy, so a
 * factory that is a method reading `this` - a class-instance request - sees the object it
 * belongs to. Only the member read is moved up front; the receiver is not changed.
 */
function snapshotAdapterRequest(
  request: AdapterRequest,
  fields: AdapterRequestFields,
): AdapterRequest {
  const { streamResponse, attemptNumber, requestID } = request;

  return {
    requestURL: fields.requestURL,
    method: fields.method,
    headers: fields.headers,
    body: fields.body,
    signal: fields.signal,
    streamResponse:
      typeof streamResponse === 'function'
        ? (info, context) =>
            Reflect.apply(streamResponse, request, [info, context])
        : streamResponse,
    attemptNumber,
    requestID,
    initialURL: fields.initialURL,
    maxResponseBytes: fields.maxResponseBytes,
  };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

// The armour around one PEM CRL. It is fixed by RFC 7468, so these are
// constants rather than options — there is exactly one correct value for each.
const PEM_CRL_HEADER = '-----BEGIN X509 CRL-----';
const PEM_CRL_FOOTER = '-----END X509 CRL-----';

// Anything at all left over once every COMPLETE block has been removed.
//
// The rule is exact rather than a heuristic, and that is the point. A rule
// that tells a damaged CRL apart from a human-readable annotation trades a
// false negative for a false positive whichever way it is drawn: a search for
// well-formed `-----BEGIN X509 CRL-----` misses `----BEGIN` and a clipped
// tail, any triple hyphen refuses a Markdown rule, and a hyphen run fused to
// text refuses an issuer CN of `ACME---Production`. A false negative here is a
// CRL dropped in silence.
//
// There is no line to draw, because a truncated CRL and a line of prose are
// the same thing to a parser: bytes that are not a PEM block. So require that
// there be none. Everything outside a complete block must be whitespace, which
// makes the accepted input exactly "PEM blocks, in any order, separated by
// whitespace" — what every producer of a CRL bundle emits by default.
//
// The cost is `openssl ca -gencrl -text` output, whose decoded header is not
// whitespace. That is refused with an error saying so, which is a better
// outcome than a rule that accepts it and, in the same breath, accepts a CRL
// that was cut in half.
//
// Whitespace is ASCII's, and a byte-order mark - a file saved with one and
// concatenated into a bundle leaves it between blocks - in either spelling:
// `\uFEFF` in a string, or `ï»¿` once a Buffer is read as latin1. Not `\s`,
// which takes `\uFEFF` and other Unicode spaces in a string but not the latin1
// bytes of the same ones, so the same bundle would be accepted as a string and
// refused as a Buffer.
const RESIDUE_OUTSIDE_PEM_BLOCKS = /[^\t\n\v\f\r ]/;
const RESIDUE_BYTE_ORDER_MARKS = /\uFEFF|\u00EF\u00BB\u00BF/g;

/**
 * Normalizes whatever the caller supplied as `crl` into the shape Node needs.
 *
 * Node reads only the FIRST CRL of a PEM string and silently ignores the rest
 * — unlike `ca`, which reads every certificate in a bundle. The asymmetry is
 * easy to miss because the failure is `UNABLE_TO_GET_CRL`, which reads as "no
 * CRL supplied" rather than "your bundle was truncated", and because a bundle
 * whose first entry happens to cover the root in use appears to work until the
 * roster or the export order changes.
 *
 * The bundle is the standard interchange format — Apache documents
 * `SSLCARevocationFile` as "the concatenation of the various PEM-encoded CRL
 * files", nginx and HAProxy agree, and `openssl verify -CRLfile` reads a whole
 * bundle — so callers reasonably hand one over. Splitting it here means they
 * do not have to know about Node's divergence from the library it links.
 *
 * The truncation applies per STRING, not per argument, so an array is walked
 * and each string element split in turn: `[bundleOfTwo, oneCrl]` would
 * otherwise contribute one CRL where it should contribute three. A string
 * inside an array is treated exactly like a string passed on its own.
 *
 * A string with exactly one complete block is passed through as it is, and a
 * single block in binary data as the Buffer over it.
 *
 * A string with NO complete block is refused: by the residue check below, or,
 * when it is empty or whitespace, by the check after it. That is the case a
 * caller hits when a download truncated to nothing or a path pointed at a file
 * with no CRL in it, and the explicit error names the problem where Node would
 * only report `UNABLE_TO_GET_CRL` at handshake time.
 */
function normalizeCRL(
  crl: TLSMaterial | TLSMaterial[],
  /** The adapter the parse is cached for. */
  owner: object,
): string | Buffer | Array<string | Buffer> {
  // Read per request: when the value holds exactly what last normalized and parsed, its
  // result is reused, rather than running the PEM split over the whole list on every
  // HTTPS request - a string by its text, a buffer by its bytes, compared against a copy
  // of what was given. Never by identity: an array or buffer is the caller's to change in
  // place, and one kept by identity could keep a revoked certificate's list current.
  //
  // An array's entries are each read once, into one of this adapter's own, and that copy
  // is what is compared, normalized and kept: read again for the cache key, an entry
  // whose getter answers differently would leave a key that was never validated.
  const given = snapshotCRLInput(crl);
  const last = lastParsedCRLs.get(owner);
  if (last !== undefined && isSameCRLInput(last.input, given)) {
    // The copy kept here, which this adapter owns, not the buffer now given: the caller
    // could change that before `tls` reads it, after it was compared.
    return last.normalized;
  }

  const normalized = Array.isArray(given)
    ? given.flatMap((entry) => normalizeCRLEntry(entry))
    : normalizeCRLEntry(given);

  // An empty array adds no CRL, so revocation would be off while `crl` is set - a cached
  // list emptied by a failed refresh, a filter that matched nothing. Refused as `''` is.
  if (Array.isArray(normalized) && normalized.length === 0) {
    throw noCRLBlockRefusal();
  }

  assertCRLParses(normalized);
  // Kept, and handed to `tls`, as a copy this adapter owns, never the caller's: a
  // single-block buffer normalizes to the caller's own, which the caller could change
  // before `tls` reads it, or reuse for something else once a later value with the same
  // bytes is answered from here.
  // One copy, not two: a value that normalized to itself keeps its input copy as its
  // normalized form too, and bytes this adapter copied already while reading the value -
  // shared or resizable memory, a block with its byte-order mark cut off - are kept as
  // they are, copied no more.
  const input = copyCRLInput(given);
  const owned =
    normalized === given
      ? (input as string | Buffer)
      : Array.isArray(normalized)
        ? normalized.map(ownCRLEntry)
        : ownCRLEntry(normalized);
  lastParsedCRLs.set(owner, { input, normalized: owned });

  // The owned copy, so the bytes `tls` reads are the ones validated here: the caller's own
  // buffer could change before the context is built.
  return owned;
}

/**
 * A `ca` or `mtls.ca` value read at `send()`, copied as {@link copyArrayValue} copies it: a
 * length it refuses fails the request as `assertTrustAnchors` fails it, not retried, as
 * the same value would be read again. A throw from the caller's own `length` getter or
 * `Proxy` trap stays retryable.
 */
function copyTrustList<V>(value: V, label: string): V {
  try {
    return copyArrayValue(value, label);
  } catch (error) {
    if (isArrayLengthRefusal(error)) {
      markNonRetryableAdapterError(error);
    }

    throw error;
  }
}

/**
 * A `crl` value with an array's entries each read once, into an array this adapter owns.
 * A hole is refused as an `undefined` entry is, at the first one: skipped, a list whose
 * newer CRL was lost to a hole would enforce only the CRLs around it, and the copy is the
 * cache key `isSameCRLInput` compares entry by entry, so one kept as a hole would match a
 * later list with a CRL at that index. An `ArrayBuffer` is read as a view of all its
 * bytes, and bytes over shared or resizable memory are copied (see `crlEntryView`);
 * anything else is left as given.
 */
function snapshotCRLInput(
  crl: TLSMaterial | TLSMaterial[],
): string | ArrayBufferView | Array<string | ArrayBufferView> {
  if (!Array.isArray(crl)) {
    return crlEntryView(crl);
  }

  const entries: Array<string | ArrayBufferView> = [];
  const length = readArrayLength(
    crl,
    'NodeAdapter crl',
    MAX_COPIED_ARRAY_LENGTH,
  );
  for (let index = 0; index < length; index++) {
    const entry = readCopiedIndex(crl, index);
    if (entry === undefined) {
      throw crlKindRefusal(entry);
    }

    entries.push(crlEntryView(entry));
  }

  return entries;
}

/**
 * A `crl` entry with an `ArrayBuffer` (shared or not) as a `Uint8Array` over all its
 * bytes, so it is read, compared and copied as any other view is. A detached one reads as
 * empty, as a view over it does. A view over memory that is not a fixed, unshared
 * `ArrayBuffer` - a `SharedArrayBuffer`, growable or not, or a resizable `ArrayBuffer` -
 * is copied into memory of this adapter's own, here, whatever its length, before the
 * cache is asked: memory another thread writes, or that grows, while it is validated
 * would otherwise leave a cache key holding bytes other than the CRLs validated and kept,
 * or hand Bun's `tls` shared memory, which takes the process down. Anything else is left
 * as given, to be refused by `normalizeCRLEntry` if it is not a string or a view.
 */
function crlEntryView(entry: TLSMaterial): string | ArrayBufferView {
  if (typeof entry !== 'object' || entry === null) {
    return entry;
  }

  const view =
    arrayBufferKindOf(entry) === undefined
      ? (entry as ArrayBufferView)
      : arrayBufferBytes(entry as ArrayBuffer);

  if (
    !ArrayBuffer.isView(view) ||
    fixedUnsharedByteLength(readViewBuffer(view)) !== null
  ) {
    return view;
  }

  return ownCRLCopy(viewBytesOf(view));
}

/**
 * The CRL bytes this adapter copied into memory of its own while reading a `crl` value:
 * no caller holds them, so keeping one in the cache needs no second copy.
 */
const ownCRLCopies = new WeakSet<object>();

/** `bytes` copied as {@link copyToOwnMemory} copies them, recorded as this adapter's own. */
function ownCRLCopy(bytes: Uint8Array): Buffer {
  const copy = copyToOwnMemory(bytes);
  ownCRLCopies.add(copy);
  return copy;
}

/**
 * Whether `value` is a Buffer, told by its own prototype rather than `instanceof`, which
 * walks the chain through a `Proxy` prototype's trap - caller code. A Buffer subclass
 * answers no, and is copied where a Buffer would be passed on as itself.
 */
function isPlainBuffer(value: unknown): value is Buffer {
  return (
    typeof value === 'object' &&
    value !== null &&
    Object.getPrototypeOf(value) === Buffer.prototype
  );
}

/** An `ArrayBuffer` as a `Uint8Array` over all its bytes, or an empty one when detached. */
function arrayBufferBytes(buffer: ArrayBufferLike): Uint8Array {
  return readBinaryByteLength(buffer) === 0
    ? new Uint8Array(0)
    : new Uint8Array(buffer);
}

/**
 * A normalized CRL entry this adapter owns: a string as is, a buffer copied unless it is
 * a copy this adapter made already.
 */
function ownCRLEntry(entry: string | Buffer): string | Buffer {
  return typeof entry === 'string' || ownCRLCopies.has(entry)
    ? entry
    : copyToOwnMemory(entry);
}

/**
 * `bytes` copied into a Buffer over memory of its own, starting at its start. Not
 * `Buffer.from(bytes)`: Node cuts a small copy from its shared pool, at an offset into
 * memory it does not own, and Bun's `tls` reads a view from the start of its memory.
 */
function copyToOwnMemory(bytes: Uint8Array): Buffer {
  // By its plain view, so an own `byteLength` on the buffer given - a caller's - is not
  // read as how much to copy.
  const plain =
    readBinaryByteLength(bytes) === 0
      ? new Uint8Array(0)
      : plainBytesView(bytes);
  const copy = new Uint8Array(plain.byteLength);
  copy.set(plain);
  return Buffer.from(copy.buffer, 0, copy.byteLength);
}

/**
 * The bytes a view holds (a `crl` entry, a `ca` or `mtls` value - see `tlsMaterial` - or
 * a body the client marked as its own: see `markClientOwnedBody`), as a plain Buffer over
 * the same memory - a view, not a copy - read through its internal slots rather than its
 * own `buffer`, `byteOffset` and `byteLength`, which a subclass or an own property can
 * override. Read so, the bytes validated, copied, compared and written are the bytes the
 * view holds, not a prefix it reports. A view over a detached buffer - a Buffer, any
 * other typed array, or a `DataView` - reads as empty, as a Buffer's own `toString` reads
 * it, and so a TLS value is refused as any empty value is rather than throwing as the
 * `Buffer` constructor does.
 */
function viewBytesOf(view: ArrayBufferView): Buffer {
  if (readBinaryByteLength(view) === 0) {
    return Buffer.alloc(0);
  }

  const plain = plainBytesView(view);
  return Buffer.from(plain.buffer, plain.byteOffset, plain.byteLength);
}

/**
 * A copy of a byte body by its plain view: a subclass's own `length` is not read as how
 * much to copy. A detached one reads as empty, as a `Buffer` copies it.
 */
function plainBodyBytes(body: Uint8Array): Buffer {
  return readBinaryByteLength(body) === 0
    ? Buffer.alloc(0)
    : Buffer.from(plainBytesView(body));
}

/**
 * A `crl` value as given, copied: a string as is, a buffer's bytes into one of its own -
 * unless it is a copy this adapter made already, as one over shared or resizable memory
 * is (see `crlEntryView`).
 */
type CRLInputCopy = string | Buffer | Array<string | Buffer>;

function copyCRLInput(
  crl: string | ArrayBufferView | Array<string | ArrayBufferView>,
): CRLInputCopy {
  const copyEntry = (entry: string | ArrayBufferView): string | Buffer =>
    typeof entry === 'string' || ownCRLCopies.has(entry)
      ? (entry as string | Buffer)
      : copyToOwnMemory(viewBytesOf(entry));

  return Array.isArray(crl) ? crl.map(copyEntry) : copyEntry(crl);
}

/**
 * Whether `crl` holds exactly what `last` copied: the same text, the same bytes, entry by
 * entry. A value that cannot be read so (a detached buffer) is not the same, and is
 * normalized afresh - which refuses it.
 */
function isSameCRLInput(
  last: CRLInputCopy,
  crl: string | ArrayBufferView | Array<string | ArrayBufferView>,
): boolean {
  const isSameEntry = (
    copied: string | Buffer | undefined,
    entry: string | ArrayBufferView | undefined,
  ): boolean => {
    if (typeof copied === 'string' || typeof entry === 'string') {
      return copied === entry;
    }

    if (copied === undefined || entry === undefined) {
      return false;
    }

    try {
      return copied.equals(viewBytesOf(entry));
    } catch {
      return false;
    }
  };

  if (Array.isArray(last) || Array.isArray(crl)) {
    return (
      Array.isArray(last) &&
      Array.isArray(crl) &&
      last.length === crl.length &&
      last.every((copied, index) => isSameEntry(copied, crl[index]))
    );
  }

  return isSameEntry(last, crl);
}

/**
 * The last `crl` that normalized and parsed, per adapter - a copy of the value as given,
 * with its result - so a value read per request is normalized and parsed once, and two
 * adapters with different CRLs do not evict each other's.
 */
const lastParsedCRLs = new WeakMap<
  object,
  {
    input: CRLInputCopy;
    normalized: string | Buffer | Array<string | Buffer>;
  }
>();

/**
 * Parse the normalized set the way the TLS context will, so a value the framing check
 * cannot see is broken - a clipped CRL whose `BEGIN` pairs with the next block's `END`,
 * corrupted base64 inside intact armour - is refused here rather than failing every HTTPS
 * request when the context is built, retried as a network error.
 */
function assertCRLParses(crl: string | Buffer | Array<string | Buffer>): void {
  try {
    tls.createSecureContext({ crl });
  } catch (error) {
    throw crlValidationError(
      new Error(
        'NodeAdapter: the `crl` value could not be parsed as a CRL. Common causes: ' +
          "a CRL clipped mid-body (its BEGIN line pairs with the next block's END) " +
          'or corrupted base64 inside a block.',
        { cause: error },
      ),
    );
  }
}

/**
 * One `crl` value — or one element of an array of them.
 *
 * Buffers cannot simply be passed through. `fs.readFileSync('bundle.pem')`
 * without an encoding returns a Buffer, which is the DEFAULT way to load a
 * file, and its contents are PEM text like any other bundle — so Node reads
 * only its first CRL exactly as it would from a string. A stale CRL followed by
 * one revoking the server's certificate accepts the connection when passed as a
 * Buffer, and rejects it once split.
 *
 * So the question is not "string or Buffer" but "PEM or DER". A Buffer holding
 * PEM goes through the same splitting and validation as a string; a Buffer
 * holding DER is refused, since Node's `tls` reads PEM CRLs only.
 */
function normalizeCRLEntry(
  entry: string | ArrayBufferView,
): string | Buffer | string[] {
  if (typeof entry === 'string') {
    return splitCRLString(entry);
  }

  // Refused as this adapter's own validation error, so a refreshed value of the wrong
  // kind - a cache cleared to `null`, say - is terminal like bad framing rather than
  // retried as whatever its `toString` throws. Any binary view is read, as a Buffer over
  // the same bytes - a plain `Uint8Array` (Bun's `file().bytes()`) included - and that
  // Buffer is what is passed on, since not every runtime's `tls` takes another view. The
  // bytes are read by the view's internal slots (see `viewBytesOf`), so what is checked
  // here is everything `tls` will read, however the view reports its own size.
  const candidate: unknown = entry;
  if (!ArrayBuffer.isView(candidate)) {
    throw crlKindRefusal(candidate);
  }
  const bytes = viewBytesOf(candidate);

  // latin1 is a byte-for-byte mapping, so PEM (which is ASCII) survives exactly; the
  // bytes are only inspected here.
  const text = bytes.toString('latin1');

  // Node's `tls` reads PEM CRLs only, so DER bytes would fail every HTTPS request when
  // the context is built. Refused here instead, at construction or for a refreshed value.
  // Blank bytes, or PEM of another kind (a certificate), are no DER: read as the text
  // they are, so the string's own refusal names what is wrong.
  if (!text.includes(PEM_CRL_HEADER)) {
    if (/^[\t\n\r ]*$/.test(text) || text.includes('-----BEGIN ')) {
      splitCRLString(text);
    }

    throw crlValidationError(
      new TypeError(
        `NodeAdapter crl must be PEM ("${PEM_CRL_HEADER}" blocks); DER is not read by Node's tls. Convert it with \`openssl crl -inform DER -outform PEM\`.`,
      ),
    );
  }

  const split = splitCRLString(text);

  // A single block stays the Buffer: it needed no splitting - without a leading UTF-8
  // byte-order mark, which not every runtime's `tls` reads past.
  if (Array.isArray(split)) {
    return split;
  }

  const withoutBOM =
    bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf
      ? bytes.subarray(3)
      : bytes;

  // Never over shared memory, which Bun's `tls` takes the process down on: the snapshot
  // `normalizeCRL` reads copied any (see `crlEntryView`). The caller's own Buffer when it
  // is one - by its prototype, running none of its code (see `isPlainBuffer`) - and needs
  // nothing taken off, by the offset its internal slot holds: its bytes are the ones just
  // read, from the start of its memory.
  if (
    withoutBOM === bytes &&
    isPlainBuffer(candidate) &&
    readTypedArrayByteOffset(candidate) === 0
  ) {
    return candidate;
  }

  // Copied when it starts partway into its memory (a `subarray`, a view at an offset):
  // Bun's `tls` reads such a view from the start of the memory, and would fail to parse
  // it.
  return withoutBOM.byteOffset === 0 ? withoutBOM : ownCRLCopy(withoutBOM);
}

/**
 * The errors this adapter raised refusing a `crl` value, so `send()` can tell its own
 * validation refusal from a throw out of caller code that `normalizeCRL` runs - an array
 * element's getter, a `Proxy` trap - which stays retryable.
 */
const crlValidationErrors = new WeakSet<Error>();

/** Mark `error` as this adapter's own CRL refusal (see `crlValidationErrors`). */
function crlValidationError(error: Error): Error {
  crlValidationErrors.add(error);
  return error;
}

/** The refusal of a `crl` value that holds no CRL at all: `''`, whitespace or `[]`. */
function noCRLBlockRefusal(): Error {
  return crlValidationError(
    new Error(
      'NodeAdapter: the `crl` value holds no -----BEGIN X509 CRL----- block. ' +
        'Leave `crl` unset for no revocation list.',
    ),
  );
}

/** The refusal of a `crl` value, or an entry of one, that is no string or binary data. */
function crlKindRefusal(candidate: unknown): Error {
  return crlValidationError(
    new TypeError(
      `NodeAdapter crl must be a string, binary data such as a Buffer, or an array of them (got ${describeValue(candidate)})`,
    ),
  );
}

function splitCRLString(withBOM: string): string | string[] {
  // A leading byte-order mark is no content: a CRL file saved with one reads as `\uFEFF`
  // as a string, or `ï»¿` once a Buffer is read as latin1, and Node's own `tls` takes it.
  const crl = withBOM.replace(/^(?:\uFEFF|\u00EF\u00BB\u00BF)/, '');
  // Each complete block runs from a header to the first footer after it, and what lies
  // between blocks is set aside as residue. By `indexOf`, not a lazy
  // `BEGIN[\s\S]*?END` regex: with no footer left, that regex scans from every
  // remaining header to the end of the string, which is quadratic in a bundle of
  // headers whose footers are missing.
  const blocks: string[] = [];
  let residue = '';
  let position = 0;

  for (;;) {
    const begin = crl.indexOf(PEM_CRL_HEADER, position);
    const end =
      begin === -1
        ? -1
        : crl.indexOf(PEM_CRL_FOOTER, begin + PEM_CRL_HEADER.length);

    if (end === -1) {
      break;
    }

    residue += crl.slice(position, begin);
    position = end + PEM_CRL_FOOTER.length;
    blocks.push(crl.slice(begin, position));
  }

  residue += crl.slice(position);

  // Returning only the complete blocks would DISCARD whatever did not match,
  // so a truncated or corrupted CRL in the bundle would vanish silently and
  // the caller would enforce a set they did not supply. With the rest of the
  // bundle still present, a stale-but-complete CRL for the same issuer stays
  // in force while the newer, broken one is dropped.
  //
  // Passing the original string through instead does not help: Node reads its
  // first CRL and ignores the remainder, so a bundle whose first entry is
  // intact still swallows the damage without an error.
  //
  // So refuse anything that is not a complete block or whitespace.
  if (
    RESIDUE_OUTSIDE_PEM_BLOCKS.test(
      residue.replace(RESIDUE_BYTE_ORDER_MARKS, ''),
    )
  ) {
    throw crlValidationError(
      new Error(
        'NodeAdapter: the `crl` value contains content outside any complete ' +
          '-----BEGIN/END X509 CRL----- block. Only PEM CRL blocks separated ' +
          'by whitespace are accepted, because a truncated CRL and a line of ' +
          'commentary are indistinguishable — accepting the second would mean ' +
          'silently dropping the first and enforcing an incomplete revocation ' +
          'set. Common causes: a partial download, a clipped or mistyped ' +
          'delimiter, or decoded text from `openssl ... -text`, which must be ' +
          'stripped before the bundle is passed here.',
      ),
    );
  }

  // Nothing at all, or only whitespace: Node's `tls` fails to parse that on every HTTPS
  // request, so it is refused here like any other value it cannot read.
  if (blocks.length === 0) {
    throw noCRLBlockRefusal();
  }

  // The blocks alone where a byte-order mark lies outside them: Node's `tls` reads past
  // one at the very start, which `crl` has had taken off, but fails to parse one anywhere
  // else, so a single block with one before or after it is handed over without it.
  const hasResidueBOM =
    residue.includes('\uFEFF') || residue.includes('\u00EF\u00BB\u00BF');

  return blocks.length > 1 || hasResidueBOM ? blocks : crl;
}

/**
 * The body length the response declares, as the size limit and download progress read
 * it. Unknown once decoded: a compressed body's `Content-Length` counts the encoded bytes,
 * and the limit and progress count what is handed over.
 */
// A `Content-Length` beside a `Transfer-Encoding` declares nothing (RFC 9112 §6.3), as a
// lenient parser can hand one over: `declaredContentLength` reads it so.
function declaredBodyLength(
  headers: Record<string, string | string[]>,
  isDecoded: boolean,
): number | undefined {
  return isDecoded ? undefined : declaredContentLength(headers);
}

function normalizeResponseHeaders(
  headers: http.IncomingHttpHeaders,
): Record<string, string | string[]> {
  const result: Record<string, string | string[]> = {};

  for (const [key, value] of Object.entries(headers)) {
    if (value === undefined) {
      continue;
    }
    // Keys are already lowercase from Node's http parser
    defineEntry(result, key, Array.isArray(value) ? value : String(value));
  }

  return result;
}

/**
 * Node keeps the first of repeated `Location` headers, an empty one too, and drops the
 * rest; browsers follow the first that is not empty, and so does this adapter, which
 * reads it from the raw headers when the first is empty. An empty `Location` with none
 * after it stays empty, read as no `Location` at all.
 */
function keepFirstNonEmptyLocation(
  headers: Record<string, string | string[]>,
  rawHeaders: unknown,
): void {
  const location = headers['location'];

  if (
    typeof location !== 'string' ||
    trimHTTPWhitespace(location) !== '' ||
    !Array.isArray(rawHeaders)
  ) {
    return;
  }

  const locations: string[] = [];

  for (let index = 0; index + 1 < rawHeaders.length; index += 2) {
    const name: unknown = rawHeaders[index];
    const value: unknown = rawHeaders[index + 1];

    if (
      typeof name === 'string' &&
      typeof value === 'string' &&
      asciiLowercase(name) === 'location'
    ) {
      locations.push(value);
    }
  }

  const kept = firstNonEmptyValue(locations);

  if (kept !== undefined) {
    defineEntry(headers, 'location', kept);
  }
}

function snapshotEffectiveRequestHeaders(
  req: http.ClientRequest,
  fallbackHeaders: Record<string, string | string[]>,
): Record<string, string | string[]> {
  // Start with the client-level attempt headers, then overlay any adapter-side
  // mutations (for example multipart Content-Type/Content-Length).
  return mergeObservedHeaders(fallbackHeaders, req.getHeaders());
}

/**
 * The `AbortError` for a caller abort or timeout that lands once the request is made, before
 * any response: tagged with the headers it was made with, so observers of the cancel or
 * timeout see what was sent. Hidden, as the other tags are.
 */
function makeSentRequestAbortError(
  req: http.ClientRequest,
  fallbackHeaders: Record<string, string | string[]>,
): Error {
  // Read guarded: this runs from the abort listener, where a throw from an instrumented
  // request's `getHeaders` would escape rather than settle the request, so such a
  // request is reported with the headers it was handed.
  let sentHeaders: Record<string, string | string[]>;
  try {
    sentHeaders = snapshotEffectiveRequestHeaders(req, fallbackHeaders);
  } catch {
    sentHeaders = mergeObservedHeaders(fallbackHeaders);
  }

  const error = makeAbortError();
  defineHiddenTags(error, {
    [EFFECTIVE_REQUEST_HEADERS_KEY]: sentHeaders,
  });
  return error;
}

function resolveAdapterResponse(
  resolve: (response: AdapterResponse | PromiseLike<AdapterResponse>) => void,
  req: http.ClientRequest,
  requestURL: string,
  fallbackHeaders: Record<string, string | string[]>,
  response: Omit<AdapterResponse, 'effectiveRequestHeaders'>,
): void {
  resolve({
    ...response,
    // Flag redirect responses so HTTPClient can surface wasRedirectDetected on
    // the final HTTPResponse consistently across all adapters. The actual
    // follow-or-disable decision is still made by HTTPClient's redirect loop.
    ...derivedRedirectFields(requestURL, response.status, response.headers),
    effectiveRequestHeaders: snapshotEffectiveRequestHeaders(
      req,
      fallbackHeaders,
    ),
  });
}

// Tears the request down whatever state it is in. A cancel has to reach the socket
// even once the body is fully written: `req.end()` runs synchronously in the request
// executor for every bodiless request, so a `writableEnded` guard here would make
// `AbortController.abort()` and every timeout a no-op on the transport - the promise
// rejecting while the response kept streaming into its buffer and the connection
// stayed open. Only `destroyed` is worth skipping, and the `catch` covers a socket
// that is already gone answering `ERR_SOCKET_CLOSED` - and a patched request refusing
// its `destroyed` read, which most callers reach from an emitter, a timer or an
// `AbortSignal` listener, where a throw would be an uncaught exception.
function destroyRequestQuietly(req: http.ClientRequest): void {
  try {
    if (!req.destroyed) {
      req.destroy();
    }
  } catch {
    // Already torn down, which is the state this was trying to reach.
  }
}

// The narrower sibling, for the paths whose business is an *unfinished* request -
// one whose body writer died before `req.end()`. A request that ended has nothing
// left to clean up there, and destroying it could cut short a response still
// arriving on the same socket, which is the whole reason those paths wait.
function destroyUnfinishedRequestQuietly(req: http.ClientRequest): void {
  if (req.writableEnded) {
    return;
  }

  destroyRequestQuietly(req);
}

function destroyWritableQuietly(writable: WritableLike): void {
  try {
    writable.destroy();
  } catch {
    // Best-effort cleanup only. Preserve the original stream failure.
  }
}

type WritableListenerRemover = (
  event: 'drain' | 'error' | 'close',
  listener: (() => void) | ((error: Error) => void),
) => unknown;

/**
 * One permanent listener per writable and event, fanning out to whoever is listening now.
 *
 * For the writable that defines neither `off` nor `removeListener`. Attaching a listener
 * per request to one of those is unbounded growth - a sink reused across many requests
 * accumulates two listeners and the request closure behind each, until Node warns about a
 * leak - and attaching none at all loses the `'error'` channel entirely, which
 * {@link WritableLike} documents as a sufficient way for a sink to report a failed write:
 * a sink that reports only that way would have a truncated download settled as a success.
 *
 * So one listener is attached, ever, and the set behind it is what changes. Registering
 * and deregistering is a `Set` operation on an entry keyed weakly by the writable, so
 * nothing accumulates and nothing is missed. A writable whose remover read as none when
 * a listener was attached - one whose `off` getter threw that once included - is fanned
 * out for that event from then on: the listener `on` was given cannot be taken back.
 */
const sharedWritableListeners = new WeakMap<
  WritableLike,
  Map<string, SharedWritableListenerEntry>
>();

interface SharedWritableListenerEntry {
  readonly listeners: Set<(argument: never) => void>;
  /**
   * Until when, as `performance.now()`, an `'error'` arriving with no request registered is still
   * reported. Restarted each time the last request deregisters; see `dispatch`.
   */
  reportUnclaimedUntil: number;
}

/**
 * Attach `listener` for `event` on `writable`, through its own `on` or the shared
 * fan-out below. Answers whether it is attached: `false` when the writable's `on` threw.
 */
function attachWritableListener(
  writable: WritableLike,
  event: 'drain' | 'error' | 'close',
  listener: (() => void) | ((error: Error) => void),
): boolean {
  // A writable already fanned out for this event keeps that one listener: a request joins
  // its set, whatever the writable's `off` reads as now.
  if (
    sharedWritableListeners.get(writable)?.get(event) === undefined &&
    getWritableListenerRemover(writable) !== null
  ) {
    // Guarded like every other interaction with a caller-supplied `WritableLike` in this
    // file. `on` is the sink's own method and free to throw, and an unguarded throw here
    // would report a *request* failure for a response that had arrived intact - a
    // `streamResponse` factory's writable misclassified as a network error. Losing the
    // listener costs this writable its `'drain'`, `'error'` or `'close'` channel, which
    // the write loop tolerates - it does not pause for a `'drain'` it cannot hear, see
    // `hasDrainChannel` - and raising out of the attach does not.
    try {
      if (event === 'error') {
        writable.on('error', listener);
      } else if (event === 'close') {
        writable.on('close', listener as () => void);
      } else {
        writable.on('drain', listener as () => void);
      }
    } catch {
      // No channel on this writable, and nothing to undo: `on` either registered the
      // listener or it did not.
      return false;
    }

    return true;
  }

  let events = sharedWritableListeners.get(writable);

  if (events === undefined) {
    events = new Map();
    sharedWritableListeners.set(writable, events);
  }

  const existing = events.get(event);

  if (existing !== undefined) {
    existing.listeners.add(listener);

    return true;
  }

  const entry: SharedWritableListenerEntry = {
    listeners: new Set<(argument: never) => void>([listener]),
    reportUnclaimedUntil: 0,
  };
  const { listeners } = entry;

  events.set(event, entry);

  // Copied before dispatch: a listener that settles its request deregisters itself from
  // this very set, and mutating a `Set` while iterating it would skip the sibling behind
  // it - two concurrent downloads into one sink, and only one of them hears the failure.
  const dispatch = (argument: never): void => {
    // An `'error'` with no request behind it any more - every one that registered has
    // settled, or the writable was discarded before any did - is absorbed, because this
    // listener is permanent and so is the absorber for such a writable. It answers the
    // way `absorbPendingWritableError` does for one that can be detached: reported within
    // `PENDING_WRITABLE_ERROR_WINDOW_MS` of the last request leaving. Past that it is
    // absorbed unreported: the owner's own `'error'` listener still hears it, but an owner
    // with none loses it, since this listener keeps it from being unhandled (as the docs
    // for a writable without `off` say). Not reported for the life of the writable, or
    // every error a long-lived sink's owner handles itself - an hour after its last
    // download - would also land on the host's global `'error'` channel.
    if (event === 'error' && listeners.size === 0) {
      if (performance.now() <= entry.reportUnclaimedUntil) {
        reportUnclaimedWritableError(writable, argument);
      }

      return;
    }

    for (const registered of [...listeners]) {
      if (listeners.has(registered)) {
        registered(argument);
      }
    }
  };

  // Guarded for the reason the own-remover branch above is, and the map entry is rolled
  // back when it fails: left in place with nothing dispatching into it, every later
  // request on this writable would join a set no event ever reaches.
  try {
    if (event === 'error') {
      writable.on('error', dispatch as unknown as (error: Error) => void);
    } else if (event === 'close') {
      writable.on('close', dispatch as unknown as () => void);
    } else {
      writable.on('drain', dispatch as unknown as () => void);
    }

    return true;
  } catch {
    // The entry goes, so a later request attaches a fresh `dispatch` rather than joining a
    // set nothing reaches. A sink whose `on` registered the listener and *then* threw is
    // the one case this cannot tidy: `dispatch` stays attached to a set now unreachable
    // from `detachWritableListener`, which costs a stale listener and no correctness -
    // there is no way to tell that case from one where nothing was registered at all.
    events.delete(event);

    return false;
  }
}

function detachWritableListener(
  writable: WritableLike,
  event: 'drain' | 'error' | 'close',
  listener: (() => void) | ((error: Error) => void),
): void {
  // Taken back the way it was attached, told by where it is: a listener in the fan-out's
  // set leaves the set, and any other was attached through `on` and is taken back through
  // the writable's remover (see `getWritableListenerRemover`) - so a sink whose `off`
  // reads differently by the time a request settles (a getter that threw once, a method
  // added, wrapped or deleted since) still loses the listener it was given.
  const entry = sharedWritableListeners.get(writable)?.get(event);

  if (entry === undefined || !entry.listeners.has(listener)) {
    removeWritableListener(writable, event, listener);

    return;
  }

  entry.listeners.delete(listener);

  // The last request has gone, so the reporting window `dispatch` honours starts now.
  if (entry.listeners.size === 0) {
    entry.reportUnclaimedUntil =
      performance.now() + PENDING_WRITABLE_ERROR_WINDOW_MS;
  }
}

/**
 * The writable's own listener-removal method, or `null` when it has none.
 *
 * `removeListener` as well as `off`, because both are `EventEmitter`'s and a hand-written
 * {@link WritableLike} may define either. Neither is required by the interface, so a
 * structurally valid writable can have no way to take a listener back at all.
 *
 * Read each time it is asked for, so a method added or replaced since is the one used.
 * When the read finds none - deleted since, or a getter that throws - the last one read
 * from this writable is used, so a listener attached through `on` while it had one can
 * still be taken back; a writable never read with one has none. A failed read is never
 * kept.
 */
function getWritableListenerRemover(
  writable: WritableLike,
): WritableListenerRemover | null {
  const remover = readWritableListenerRemover(writable);

  if (remover === null) {
    return lastWritableListenerRemovers.get(writable) ?? null;
  }

  // A primitive - a factory that returned one - cannot key the map.
  if (
    (typeof writable === 'object' && writable !== null) ||
    typeof writable === 'function'
  ) {
    lastWritableListenerRemovers.set(writable, remover);
  }

  return remover;
}

/** Each writable's last listener-removal method read: see {@link getWritableListenerRemover}. */
const lastWritableListenerRemovers = new WeakMap<
  WritableLike,
  WritableListenerRemover
>();

function readWritableListenerRemover(
  writable: WritableLike,
): WritableListenerRemover | null {
  try {
    const removable = writable as WritableLike & {
      off?: WritableListenerRemover;
      removeListener?: WritableListenerRemover;
    };

    if (typeof removable.off === 'function') {
      return removable.off.bind(removable);
    }

    if (typeof removable.removeListener === 'function') {
      return removable.removeListener.bind(removable);
    }
  } catch {
    // Reading or binding a member runs code this adapter does not own.
  }

  return null;
}

function removeWritableListener(
  writable: WritableLike,
  event: 'drain' | 'error' | 'close',
  listener: (() => void) | ((error: Error) => void),
): void {
  try {
    getWritableListenerRemover(writable)?.(event, listener);
  } catch {
    // A removal that throws leaves the listener attached, which is the same place a
    // writable with no removal method leaves it. Nothing here depends on it, and this
    // runs from `cleanup`, on the settle path.
  }
}

/**
 * Transport error codes that mean no connection was ever established, so no
 * request bytes can have reached the server. Anything else — `ECONNRESET`,
 * `EPIPE`, `ETIMEDOUT`, a bare socket hang up — is treated as possible delivery,
 * since an unrecognized code must fall on the side of "may already have been
 * applied".
 *
 * `EHOSTUNREACH` and `ENETUNREACH` are absent despite reading like connect-time
 * failures: an ICMP unreachable for an established connection is reported on that
 * connection with the same code. Verified to agree on both Node and Bun.
 */
const PRE_CONNECTION_ERROR_CODES: ReadonlySet<string> = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EADDRNOTAVAIL',
]);

/**
 * The same, for a connection to a Unix socket, which fails on its `connect` with a file
 * system error: `ENOENT` for a socket file that does not exist, `EACCES` for one this
 * process may not open, `ENOTSOCK` for a path that is a file but no socket, `ENOTDIR` for
 * one under a file, `ENAMETOOLONG` or `EINVAL` for a path longer than a socket address
 * holds, and `ELOOP` for a symlink loop. Which one a runtime reports varies (Bun reports
 * a path under a file as `ECONNREFUSED`, already counted).
 */
const SOCKET_PATH_PRE_CONNECTION_ERROR_CODES: ReadonlySet<string> = new Set([
  'ENOENT',
  'EACCES',
  'ENOTSOCK',
  'ENOTDIR',
  'ENAMETOOLONG',
  'ELOOP',
  'EINVAL',
]);

/**
 * Whether an error proves the request never left for a connected peer. A file system
 * code counts only from the `connect` of a request dialed to `socketPath`.
 */
function isPreConnectionError(
  error: unknown,
  isOverSocketPath: boolean,
): boolean {
  const code = readUnknownMember(error, 'code');

  if (typeof code !== 'string') {
    return false;
  }

  if (PRE_CONNECTION_ERROR_CODES.has(code)) {
    return true;
  }

  return (
    isOverSocketPath &&
    SOCKET_PATH_PRE_CONNECTION_ERROR_CODES.has(code) &&
    readUnknownMember(error, 'syscall') === 'connect'
  );
}

// `cause` as `new Error` defines it, not enumerable: a spread or `JSON.stringify` of the
// error does not carry the socket error's fields (its address and port) along.
function makeResponseStreamError(message: string, cause?: Error): Error {
  return cause ? new Error(message, { cause }) : new Error(message);
}

function markStreamFactoryError(
  error: unknown,
  req: http.ClientRequest,
  fallbackHeaders: Record<string, string | string[]>,
  answered: { status: number; headers: Record<string, string | string[]> },
): Error {
  const normalized = normalizeError(error);
  const marks = {
    [NON_RETRYABLE_HTTP_CLIENT_CALLBACK_ERROR_FLAG]: true,
    [STREAM_FACTORY_ERROR_FLAG]: true,
    [EFFECTIVE_REQUEST_HEADERS_KEY]: snapshotEffectiveRequestHeaders(
      req,
      fallbackHeaders,
    ),
    // The answer the factory was called for: its headers had arrived, so the client
    // stores their `Set-Cookie` and reports its status.
    [STREAM_ABORT_STATUS_KEY]: answered.status,
    [STREAM_ABORT_HEADERS_KEY]: answered.headers,
  };

  // Always a fresh carrier, with the caller's error on `cause` (the client reports that
  // cause). Tagging the caller's own error in place would share the tags between requests
  // that threw the same object - a rethrown `await storageReady`, a module-level
  // sentinel - so one request would read another's headers, `Authorization` among them,
  // and its status and `Set-Cookie`; and it would leave the request's headers attached
  // to the caller's object.
  const carrier = new Error(
    readErrorMessage(normalized) ?? 'Stream factory failed',
    { cause: error },
  );

  const originalName = readUnknownMember(normalized, 'name');

  if (typeof originalName === 'string') {
    carrier.name = originalName;
  }

  defineHiddenTags(carrier, marks);

  return carrier;
}

/** `message` is an ordinary property, so a frozen or exotic error may not yield one. */
function readErrorMessage(error: Error): string | undefined {
  const message = readUnknownMember(error, 'message');

  return typeof message === 'string' && message.length > 0
    ? message
    : undefined;
}

/**
 * The `AbortError` for a caller abort or timeout that lands while a response body is
 * still arriving, tagged with what the client needs to report it: the response's status
 * and headers, and the effective request headers.
 */
function makeResponseStreamAbortError(
  req: http.ClientRequest,
  fallbackHeaders: Record<string, string | string[]>,
  status: number,
  headers: Record<string, string | string[]>,
  message = 'Request aborted during response streaming',
): Error {
  const error = makeAbortError(message);

  // Hidden, as `markStreamFactoryError`'s tags are: the request's headers carry its
  // credentials, and a serialized error must not.
  defineHiddenTags(error, {
    [RESPONSE_STREAM_ABORT_FLAG]: true,
    [EFFECTIVE_REQUEST_HEADERS_KEY]: snapshotEffectiveRequestHeaders(
      req,
      fallbackHeaders,
    ),
    [STREAM_ABORT_STATUS_KEY]: status,
    [STREAM_ABORT_HEADERS_KEY]: headers,
  });

  return error;
}

function isStreamResponseCancel(value: unknown): value is StreamResponseCancel {
  return readUnknownMember(value, 'cancel') === true;
}

/**
 * Whether a `streamResponse` factory's return can be streamed into: `write` and `end` are
 * the two members the adapter cannot do without. The rest of `WritableLike` is used
 * guardedly - a writable whose `on` throws only loses that channel - so it is not asked
 * for here. Read guardedly too, so a member whose getter throws counts as absent.
 */
function isWritableShaped(value: unknown): value is WritableLike {
  return (
    typeof readUnknownMember(value, 'write') === 'function' &&
    typeof readUnknownMember(value, 'end') === 'function'
  );
}

/** Names what a refused `streamResponse` factory return was, for the setup error. */
function describeFactoryReturn(value: unknown): string {
  if (typeof value === 'object' || typeof value === 'function') {
    return `${typeof value} without callable write() and end()`;
  }

  return typeof value;
}

/**
 * A refusal of a `NodeAdapter` option: a `TypeError`, not retried - every attempt reads
 * it alike.
 */
function optionRefusal(message: string): TypeError {
  const error = new TypeError(message);
  markNonRetryableAdapterError(error);
  return error;
}

/** The refusal of a `101` the server sent: a protocol switch this adapter cannot read. */
function protocolSwitchRefusal(): TypeError {
  return optionRefusal('NodeAdapter received a protocol switch it cannot read');
}

/**
 * Refuse a boolean option that is set to anything but a boolean: read by `=== false`, a
 * `rejectUnauthorized: 'false'` would leave verification on with nothing said.
 */
function assertBooleanOption(value: unknown, name: string): void {
  if (value !== undefined && typeof value !== 'boolean') {
    throw optionRefusal(
      `NodeAdapter ${name} must be a boolean (got ${describeValue(value)})`,
    );
  }
}

/** Refuse a `socketPath` that is not a non-empty string: an empty one would go out over TCP. */
function assertSocketPath(value: unknown): void {
  if (value !== undefined && (typeof value !== 'string' || value === '')) {
    throw optionRefusal(
      `NodeAdapter socketPath must be a non-empty string (got ${typeof value === 'string' ? 'an empty string' : describeValue(value)})`,
    );
  }
}

/**
 * Refuse a `servername` that is not a string. An empty one is read as none: SNI and
 * verification fall back to the URL's host.
 */
function assertServername(value: unknown): void {
  if (value !== undefined && typeof value !== 'string') {
    throw optionRefusal(
      `NodeAdapter servername must be a string (got ${describeValue(value)})`,
    );
  }
}

/**
 * The client certificate `mtls` holds, each member read once: its `cert` and `key`, each
 * PEM text or bytes with something in them, and the `passphrase` an encrypted key is
 * decrypted with. `undefined` for no `mtls`. Refuses anything else - an `mtls` that is not
 * an object, a missing or empty certificate or key, a passphrase that is not a string -
 * since the request would otherwise go out presenting no client certificate, or fail on
 * every attempt once the handshake reads the key.
 */
function readClientCertificate(
  mtls: unknown,
):
  | { cert: string | Buffer; key: string | Buffer; passphrase?: string }
  | undefined {
  if (mtls === undefined) {
    return undefined;
  }

  if (typeof mtls !== 'object' || mtls === null || Array.isArray(mtls)) {
    throw optionRefusal(
      `NodeAdapter mtls must be an object with cert and key (got ${Array.isArray(mtls) ? 'an array' : describeValue(mtls)})`,
    );
  }

  const { cert, key, passphrase } = mtls as Record<string, unknown>;
  // Each as TLS takes it (see `tlsMaterial`) as soon as it is checked, before any other
  // option the caller's getters answer is read, so the bytes checked are the bytes sent.
  const material: Record<'cert' | 'key', string | Buffer> = {
    cert: '',
    key: '',
  };

  for (const [field, value] of [
    ['cert', cert],
    ['key', key],
  ] as Array<['cert' | 'key', unknown]>) {
    if (!isTLSMaterial(value)) {
      throw optionRefusal(
        `NodeAdapter mtls.${field} must be PEM text or bytes (got ${describeTLSMaterial(value)})`,
      );
    }
    // Blank text here; empty bytes are refused by `tlsMaterial`, in the same words.
    if (typeof value === 'string' && isBlankText(value)) {
      throw optionRefusal(`NodeAdapter mtls.${field} is empty`);
    }
    material[field] = tlsMaterial(value as TLSMaterial, `mtls.${field}`);
  }

  if (passphrase !== undefined && typeof passphrase !== 'string') {
    throw optionRefusal(
      `NodeAdapter mtls.passphrase must be a string (got ${describeValue(passphrase)})`,
    );
  }

  return {
    cert: material.cert,
    key: material.key,
    ...(passphrase === undefined ? {} : { passphrase }),
  };
}

/** Whether a status is a success, as `Response.ok` reads one: `streamResponse` takes these. */
function isSuccessStatus(status: number): boolean {
  return status >= 200 && status < 300;
}

/**
 * Whether `entry` is TLS material this adapter takes for `ca`, `mtls.ca`, `mtls.cert` or
 * `mtls.key`: PEM text, or its bytes - a typed array, a `DataView` or an `ArrayBuffer`,
 * shared or not, each handed to TLS as a `Buffer` of its own (see `tlsMaterial`), so on
 * Node and Bun alike. A list inside the list, a number, a blob - a `Bun.file()` among
 * them, which the caller reads first - or any other object is not.
 */
function isTLSMaterial(entry: unknown): boolean {
  return (
    typeof entry === 'string' ||
    ArrayBuffer.isView(entry) ||
    (typeof entry === 'object' &&
      entry !== null &&
      arrayBufferKindOf(entry) !== undefined)
  );
}

/**
 * What a refusal of TLS material says it got (see `isTLSMaterial`), `where` it sat - `''`,
 * or `' in the list'` - with a blob told apart. A `Proxy` is named as one and nothing
 * else asked of it, so none of its traps runs while the refusal is built, and a check
 * that still throws leaves the value described by its type alone.
 */
function describeTLSMaterial(value: unknown, where = ''): string {
  if (types.isProxy(value)) {
    return `a Proxy${where}`;
  }

  try {
    if (Array.isArray(value)) {
      return `an array${where}`;
    }

    if (isPlainRecord(value)) {
      return `a plain object${where}`;
    }

    if (typeof Blob === 'function' && value instanceof Blob) {
      return `a Blob${where}; read it first and pass its PEM text or bytes`;
    }
  } catch {
    // Described by its type alone.
  }

  return `${describeValue(value)}${where}`;
}

/**
 * The copy each byte-form TLS value was last handed to TLS as, by the value: reused while
 * the value still holds the same bytes - a compare, not an allocation and a copy, on each
 * request - and taken again once the caller has changed them in place. Held as long as
 * the caller's value is, an `mtls.key`'s too: the runtime's HTTPS agent keeps the key's
 * text in the name of its connection pool anyway, so a copy per request would not take
 * it out of memory.
 */
const ownedTLSBytes = new WeakMap<object, Buffer>();

/**
 * A `ca`, `mtls.cert` or `mtls.key` value as handed to TLS: text as it is, and bytes as a
 * `Buffer` of their own - a view's or an `ArrayBuffer`'s copied, the copy reused while
 * they are unchanged (see `ownedTLSBytes`). The runtime's shared connection pool tells
 * one TLS setup from another by these values' text, and a `DataView` or an `ArrayBuffer`
 * reads as the same `[object ...]` whatever it holds: passed on as they are, a connection
 * one adapter opened trusting one CA, or presenting one client certificate, would be
 * reused by another adapter configured with different ones. A `Buffer` reads as its
 * bytes. Bytes that read as empty - a buffer detached since it was checked - are refused
 * as empty: Node would take an empty `ca` as no CA, and leave the connection on the
 * public roots.
 */
function tlsMaterial(value: TLSMaterial, name: string): string | Buffer {
  if (typeof value === 'string') {
    return value;
  }

  let bytes: Uint8Array;

  if (ArrayBuffer.isView(value)) {
    bytes = viewBytesOf(value);
  } else if (arrayBufferKindOf(value) !== undefined) {
    bytes = arrayBufferBytes(value);
  } else {
    throw optionRefusal(
      `NodeAdapter ${name} must be PEM text or bytes (got ${describeTLSMaterial(value)})`,
    );
  }

  if (bytes.byteLength === 0) {
    throw optionRefusal(`NodeAdapter ${name} is empty`);
  }

  const kept = ownedTLSBytes.get(value);
  if (kept !== undefined && kept.equals(bytes)) {
    return kept;
  }

  const copy = copyToOwnMemory(bytes);
  ownedTLSBytes.set(value, copy);
  return copy;
}

/** A `ca` or `mtls.ca` value, one anchor or a list of them, each as TLS takes it. */
function anchorList(
  value: TLSMaterial | TLSMaterial[] | undefined,
  name: string,
): Array<string | Buffer> {
  if (value === undefined) {
    return [];
  }

  return (Array.isArray(value) ? value : [value]).map((anchor) =>
    tlsMaterial(anchor, name),
  );
}

/**
 * Refuse a trust store with nothing in it - `''`, `[]`, an empty buffer, or a list
 * with any empty entry (`['', pem]` reads as a mistake, not a store) - as `crl` refuses an
 * empty list: it would leave the connection on the
 * runtime's public roots, the opposite of what a caller supplying its own CA meant. And
 * refuse one that is not TLS material or a list of it (see {@link isTLSMaterial}),
 * which would build the adapter and fail every HTTPS request.
 */
function assertTrustAnchors(value: unknown, name: string): void {
  if (value === undefined) {
    return;
  }
  // `null` too, and a `null` entry: a loader that came back with nothing is no trust
  // store, and Node reads `ca: null` as "use the public roots".
  const isEmpty = (entry: unknown): boolean =>
    entry === null ||
    entry === undefined ||
    (typeof entry === 'string' && isBlankText(entry)) ||
    // Measured through the intrinsic getters, so a subclass's own `byteLength` cannot
    // claim bytes it does not hold; a detached buffer holds none.
    (typeof entry === 'object' && readBinaryByteLength(entry) === 0);
  // Every entry, not `some`, which skips a hole: the list is this adapter's own copy, and
  // its iterator reads a hole as the `undefined` it is.
  const hasEmptyEntry = (list: unknown[]): boolean => {
    for (const entry of list) {
      if (isEmpty(entry)) {
        return true;
      }
    }
    return list.length === 0;
  };
  if (isEmpty(value) || (Array.isArray(value) && hasEmptyEntry(value))) {
    const error = new TypeError(
      `NodeAdapter ${name} holds no certificate. Leave it unset to use the runtime's default trust store.`,
    );
    markNonRetryableAdapterError(error);
    throw error;
  }

  // A list's entries each one anchor, never a list of their own (`[loadPems()]`).
  const isWrong = (entry: unknown): boolean => !isTLSMaterial(entry);
  const isList = Array.isArray(value);
  const list: unknown[] = isList ? (value as unknown[]) : [value];
  const index = list.findIndex(isWrong);
  if (index !== -1) {
    const got = describeTLSMaterial(list[index], isList ? ' in the list' : '');
    throw optionRefusal(
      `NodeAdapter ${name} must be PEM text or bytes, or a list of them (got ${got})`,
    );
  }
}
