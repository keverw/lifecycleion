/**
 * Content-Encoding decoding for NodeAdapter responses.
 *
 * `fetch` (undici, Bun) and browsers decode a compressed response before handing over its
 * body, and so do axios and got on Node; Node's own `http.request` does not. NodeAdapter
 * decodes as they do, so a well-formed body with one coding is the same on every adapter:
 * otherwise a server or CDN that sends `Content-Encoding: gzip` would give NodeAdapter
 * callers the raw gzip bytes - a JSON response that fails to parse - where FetchAdapter
 * gives the JSON. A malformed one can differ: decoding here is strict, and a runtime's
 * `fetch` is more lenient in places. So can a stacked one (`br, gzip`): undici and
 * browsers decode every coding, as this does, but Bun's `fetch` hands it over undecoded.
 * So can one that lists `identity` beside a coding (`identity, gzip`): this skips
 * `identity` and decodes the rest, as Bun's `fetch` does, but undici hands it over
 * undecoded.
 *
 * The decoded body is offered through the same events the raw `IncomingMessage` emits -
 * `data`, `end`, `error`, `aborted`, `close` - and its `pause` / `resume`, so the buffered
 * and streamed paths read either one the same way.
 */

import { EventEmitter } from 'node:events';
import type * as http from 'node:http';
import { Transform, type TransformCallback } from 'node:stream';
import * as zlib from 'node:zlib';
import { RESPONSE_DECODE_ERROR_KEY } from '../consts';
import { defineHiddenValue } from '../../internal/define-entry';
import { contentCodings } from './content-codings';
import { reportCallbackError } from '../../safe-handle-callback';
import { isErrorValue } from '../../to-error';

/**
 * The most codings a response may stack, as undici bounds it. Each is a decoder built on
 * the first byte, and a header of a few thousand `br,` - well under Node's header limit -
 * would cost tens of megabytes per response before its one-byte body failed to decode.
 */
const MAX_CONTENT_CODINGS = 5;

/**
 * What the response paths read a body from: the raw `IncomingMessage`, or a decoded view of
 * it. Only the members they use.
 */
export interface ResponseBodySource {
  /**
   * The error held for a reader not yet attached - a decoding failure found before the
   * stream factory had its sink - so a setup that ends on the raw response's close can
   * report it rather than a generic one.
   */
  heldError?(): Error | undefined;
  /**
   * Told of a decoding failure the moment it is found, whether or not a reader has
   * attached - for a setup waiting on its stream factory, which no raw-response event
   * reports once the raw body has already ended. Returns the unsubscribe.
   */
  onFailure?(listener: (error: Error) => void): () => void;
  /**
   * Whether this body destroyed the response under it before it had finished arriving,
   * over a failure of its own - a decoding failure, or a coding chain refused as too long -
   * which takes the connection with it. An upload still running on that connection then
   * fails because of the adapter's own teardown, not the network's. A release is not
   * counted: whoever released the body knows why.
   */
  didDestroyUnfinishedResponse?(): boolean;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- the emitter signature
  on(event: string, listener: (...args: any[]) => void): unknown;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- the emitter signature
  off(event: string, listener: (...args: any[]) => void): unknown;
  pause(): unknown;
  resume(): unknown;
}

type ContentCoding = 'gzip' | 'deflate' | 'br' | 'zstd';

type Decoder = NodeJS.ReadWriteStream & {
  destroy(error?: Error): unknown;
  pause(): unknown;
  resume(): unknown;
};

/** zstd where the runtime decodes it (Node 22.15+ / 23.8+, Bun): not asked for, decoded. */
const createZstdDecompress = (
  zlib as unknown as { createZstdDecompress?: () => Decoder }
).createZstdDecompress;

/**
 * The body source for `res`: the response itself, or - when it carries a body encoded
 * with codings this adapter decodes - a decoded view of it, with `release` to let go of
 * the decoding on a teardown. `contentEncoding` is `undefined` for a body not to decode -
 * an answer with none (see `hasResponseBody`), or one asked for as sent - and an unknown
 * coding hands the body over as it came. A stacked coding (`gzip, br`, or a repeated
 * `Content-Encoding` Node joined) is decoded in reverse order, as undici and browsers
 * decode it; `identity` is skipped.
 */
export function createResponseBodySource(
  res: http.IncomingMessage,
  contentEncoding: string | string[] | undefined,
): { source: ResponseBodySource; isDecoded: boolean; release: () => void } {
  const raw = { source: res, isDecoded: false, release: () => undefined };
  if (contentEncoding === undefined) {
    return raw;
  }

  const codings = contentCodings(contentEncoding).map((token) =>
    token === 'x-gzip' ? 'gzip' : token,
  );

  if (
    codings.length === 0 ||
    !codings.every(
      (coding): coding is ContentCoding =>
        coding === 'gzip' ||
        coding === 'deflate' ||
        coding === 'br' ||
        (coding === 'zstd' && createZstdDecompress !== undefined),
    )
  ) {
    return raw;
  }

  const decoded = new DecodedResponseBody(
    res,
    [...codings].reverse(),
    codings.length > MAX_CONTENT_CODINGS
      ? new Error(
          `Response stacks ${String(codings.length)} content codings; at most ${String(MAX_CONTENT_CODINGS)} are decoded`,
        )
      : undefined,
  );

  return {
    source: decoded,
    isDecoded: true,
    release: () => {
      decoded.destroy();
    },
  };
}

