import { concatChunks } from './concat-chunks';
import {
  readTypedArrayBuffer,
  readTypedArrayByteOffset,
} from '../../internal/binary-view';

/** The size of a block chunks are copied into, unless what is left of one is larger. */
const BLOCK_BYTES = 16 * 1024;

/** The most bytes of a chunk copied by index, where a view over them would cost more. */
const INDEX_COPY_BYTES = 64;

/**
 * A response body's bytes, each chunk copied as it is read and joined once by
 * {@link concatChunks} - or, for a body that fills exactly one of its own blocks, handed
 * back as that block. A chunk is copied into a block shared with the chunks around it -
 * what is left of it past the block it starts in going into one of its own size - so the
 * body holds the bytes each chunk had when it was read: a source that refills one buffer
 * for each chunk, or a thread writing shared memory, cannot change it afterwards, and
 * what is held follows the bytes read, not how finely the server split them nor how much
 * of a larger buffer each piece is a view over. A body sent in one-byte chunks holds
 * about its own size, not one array per byte. At most about twice the body's size is
 * held, and the join, which copies it once more, brings the peak to about three times. Blocks are added only as bytes arrive, whatever length the
 * body declares. The first is the size of the first chunk, so a body of one chunk fills
 * it exactly and is that block, copied once; each after is as large as what has been
 * read so far, up to {@link BLOCK_BYTES}, or as what is left of the chunk being copied,
 * whichever is larger.
 */
export class BodyBytes {
  private readonly parts: Uint8Array[] = [];
  private readonly maxBytes: number;
  private block: Uint8Array | undefined;
  /** Where the block's bytes not yet in `parts` begin. */
  private blockStart = 0;
  private filled = 0;
  private written = 0;

  /** `maxBytes` bounds every block; no more than it may be appended in all. */
  constructor(maxBytes: number) {
    this.maxBytes = maxBytes;
  }

  /**
   * Keeps `chunk`'s `byteLength` bytes, read through its internal slots: a `Uint8Array`
   * from any realm, measured already. The caller holds the total to `maxBytes`; a chunk
   * that would pass it throws a `RangeError`, as there is no block left to copy it into.
   */
  public append(chunk: Uint8Array, byteLength: number): void {
    if (byteLength > this.maxBytes - this.written) {
      throw new RangeError('BodyBytes cannot hold more than its maxBytes');
    }

    let offset = 0;

    while (offset < byteLength) {
      if (this.block === undefined || this.filled === this.block.length) {
        this.startBlock(byteLength - offset);
      }

      const block = this.block as Uint8Array;
      const count = Math.min(byteLength - offset, block.length - this.filled);
      // No more than the bytes measured, as a chunk over a growable `SharedArrayBuffer`
      // another thread grew since then spans more: a few copied by index, which reads the
      // chunk's own bytes and runs none of its code, and more through a view made over
      // its buffer by the intrinsic getters rather than its own `subarray`, which would
      // build it through the chunk's own constructor.
      if (count <= INDEX_COPY_BYTES) {
        for (let index = 0; index < count; index++) {
          block[this.filled + index] = chunk[offset + index];
        }
      } else {
        block.set(
          new Uint8Array(
            readTypedArrayBuffer(chunk),
            readTypedArrayByteOffset(chunk) + offset,
            count,
          ),
          this.filled,
        );
      }
      this.filled += count;
      this.written += count;
      offset += count;
    }
  }

  /**
   * The bytes appended, as a plain `Uint8Array` spanning an `ArrayBuffer` of its own.
   * A body that fills exactly one of this body's own blocks is that block; any other is
   * joined by {@link concatChunks} into a copy.
   */
  public bytes(): Uint8Array {
    this.endPart();

    // The buffer and length checks hold whenever the first two do, as blocks are sized
    // today; kept so a part that is not the whole of an own block is never handed back.
    if (
      this.parts.length === 1 &&
      this.block !== undefined &&
      readTypedArrayBuffer(this.parts[0]) === this.block.buffer &&
      this.written === this.block.length
    ) {
      return new Uint8Array(this.block.buffer);
    }

    return concatChunks(this.parts, this.written);
  }

  /** Lets go of every byte kept, for a body that will not be joined. */
  public clear(): void {
    this.parts.length = 0;
    this.block = undefined;
    this.blockStart = 0;
    this.filled = 0;
    this.written = 0;
  }

  /** Adds the block's bytes copied since the last part as a part of their own. */
  private endPart(): void {
    if (this.block !== undefined && this.filled > this.blockStart) {
      this.parts.push(
        new Uint8Array(
          this.block.buffer,
          this.blockStart,
          this.filled - this.blockStart,
        ),
      );
      this.blockStart = this.filled;
    }
  }

  /** Starts a block for `pending` more bytes of a chunk. */
  private startBlock(pending: number): void {
    const isFirst = this.block === undefined && this.parts.length === 0;
    this.endPart();
    // Never past what the limit leaves: a body over it is refused before it is appended.
    // A later block grows with what has been read, up to a block's size, so its unused
    // end is never more than the body holds already; and what is left of a chunk once the
    // block before fills, past that, gets a block of its own size, so it is copied in one
    // piece rather than many.
    this.block = new Uint8Array(
      Math.min(
        isFirst
          ? pending
          : Math.max(pending, Math.min(BLOCK_BYTES, this.written)),
        this.maxBytes - this.written,
      ),
    );
    this.blockStart = 0;
    this.filled = 0;
  }
}