/**
 * A decoded view of a response body.
 *
 * - The decoders are made on the first byte: an empty body is no stream to decode, and a
 *   strict decoder reads one as truncated. `deflate` is meant to be zlib-wrapped, but some
 *   servers send it raw; the first byte tells them apart, as undici tells them apart.
 * - Decoded strictly: a body that ends before its compressed stream does - a gzip body cut
 *   before its trailer, which a CDN can serve whole from a truncated cache entry - is a
 *   stream error, not a success that silently lost the rest. `Z_SYNC_FLUSH` only makes
 *   what is decoded arrive promptly.
 * - `data` / `end` come from the last decoder - `end` once the response and every decoder
 *   have ended too, as gunzip ends early on zero-byte padding - and only start flowing
 *   once a `data` listener is added (or `resume()` drains it), as a paused
 *   `IncomingMessage` waits for its reader. The raw response is read ahead into the
 *   decoders from its first byte - it is what builds them - but only as far as their
 *   buffers hold, then backpressure stops it.
 * - `aborted` comes from the response. `close` does too when the response closed short;
 *   when all of it arrived, `close` waits for the decoding to finish.
 * - `error` is the response's or a decoder's - a corrupt body fails as a stream error, and
 *   tears the response down so its socket is not held.
 * - Until a reader attaches, `end`, `close`, `error` and `aborted` are held and delivered in
 *   order once it has: a streamed response's factory may still be opening its sink.
 * - `destroy` stops everything: otherwise a request cancelled or timed out after a small
 *   compressed body had arrived whole would go on inflating it - a few kilobytes into
 *   gigabytes - with nobody reading.
 */
class DecodedResponseBody extends EventEmitter implements ResponseBodySource {
  private decoders: Decoder[] = [];
  private isForwardingData = false;
  private didDecodeEnd = false;
  private didRawEnd = false;
  private isReading = false;
  private isDestroyed = false;
  private didFailDecoding = false;
  private hasDestroyedUnfinishedResponse = false;
  private didLastDecoderClose = false;
  private endedDecoderCount = 0;
  private didEmitClose = false;
  private isPaused = false;
  /**
   * An empty body's `'end'` held while paused, as a raw `IncomingMessage` holds it, and
   * everything after it, in order. A `'close'` with no `'end'` before it - a body cut
   * short - is not held: a raw response emits that one paused or not.
   */
  private readonly heldWhilePaused: Array<{ event: string; args: unknown[] }> =
    [];
  /** `end`, `close`, `error` and `aborted` events held until a reader attaches. */
  private readonly held: Array<{ event: string; args: unknown[] }> = [];
  /** One record per `onFailure` call: active until unsubscribed, told at most once. */
  private readonly failureSubscriptions = new Set<FailureSubscription>();

  constructor(
    private readonly res: http.IncomingMessage,
    private readonly decodeOrder: ContentCoding[],
    refusal?: Error,
  ) {
    super();

    this.on('newListener', (event: string) => {
      if (event === 'data') {
        this.beginReading();
      }
    });

    // Refused before anything is built: delivered as the body's error, and the response
    // let go.
    if (refusal !== undefined) {
      this.deliver('error', markDecodeError(refusal));
      res.on('close', () => {
        this.deliver('close');
      });

      this.hasDestroyedUnfinishedResponse = isLiveUnfinishedResponse(res);

      try {
        res.destroy();
      } catch {
        // Already gone; the error above is what is reported.
      }

      return;
    }

    res.on('error', (error: Error) => {
      this.deliver('error', error);
    });
    res.on('aborted', () => {
      this.deliver('aborted');
    });
    res.on('end', () => {
      this.didRawEnd = true;

      // An empty body: nothing to decode.
      if (this.decoders.length === 0) {
        this.didDecodeEnd = true;
        this.deliver('end');
        return;
      }

      this.endIfWhole();
    });
    res.on('close', () => {
      if (this.didRawEnd || this.didDecodeEnd) {
        const last = this.decoders.at(-1);

        // Or the last decoder has already emitted `'close'` - destroyed by a decoding
        // failure after the raw body ended - which a listener added now would never see.
        // Told by our own listener's flag, not by `closed` or `destroyed`: `destroy(error)`
        // sets both at once and emits the error and `'close'` a tick later, so either read
        // would deliver `close` before the tagged decoding error, as a plain closed stream.
        if (
          this.didDecodeEnd ||
          last === undefined ||
          this.didLastDecoderClose
        ) {
          this.deliver('close');
        } else {
          last.once('close', () => this.deliver('close'));
        }

        return;
      }

      // Closed short: the decoders will get no more, and are let go.
      this.destroyDecoders();
      this.deliver('close');
    });

    // The first chunk builds the decoders, which count every raw byte from it on, to
    // tell trailing bytes (see `attachDecoders`).
    res.once('data', (first: Buffer) => {
      this.attachDecoders(first);
    });
  }

  public onFailure(listener: (error: Error) => void): () => void {
    const subscription: FailureSubscription = { listener, told: false };
    this.failureSubscriptions.add(subscription);

    // A decoding failure already held - the coding chain refused in the constructor,
    // before any subscriber - is told too, a microtask on, so a setup waiting on it need
    // not hang on the raw response's `close` to hear of it. A decoding failure only, as
    // the live path tells; and not if one reached this subscription meanwhile.
    const held = this.findHeldError(isDecodeFailure);
    if (held !== undefined) {
      queueMicrotask(() => {
        if (
          !this.isDestroyed &&
          this.failureSubscriptions.has(subscription) &&
          !subscription.told
        ) {
          this.notifyFailure(subscription, held);
        }
      });
    }

    return () => {
      this.failureSubscriptions.delete(subscription);
    };
  }

  public didDestroyUnfinishedResponse(): boolean {
    return this.hasDestroyedUnfinishedResponse;
  }

  public heldError(): Error | undefined {
    // A decoding failure first, wherever it is held - the cause the replay tells and a
    // stream setup reports - then any other held error.
    return (
      this.findHeldError(isDecodeFailure) ?? this.findHeldError(() => true)
    );
  }

  public pause(): this {
    // Remembered too, for a pause asked before the first byte, when no decoder exists
    // yet: applied once they are attached, as a raw `IncomingMessage` would honour it.
    this.isPaused = true;
    this.decoders.at(-1)?.pause();

    return this;
  }

  public resume(): this {
    this.isPaused = false;
    // A resume with no reader drains the body, as it drains a raw `IncomingMessage`:
    // the data goes to no one and `end` is heard. Held for a reader instead, the resume
    // would be dropped and `end` held for good.
    this.beginReading();
    this.decoders.at(-1)?.resume();

    // Released a tick on, as a raw `IncomingMessage` emits its `'end'` after `resume()`
    // returns: a reader that resumes and then attaches its `'end'` listener still hears it.
    if (this.heldWhilePaused.length > 0) {
      queueMicrotask(() => {
        for (const { event, args } of this.heldWhilePaused.splice(0)) {
          this.deliver(event, ...args);
        }
      });
    }

    return this;
  }

  /** Stop decoding and delivering: the request no longer wants this body. */
  public destroy(): void {
    if (this.isDestroyed) {
      return;
    }

    this.isDestroyed = true;
    this.held.length = 0;
    this.heldWhilePaused.length = 0;
    this.destroyDecoders();

    try {
      this.res.destroy();
    } catch {
      // Already gone.
    }

    // Still `'close'`, a tick on, as a destroyed `IncomingMessage` still emits it: the
    // raw response's own `'close'` is dropped above, so without this a reader waiting on it
    // - a streamed download's pipe into a sink - would never be told the body was over, and
    // never take its listeners off that sink. Once, and nothing else is delivered.
    if (!this.didEmitClose) {
      process.nextTick(() => {
        if (!this.didEmitClose) {
          this.didEmitClose = true;
          this.emit('close');
        }
      });
    }
  }

  private attachDecoders(first: Buffer): void {
    if (this.isDestroyed) {
      return;
    }

    this.decoders = this.decodeOrder.map((coding, index) =>
      createDecoder(
        coding,
        // Sniffed only for the outermost coding, the one whose first bytes these are.
        index === 0 ? first : undefined,
      ),
    );

    for (const decoder of this.decoders) {
      // Delivered - or held for a reader not yet attached - and the decoding and the
      // response's socket let go, once: stacked decoders (`gzip, br`) can each fail.
      // Not `destroy`, which would drop the held error.
      decoder.on('error', (error: Error) => {
        this.failDecoding(error);
      });
    }

    for (let index = 1; index < this.decoders.length; index++) {
      this.decoders[index - 1].pipe(this.decoders[index]);
    }

    // Trailing bytes: zlib and brotli end their output when their compressed stream ends
    // and drop whatever input is left, so `br` or `deflate` followed by junk would be
    // delivered as a success; it is a stream error, as gunzip makes it one for gzip. Told
    // by count, not by the order of events - decoding runs off the main thread, so the
    // response's own `'end'` routinely comes first even when its last chunk carried the
    // junk: a decoder that ends having consumed (`bytesWritten`) fewer bytes than it was
    // fed stopped short of its input. `SniffingInflate` tells its own. Not for gzip:
    // gunzip already fails on bytes after its stream unless they start with a zero byte,
    // which it reads as padding (some servers pad) - a count would refuse what Node and
    // browsers read. It ignores what follows that byte only within the write that held
    // it: bytes in a later chunk reach a gunzip that has ended, and fail, as they do for
    // gunzip itself.
    //
    // A cut-off zstd frame, followed the same way: Node's and Bun's zstd decoders end
    // cleanly on one, handing over what they decoded, where gunzip, brotli and inflate
    // fail. Read off the frame walker each zstd stage already follows its input with
    // (see `FramedZstdDecompress`).
    const fedBytes = this.decoders.map(() => 0);
    fedBytes[0] = first.length;
    this.res.on('data', (chunk: Buffer) => {
      fedBytes[0] = (fedBytes[0] ?? 0) + chunk.length;
    });
    for (const [index, decoder] of this.decoders.entries()) {
      if (index + 1 < fedBytes.length) {
        decoder.on('data', (chunk: Buffer) => {
          fedBytes[index + 1] = (fedBytes[index + 1] ?? 0) + chunk.length;
        });
      }

      if (this.decodeOrder[index] === 'gzip') {
        continue;
      }

      decoder.once('end', () => {
        const consumed: unknown = (decoder as { bytesWritten?: unknown })
          .bytesWritten;

        const frames =
          decoder instanceof FramedZstdDecompress ? decoder.frames : undefined;
        if (typeof consumed === 'number' && consumed < (fedBytes[index] ?? 0)) {
          // Left unread after every data frame was read, skippable frames (RFC 8878
          // metadata) carry no content: the body is whole. Only then - a data frame left
          // unread would be a body silently cut short; anything else left is trailing
          // bytes.
          if (
            frames !== undefined &&
            frames.dataFrameCount >= 1 &&
            frames.isAtFrameEnd &&
            consumed >= frames.lastDataFrameEnd
          ) {
            return;
          }

          this.failDecoding(trailingBytesError());
        } else if (frames?.isMalformed === true) {
          // A decoder that ended cleanly on framing the walker could not follow (a legacy
          // frame, header bits it misreads) may have ended on a frame cut short, which
          // these decoders end cleanly on: the body cannot be vouched for whole.
          this.failDecoding(
            new Error(
              'Response body holds zstd framing this client cannot follow, so it cannot tell whether the body is whole',
            ),
          );
        } else if (frames?.isAtFrameEnd === false) {
          this.failDecoding(truncatedStreamError());
        }
      });
    }

    const last = this.decoders.at(-1) as Decoder;
    // Tracked here rather than read off `closed`, which not every runtime's decoder sets:
    // the raw response's `'close'` that comes after it would otherwise wait for a
    // `'close'` already emitted.
    last.once('close', () => {
      this.didLastDecoderClose = true;
    });
    // After each stage's own checks above, so a stage they fail never counts as ended.
    for (const decoder of this.decoders) {
      decoder.once('end', () => {
        this.endedDecoderCount++;
        this.endIfWhole();
      });
    }

    const head = this.decoders[0];
    // The first chunk's backpressure is `pipe`'s too: it pauses the response at once when
    // the head decoder is already full (`writableNeedDrain`), so the response is not read
    // past a decoder that chunk filled.
    head.write(first);
    this.res.pipe(head);

    if (this.isForwardingData) {
      this.isForwardingData = false;
      this.startForwardingData();
    }

    if (this.isPaused) {
      this.decoders.at(-1)?.pause();
    }
  }

  /**
   * The body's `'end'`, once every decoding stage and the raw response have ended: gunzip
   * ends on zero bytes after its stream, which it reads as padding, before the response
   * has, and before an outer stage feeding it has - one then cut short of its
   * `Content-Length` is a stream error, the response's own, and an outer stage cut short
   * is that stage's decoding failure, not a body delivered whole.
   */
  private endIfWhole(): void {
    if (
      this.didFailDecoding ||
      this.didDecodeEnd ||
      !this.didRawEnd ||
      this.endedDecoderCount < this.decoders.length
    ) {
      return;
    }

    this.didDecodeEnd = true;
    this.deliver('end');
  }

  /**
   * A decoding failure - a decoder's own error, or a body it ended on without failing
   * (bytes after its compressed stream, a zstd frame cut short): a stream error, told
   * once, the decoding and response let go.
   */
  private failDecoding(error: Error): void {
    if (this.didFailDecoding) {
      return;
    }

    this.didFailDecoding = true;
    // Read before the error is delivered, whose listener may destroy the response itself.
    this.hasDestroyedUnfinishedResponse = isLiveUnfinishedResponse(this.res);
    this.deliver('error', markDecodeError(error));
    this.destroyDecoders();

    try {
      this.res.destroy();
    } catch {
      // Already gone; the error above is what is reported.
    }
  }

  /**
   * Start delivering: forward the decoded data, and the events held for a reader. Once -
   * on a `data` listener, or a `resume()`, whichever is first.
   */
  private beginReading(): void {
    if (this.isReading) {
      return;
    }

    this.isReading = true;
    this.startForwardingData();
    // After the reader's other listeners: they are attached in the same turn as its
    // `data` one, and the held events are for them.
    queueMicrotask(() => {
      for (const { event: held, args } of this.held.splice(0)) {
        this.deliver(held, ...args);
      }
    });
  }

  private startForwardingData(): void {
    if (this.isForwardingData) {
      return;
    }

    this.isForwardingData = true;
    this.decoders.at(-1)?.on('data', (chunk: Buffer) => {
      if (!this.isDestroyed) {
        this.emit('data', chunk);
      }
    });
  }

  private destroyDecoders(): void {
    for (const decoder of this.decoders) {
      try {
        this.res.unpipe(decoder);
        decoder.destroy();
      } catch {
        // Nothing left to release.
      }
    }
  }

  /**
   * The first held error that `matches`, if any: held for a reader not yet attached, or
   * behind a paused `'end'` - in that order, the order they arrived in.
   */
  private findHeldError(matches: (error: Error) => boolean): Error | undefined {
    for (const queue of [this.held, this.heldWhilePaused]) {
      for (const { event, args } of queue) {
        const error: unknown = args[0];
        if (event === 'error' && isErrorValue(error) && matches(error)) {
          return error;
        }
      }
    }

    return undefined;
  }

  /**
   * One failure listener, guarded: it runs inside a decoder's `'error'` emit, where a
   * throw would unwind through zlib as an uncaught exception.
   */
  private notifyFailure(subscription: FailureSubscription, error: Error): void {
    subscription.told = true;

    try {
      subscription.listener(error);
    } catch (error_) {
      // Reported, not swallowed: a listener that failed partway may have left its own
      // work undone, and nothing else would say so. The failure itself still reaches the
      // body's reader as its `'error'`, held or emitted as usual.
      reportCallbackError('response body failure listener', error_);
    }
  }

  /** Emitted now while a reader is attached, held for it until then; nothing once destroyed. */
  private deliver(event: string, ...args: unknown[]): void {
    if (this.isDestroyed) {
      return;
    }

    // Decoding failures only, as `onFailure` promises: a raw response error the body
    // forwards reaches a stream setup through the response's own `'error'` already.
    const failure: unknown = args[0];
    if (
      event === 'error' &&
      isErrorValue(failure) &&
      isDecodeFailure(failure)
    ) {
      // Once per subscription, as the replay is: a second decoder's error queued in the
      // same tick (a stacked `gzip, br`) does not tell a listener again. Re-checked per
      // listener, as an earlier one may unsubscribe another or tear the body down.
      for (const subscription of [...this.failureSubscriptions]) {
        if (this.isDestroyed) {
          break;
        }

        if (this.failureSubscriptions.has(subscription) && !subscription.told) {
          this.notifyFailure(subscription, failure);
        }
      }

      // A listener may have torn the body down (a stream setup that failed releases it):
      // nothing is held once destroyed, or `heldError()` would answer a stale error.
      if (this.isDestroyed) {
        return;
      }
    }

    // Held behind what is already held, too: the held events are flushed a microtask
    // after the reader attaches, and a `close` arriving first (a `nextTick` after the
    // refused response's `destroy()`) would settle the reader before the tagged error that
    // came before it - a coding chain refused as too long would then read as a transport
    // cut.
    if (!this.isReading || this.held.length > 0) {
      this.held.push({ event, args });

      return;
    }

    // While paused, an `'end'` waits for `resume()`, and so does whatever follows it, so
    // an `'error'` cannot overtake the `'end'` of a body that completed. Read after the
    // reader's hold, so the paused hold only ever has what came after everything there -
    // and is re-read as each released event is delivered, so a body paused again before
    // the release holds them again.
    if ((this.isPaused && event === 'end') || this.heldWhilePaused.length > 0) {
      this.heldWhilePaused.push({ event, args });

      return;
    }

    // An `error` with no listener would be an uncaught exception: dropped instead, once
    // the reader has let go.
    if (event === 'error' && this.listenerCount('error') === 0) {
      return;
    }

    if (event === 'close') {
      this.didEmitClose = true;
    }

    this.emit(event, ...args);
  }
}

function createDecoder(
  coding: ContentCoding,
  firstChunk: Buffer | undefined,
): Decoder {
  switch (coding) {
    case 'gzip':
      return zlib.createGunzip({ flush: zlib.constants.Z_SYNC_FLUSH });
    case 'deflate':
      // An inner coding's first bytes are not known yet, nor two of an outer one whose
      // first chunk holds one: told apart once the decoder has two. A body that opens
      // like a zlib header may still be raw deflate, which `SniffingInflate` falls back
      // to. A raw one known from the start stays bare: `attachDecoders` reads trailing
      // bytes off its `'end'`.
      if (
        firstChunk === undefined ||
        firstChunk.length < 2 ||
        isZlibHeader(firstChunk)
      ) {
        return new SniffingInflate();
      }

      return createInflater(firstChunk);
    case 'br':
      return zlib.createBrotliDecompress({
        flush: zlib.constants.BROTLI_OPERATION_FLUSH,
      });
    case 'zstd':
      return new FramedZstdDecompress();
  }
}

/**
 * Whether a `deflate` body starts with a zlib header (RFC 1950) rather than raw deflate:
 * compression method 8 in the low nibble of the first byte, a window size of at most 7 in
 * its high nibble, and - where the second byte is in this chunk - a header check that
 * makes the first two bytes a multiple of 31, as browsers read it. The nibble alone would
 * take raw deflate opening on a stored block with set padding bits (`0x08`, `0x18`) for
 * zlib, and fail a valid body on its header check.
 */
function isZlibHeader(bytes: Buffer): boolean {
  const first = bytes[0];
  // Method 8 in the low nibble, and a window (CINFO, the high nibble) of at most 7: a
  // stored raw block whose padding bits make its first byte `0x88` is no zlib header.
  if (first === undefined || first % 16 !== 8 || first >> 4 > 7) {
    return false;
  }

  const second = bytes[1];
  return second === undefined || ((first << 8) | second) % 31 === 0;
}

/**
 * A decoder that hands its input to an inner one and passes the inner one's output on: for
 * a decoder that must look at its input before or while the inner one reads it. The
 * inner decoder's backpressure is passed through - it is paused while this stream's
 * reader is, so a stacked bomb is no more eager than a plain one - its error destroys this
 * stream, and this stream ends once the inner one has.
 */
abstract class InnerDecoderTransform<
  Inner extends Decoder = Decoder,
> extends Transform {
  protected inner: Inner | undefined;
  private didInnerEnd = false;
  /** A write `writeInner` is handing on, waiting for the inner decoder's `drain`. */
  private drainWait: { inner: Inner; resume: () => void } | undefined;
  /**
   * The callback of the write this stream has not finished, wherever it waits: on the
   * inner decoder, held by a subclass, or held by `Transform` itself while this stream's
   * reader is paused. Settles once.
   */
  private unfinishedWrite: ((error?: Error | null) => void) | undefined;

  /** Whether the inner decoder has ended - for a body read whole, or one it stopped short of. */
  protected get hasInnerEnded(): boolean {
    return this.didInnerEnd;
  }

  public override _read(size: number): void {
    this.inner?.resume();
    super._read(size);
  }

  public override _write(
    chunk: unknown,
    encoding: BufferEncoding,
    callback: (error?: Error | null) => void,
  ): void {
    let isSettled = false;
    const settle = (error?: Error | null): void => {
      if (isSettled) {
        return;
      }
      isSettled = true;
      if (this.unfinishedWrite === settle) {
        this.unfinishedWrite = undefined;
      }
      callback(error);
    };
    this.unfinishedWrite = settle;
    super._write(chunk, encoding, settle);
  }

  public override _destroy(
    error: Error | null,
    callback: (error?: Error | null) => void,
  ): void {
    // A write that will not finish now - waiting on a `drain` that will not come, or on a
    // reader that will not read again - is settled, failed as a write the stream had not
    // taken yet is, and lets go of its bytes.
    const wait = this.drainWait;
    this.drainWait = undefined;
    wait?.inner.off('drain', wait.resume);
    this.unfinishedWrite?.(destroyedWriteError(error));
    this.inner?.destroy();
    callback(error);
  }

  /** Make `inner` the decoder this stream feeds and reads from. */
  protected attachInner(inner: Inner): Inner {
    inner.once('end', () => {
      this.didInnerEnd = true;
    });
    inner.on('data', (decoded: Buffer) => {
      if (!this.push(decoded)) {
        inner.pause();
      }
    });
    inner.on('error', (error: Error) => {
      this.onInnerError(inner, error);
    });
    this.inner = inner;

    return inner;
  }

  /** `inner` failed with `error`: this stream fails with it. */
  protected onInnerError(_inner: Inner, error: Error): void {
    this.destroy(error);
  }

  /**
   * Hand `pieces` to the inner decoder, each as its own write, then call back. Walked by
   * index in a loop that waits only on a `drain`, since a chunk of many tiny zstd frames
   * is many pieces: no `shift` moving the rest along.
   */
  protected writeInner(pieces: Buffer[], callback: TransformCallback): void {
    const inner = this.inner as Inner;
    let index = 0;
    const writeRest = (): void => {
      while (index < pieces.length) {
        const piece = pieces[index];
        index++;

        if (!inner.write(piece)) {
          this.drainWait = { inner, resume };
          inner.once('drain', resume);
          return;
        }
      }

      callback();
    };
    const resume = (): void => {
      this.drainWait = undefined;
      writeRest();
    };

    writeRest();
  }

  /** End the inner decoder, if there is one, and call back once it has ended. */
  protected endInner(callback: () => void): void {
    if (this.inner === undefined || this.didInnerEnd) {
      callback();
      return;
    }

    this.inner.once('end', callback);
    this.inner.end();
  }
}

/**
 * A `deflate` decoder that tells zlib-wrapped from raw deflate by the first two bytes it
 * is given - for a `deflate` stacked inside another coding, whose bytes only exist once
 * the outer one is decoded, and for one whose first bytes read as a zlib header. Raw
 * deflate can open with two bytes that pass the zlib header check (`78 01`, a stored
 * block): where the zlib inflater fails before producing any output, within its first
 * {@link MAX_DEFLATE_REPLAY_BYTES}, the bytes it was given are inflated again as raw
 * deflate, as browsers and Bun's `fetch` decode them. Exported for its tests.
 */
export class SniffingInflate extends InnerDecoderTransform<
  zlib.Inflate | zlib.InflateRaw
> {
  /** Bytes handed to the inner inflater, read against what it consumed. */
  private fedBytes = 0;
  /** A lone first byte, held until a second tells zlib from raw deflate (`isZlibHeader`). */
  private pendingHead: Buffer | undefined;
  /** Whether `_flush` has begun, and reports trailing bytes itself. */
  private isFlushing = false;
  /**
   * The bytes a zlib inflater has been given while it has produced no output, kept to
   * inflate as raw deflate if it fails; `undefined` once it has output, or for a raw one.
   */
  private trialInput: Buffer[] | undefined;
  /** The bytes in {@link trialInput}. */
  private trialBytes = 0;
  /** Trial writes the zlib inflater has not yet finished processing. */
  private unprocessedTrialWrites = 0;
  /**
   * A write's callback, held until the zlib inflater has processed the trial bytes before
   * it - or failed on them, and been replaced - with the rest of its chunk past the replay
   * limit, if any, to feed then. Held too for a trial write the inflater asked to wait on.
   */
  private heldWrite:
    | {
        rest: Buffer | undefined;
        encoding: BufferEncoding;
        callback: TransformCallback;
      }
    | undefined;
  /** The callback of an `endInner` still waiting on the inner inflater's end. */
  private pendingEnd: (() => void) | undefined;

  /** The bytes held to inflate again as raw deflate, should the zlib reading fail. */
  public get replayBytesHeld(): number {
    return this.trialInput === undefined ? 0 : this.trialBytes;
  }

  public override _transform(
    chunk: Buffer,
    encoding: BufferEncoding,
    callback: TransformCallback,
  ): void {
    if (this.inner === undefined) {
      const head =
        this.pendingHead === undefined
          ? chunk
          : Buffer.concat([this.pendingHead, chunk]);

      if (head.length < 2) {
        this.pendingHead = head;
        callback();
        return;
      }

      this.pendingHead = undefined;
      this.startInner(head);
      chunk = head;
    }

    // While a zlib inflater has produced nothing, its input is kept to replay, up to
    // `MAX_DEFLATE_REPLAY_BYTES`: a raw stream read as zlib fails within its first bytes,
    // and a zlib stream may go on without output for as long as it likes (empty blocks),
    // which nothing that counts decoded bytes would bound. Bytes past the limit wait until
    // the inflater has processed those before them, so whether it is zlib is decided on
    // the same bytes however the body was split; then it is zlib, or raw.
    if (this.trialInput !== undefined && !this.hasInnerEnded) {
      const room = MAX_DEFLATE_REPLAY_BYTES - this.trialBytes;
      if (room > 0) {
        const head = chunk.length > room ? chunk.subarray(0, room) : chunk;
        this.trialInput.push(head);
        this.trialBytes += head.length;
        this.fedBytes += head.length;
        const isTaken = this.writeCounted(this.inner as zlib.Inflate, head);
        if (head === chunk) {
          // Within the limit: on at once, unless the inflater asked to wait.
          if (isTaken) {
            callback();
          } else {
            this.heldWrite = { rest: undefined, encoding, callback };
          }
          return;
        }

        chunk = chunk.subarray(room);
      }

      this.heldWrite = { rest: chunk, encoding, callback };
      this.releaseHeldWrite();
      return;
    }

    // Input after the deflate stream has ended: trailing bytes. Reached once the inner
    // inflater's `'end'` has landed, which zlib emits after the first write holding bytes
    // past the stream's end rather than waiting for `_flush`. Trailing bytes fed before
    // that, in one chunk or several, are caught by count (`hasLeftover`) when the inner
    // inflater ends (see `startInner`), or by `_flush`'s.
    if (this.hasInnerEnded) {
      callback(trailingBytesError());
      return;
    }

    this.fedBytes += chunk.length;
    this.writeInner([chunk], callback);
  }

  public override _flush(callback: TransformCallback): void {
    this.isFlushing = true;
    // No bytes at all from the coding outside it: no deflate stream is empty, so this
    // layer ends before its compressed stream does, as an empty inner gzip, brotli or zstd
    // layer does.
    if (this.inner === undefined && this.pendingHead === undefined) {
      callback(truncatedStreamError());
      return;
    }

    // A body of one byte: read by that byte alone - no deflate stream is one byte long, so
    // either inflater refuses it.
    if (this.inner === undefined && this.pendingHead !== undefined) {
      const head = this.pendingHead;
      this.pendingHead = undefined;
      const inner = this.startInner(head);
      this.trialInput?.push(head);
      this.trialBytes += head.length;
      this.fedBytes += head.length;
      inner.write(head);
    }

    // Trailing bytes, told by count as the other decoders are: the inner inflater ends
    // when its deflate stream does and drops the rest, and whether that happened before or
    // after this flush is down to when it got to the last chunk.
    this.endInner(() => {
      callback(this.hasLeftover() ? trailingBytesError() : undefined);
    });
  }

  public override _destroy(
    error: Error | null,
    callback: (error?: Error | null) => void,
  ): void {
    // A held write is not left to an inflater that is gone: its bytes are dropped, as are
    // the trial's, and the base class fails the write.
    this.heldWrite = undefined;
    this.trialInput = undefined;
    this.unprocessedTrialWrites = 0;
    super._destroy(error, callback);
  }

  protected override endInner(callback: () => void): void {
    this.pendingEnd = callback;
    super.endInner(() => {
      this.pendingEnd = undefined;
      callback();
    });
  }

  /**
   * A zlib inflater that fails before producing any output is replaced by a raw one given
   * the same bytes: a body that only looked like a zlib header. Any other failure is the
   * body's, and so is the raw inflater's own.
   */
  protected override onInnerError(
    inner: zlib.Inflate | zlib.InflateRaw,
    error: Error,
  ): void {
    if (inner !== this.inner) {
      return;
    }

    const replay = this.trialInput;
    if (replay === undefined) {
      super.onInnerError(inner, error);
      return;
    }

    this.trialInput = undefined;
    this.unprocessedTrialWrites = 0;
    const raw = this.startInner(Buffer.alloc(0), true);
    // Counted as a trial write is, so a write held on the trial waits until the raw
    // inflater has processed the replay too.
    this.writeCounted(raw, Buffer.concat(replay));

    // A flush already waiting on the failed inflater's end waits on this one's. Read
    // before the held bytes are released: their write can end this stream's input, and
    // start its flush, then and there.
    const pendingEnd = this.pendingEnd;
    if (pendingEnd !== undefined) {
      this.endInner(pendingEnd);
    }

    // A write held on the trial goes on now, its bytes past the limit to the raw inflater.
    this.releaseHeldWrite();
  }

  /**
   * The inner inflater, zlib or raw by the first bytes it will be given. Trailing bytes are
   * told as soon as it ends, as `attachDecoders` tells a bare inflater's, so a response
   * that never ends still fails - unless this stream is flushing, whose own count reports
   * them.
   */
  private startInner(
    head: Buffer,
    isRaw = false,
  ): zlib.Inflate | zlib.InflateRaw {
    const inner = this.attachInner(
      isRaw
        ? zlib.createInflateRaw({ flush: zlib.constants.Z_SYNC_FLUSH })
        : createInflater(head),
    );
    if (!isRaw && isZlibHeader(head)) {
      this.trialInput = [];
      inner.once('data', () => {
        this.trialInput = undefined;
      });
    }
    inner.once('end', () => {
      if (!this.isFlushing && this.hasLeftover()) {
        this.destroy(trailingBytesError());
      }
    });

    return inner;
  }

  /**
   * Hand `chunk` to `inner` - the zlib inflater on trial, or the raw one its replay goes
   * to - counted in {@link unprocessedTrialWrites} until it has processed it, when a held
   * write may go on; whether it took it without asking to wait. One the zlib inflater
   * fails on is answered by `onInnerError`.
   */
  private writeCounted(
    inner: zlib.Inflate | zlib.InflateRaw,
    chunk: Buffer,
  ): boolean {
    this.unprocessedTrialWrites++;
    return inner.write(chunk, (error) => {
      if (inner !== this.inner || error || this.destroyed) {
        return;
      }

      this.unprocessedTrialWrites--;
      this.releaseHeldWrite();
    });
  }

  /**
   * Let a held write go on, once nothing of the trial is unprocessed: its bytes past the
   * limit, if any, to the zlib inflater, committed to, or to the raw one that replaced it.
   */
  private releaseHeldWrite(): void {
    const held = this.heldWrite;
    if (held === undefined || this.unprocessedTrialWrites > 0) {
      return;
    }

    this.heldWrite = undefined;
    if (held.rest === undefined) {
      held.callback();
      return;
    }

    this.trialInput = undefined;
    this._transform(held.rest, held.encoding, held.callback);
  }

  /**
   * Whether the inner inflater stopped short of what it was given. Only told where it
   * reports a count, as `attachDecoders` reads one: a runtime whose inflater has no
   * `bytesWritten` would otherwise fail every body as trailing bytes.
   */
  private hasLeftover(): boolean {
    const consumed: unknown = this.inner?.bytesWritten;

    return typeof consumed === 'number' && consumed < this.fedBytes;
  }
}

/**
 * A zstd decoder handed one frame per write. Node's decoder reads only the first frame of
 * a write that holds several and leaves the rest unread, where it reads each frame of its
 * own write - so a body of several frames (valid zstd, RFC 8878) would decode or fail by
 * how the network split it. Split at the frame boundaries `ZstdFrameWalker` follows, it
 * decodes whole however it arrives, on Node and Bun alike.
 */
class FramedZstdDecompress extends InnerDecoderTransform {
  /** The frame walker that follows every byte this stage is fed. */
  public readonly frames = new ZstdFrameWalker();

  constructor() {
    super();
    this.attachInner((createZstdDecompress as () => Decoder)());
  }

  /** What the inner decoder consumed, read against what it was fed (see `attachDecoders`). */
  public get bytesWritten(): unknown {
    return (this.inner as { bytesWritten?: unknown } | undefined)?.bytesWritten;
  }

  public override _transform(
    chunk: Buffer,
    _encoding: BufferEncoding,
    callback: TransformCallback,
  ): void {
    const pieces: Buffer[] = [];
    let start = 0;
    for (const end of this.frames.feed(chunk)) {
      pieces.push(chunk.subarray(start, end));
      start = end;
    }
    if (start < chunk.length) {
      pieces.push(chunk.subarray(start));
    }

    this.writeInner(pieces, callback);
  }

  public override _flush(callback: TransformCallback): void {
    this.endInner(() => {
      callback();
    });
  }
}

/**
 * Follows zstd frame boundaries (RFC 8878 §3.1) over the bytes fed to a zstd decoder,
 * without decoding them: the frame header's own length, then each block's header and
 * size up to the last block, then the optional checksum. Skippable frames are stepped
 * over. A malformed header is left to the decoder, which fails on it.
 */
class ZstdFrameWalker {
  /** Zstandard frames read whole - data frames, not skippable ones (RFC 8878). */
  public dataFrameCount = 0;
  /**
   * The byte, counted over everything fed, just past the last data frame read whole: a
   * decoder that consumed at least this much has decoded every data frame.
   */
  public lastDataFrameEnd = 0;
  /** Whether the walker met framing it cannot follow (see `readMagic`). */
  public isMalformed = false;
  private skipBytes = 0;
  private readonly fieldBytes: number[] = [];
  private fieldLength = 4;
  private isAwaitingMagic = true;
  private hasFrame = false;
  private hasChecksum = false;
  /** Set when a frame's last field is read: it ends once the bytes it still skips are. */
  private isFrameEnding = false;
  /** Whether the frame ending is a data frame, not a skippable one. */
  private isDataFrameEnding = false;
  /** Bytes fed before the chunk being read. */
  private bytesFed = 0;
  /** What the next field, once `fieldLength` bytes of it are in, is read as. */
  private onField: (field: number[]) => void;

  constructor() {
    this.onField = (field) => {
      this.readMagic(field);
    };
  }

  /**
   * Whether the bytes so far end on a frame boundary, after at least one frame - never
   * for framing the walker could not follow, which it cannot vouch for.
   */
  public get isAtFrameEnd(): boolean {
    return (
      !this.isMalformed &&
      this.hasFrame &&
      this.isAwaitingMagic &&
      this.skipBytes === 0 &&
      this.fieldBytes.length === 0
    );
  }

  /**
   * Follow `chunk`, answering the offsets within it at which a frame ended - just past
   * its last byte - so a caller can hand each frame over on its own.
   */
  public feed(chunk: Uint8Array): number[] {
    const frameEnds: number[] = [];
    let offset = 0;
    const noteFrameEnd = (): void => {
      if (this.isFrameEnding && this.skipBytes === 0) {
        this.isFrameEnding = false;
        frameEnds.push(offset);
        if (this.isDataFrameEnding) {
          this.lastDataFrameEnd = this.bytesFed + offset;
        }
      }
    };

    while (offset < chunk.length && !this.isMalformed) {
      if (this.skipBytes > 0) {
        const skipped = Math.min(this.skipBytes, chunk.length - offset);
        this.skipBytes -= skipped;
        offset += skipped;
        noteFrameEnd();
        continue;
      }

      this.fieldBytes.push(chunk[offset]);
      offset++;

      if (this.fieldBytes.length === this.fieldLength) {
        this.onField(this.fieldBytes.splice(0));
        noteFrameEnd();
      }
    }

    this.bytesFed += chunk.length;
    return frameEnds;
  }

  private expect(length: number, onField: (field: number[]) => void): void {
    this.fieldLength = length;
    this.onField = onField;
  }

  private expectMagic(): void {
    this.isAwaitingMagic = true;
    this.expect(4, (field) => {
      this.readMagic(field);
    });
  }

  private readMagic(field: number[]): void {
    const magic = readLittleEndian(field);
    this.isAwaitingMagic = false;

    if (magic === 0xfd2fb528) {
      this.expect(1, ([descriptor = 0]) => {
        this.readFrameHeader(descriptor);
      });
    } else if (magic >>> 4 === 0x184d2a5) {
      this.expect(4, (size) => {
        this.skipBytes = readLittleEndian(size);
        this.hasFrame = true;
        this.isFrameEnding = true;
        this.isDataFrameEnding = false;
        this.expectMagic();
      });
    } else {
      this.isMalformed = true;
    }
  }

  private readFrameHeader(descriptor: number): void {
    const isSingleSegment = (descriptor & 0x20) !== 0;
    const contentSizeLength = [isSingleSegment ? 1 : 0, 2, 4, 8][
      descriptor >> 6
    ];
    const dictionaryIDLength = [0, 1, 2, 4][descriptor & 0x03];
    this.hasChecksum = (descriptor & 0x04) !== 0;
    this.skipBytes =
      (isSingleSegment ? 0 : 1) + dictionaryIDLength + contentSizeLength;
    this.expect(3, (field) => {
      this.readBlockHeader(field);
    });
  }

  private readBlockHeader(field: number[]): void {
    const header = readLittleEndian(field);
    const blockType = (header >> 1) & 0x03;

    if (blockType === 3) {
      this.isMalformed = true;
      return;
    }

    // An RLE block carries one byte, repeated; the others carry their size.
    this.skipBytes = blockType === 1 ? 1 : header >>> 3;

    if ((header & 0x01) !== 0) {
      this.hasFrame = true;
      this.dataFrameCount++;
      this.skipBytes += this.hasChecksum ? 4 : 0;
      this.isFrameEnding = true;
      this.isDataFrameEnding = true;
      this.expectMagic();
    } else {
      this.expect(3, (next) => {
        this.readBlockHeader(next);
      });
    }
  }
}

function readLittleEndian(bytes: number[]): number {
  let value = 0;

  for (const [index, byte] of bytes.entries()) {
    value += byte * 2 ** (8 * index);
  }

  return value;
}

/** One `onFailure` subscription. */
interface FailureSubscription {
  readonly listener: (error: Error) => void;
  told: boolean;
}

/**
 * Whether destroying `res` now would take its connection down with it: it is still up and
 * has not finished arriving. One finished leaves the connection alone, and one already
 * destroyed - a peer close racing the failure - was not this module's doing.
 */
function isLiveUnfinishedResponse(res: http.IncomingMessage): boolean {
  return !res.destroyed && !(res.complete && res.readableEnded);
}

/** Whether `error` is a decoding failure this module tagged (see `markDecodeError`). */
export function isDecodeFailure(error: Error): boolean {
  return (
    (error as unknown as Record<PropertyKey, unknown>)[
      RESPONSE_DECODE_ERROR_KEY
    ] === true
  );
}

function trailingBytesError(): Error {
  return new Error('Response body has bytes after its compressed stream');
}

/**
 * What a write a decoder was destroyed before finishing fails with: the error it was
 * destroyed with, or, for none, the one Node's streams fail a write they had not taken
 * with.
 */
function destroyedWriteError(error: Error | null): Error {
  return (
    error ??
    Object.assign(new Error('Cannot call write after a stream was destroyed'), {
      code: 'ERR_STREAM_DESTROYED',
    })
  );
}

function truncatedStreamError(): Error {
  return new Error('Response body ends before its compressed stream does');
}

/**
 * The most a `deflate` body that opens like a zlib header has held for a raw replay (see
 * `SniffingInflate`): a raw stream read as zlib fails within its first bytes.
 */
const MAX_DEFLATE_REPLAY_BYTES = 4 * 1024;

/** A `deflate` inflater, zlib-wrapped or raw as the first bytes tell (`isZlibHeader`). */
function createInflater(head: Buffer): zlib.Inflate | zlib.InflateRaw {
  return isZlibHeader(head)
    ? zlib.createInflate({ flush: zlib.constants.Z_SYNC_FLUSH })
    : zlib.createInflateRaw({ flush: zlib.constants.Z_SYNC_FLUSH });
}

/**
 * `error` tagged as the body's decoding failure, not a transport one. The decoder's own
 * error object, tagged in place: it is this module's, never a caller's.
 */
function markDecodeError(error: Error): Error {
  try {
    defineHiddenValue(error, RESPONSE_DECODE_ERROR_KEY, true);
  } catch {
    // Not extensible: reported untagged, as a stream error the redirect rule keeps.
  }

  return error;
}
