import { describe, expect, test } from 'bun:test';
import { runInNewContext } from 'node:vm';
import { BodyBytes } from './body-bytes';

/** `length` bytes counting up from `start`, wrapping at 256. */
function counting(length: number, start = 0): Uint8Array {
  return Uint8Array.from({ length }, (_, index) => (start + index) % 256);
}

/** Appends each chunk as `readBodyWithin` does, measured by its own length. */
function appendAll(body: BodyBytes, chunks: Uint8Array[]): Uint8Array {
  for (const chunk of chunks) {
    body.append(chunk, chunk.length);
  }

  return body.bytes();
}

describe('BodyBytes', () => {
  test('a body of one small chunk is copied once, into a block its own size', () => {
    const chunk = counting(2048);
    const body = new BodyBytes(64 * 1024 * 1024);
    body.append(chunk, chunk.length);
    const bytes = body.bytes();

    expect(bytes).not.toBe(chunk);
    expect(Buffer.from(bytes).equals(Buffer.from(chunk))).toBe(true);
    expect(Object.getPrototypeOf(bytes)).toBe(Uint8Array.prototype);
    // The block itself, not a 16 KiB block joined again into one of 2,048 bytes.
    expect(bytes.buffer.byteLength).toBe(2048);
    expect(body.bytes().buffer).toBe(bytes.buffer);
  });

  test('a chunk over a growable SharedArrayBuffer that grew after it was measured keeps only the bytes measured', () => {
    // The TypeScript lib in use does not declare growable shared buffers.
    const GrowableSharedArrayBuffer = SharedArrayBuffer as unknown as new (
      length: number,
      options: { maxByteLength: number },
    ) => SharedArrayBuffer & { grow(length: number): void };
    for (const maxBytes of [4, 64 * 1024 * 1024]) {
      const buffer = new GrowableSharedArrayBuffer(4, { maxByteLength: 8 });
      new Uint8Array(buffer).set([1, 2, 3, 4]);
      const chunk = new Uint8Array(buffer);
      const measured = chunk.byteLength;
      // Grown after the caller measured it, as another thread could grow it.
      buffer.grow(8);
      new Uint8Array(buffer).fill(9, 4);
      const body = new BodyBytes(maxBytes);
      body.append(chunk, measured);

      expect(chunk.byteLength).toBe(8);
      expect([...body.bytes()]).toEqual([1, 2, 3, 4]);
    }
  });

  test('clear() lets go of every byte kept', () => {
    const body = new BodyBytes(100_000);
    body.append(counting(10), 10);
    body.append(counting(20_000), 20_000);
    body.clear();
    body.append(counting(3, 7), 3);

    expect([...body.bytes()]).toEqual([7, 8, 9]);
  });

  test('a body shorter than its block is kept in a buffer of its own size', () => {
    const bytes = appendAll(new BodyBytes(1000), [counting(3), counting(1, 3)]);

    expect([...bytes]).toEqual([0, 1, 2, 3]);
    expect(bytes.buffer.byteLength).toBe(4);
  });

  test('small chunks across blocks and large ones between them are kept in order', () => {
    // The second small chunk crosses the first 16 KiB block's end; the large one sits
    // between small ones copied into the same block.
    const chunks = [
      counting(10_000),
      counting(10_000, 16),
      counting(3, 1),
      counting(50_000, 10),
      counting(2, 9),
      counting(1, 7),
    ];
    const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
    const bytes = appendAll(new BodyBytes(1_000_000), chunks);

    expect(bytes.length).toBe(total);
    expect(bytes.buffer.byteLength).toBe(total);
    expect(Buffer.from(bytes).equals(Buffer.concat(chunks))).toBe(true);
  });

  test('a block is never larger than what the limit leaves', () => {
    // Under a 20,000-byte limit the second block takes the 3,616 bytes left, not 16 KiB.
    const bytes = appendAll(new BodyBytes(20_000), [
      counting(10_000),
      counting(10_000, 16),
    ]);

    expect(bytes.length).toBe(20_000);
    expect(bytes[19_999]).toBe((9_999 + 16) % 256);
  });

  test('a chunk under 4 KiB is copied as it is appended', () => {
    const body = new BodyBytes(100);
    const scratch = new Uint8Array(1);

    for (const byte of [1, 2, 3]) {
      scratch[0] = byte;
      body.append(scratch, 1);
    }

    expect([...body.bytes()]).toEqual([1, 2, 3]);
  });

  test('a lone chunk of 4 KiB or more is copied by the join, so its producer reusing it does not change the body', () => {
    for (const length of [4096, 16_000, 20_000]) {
      const chunk = counting(length);
      const body = new BodyBytes(100_000);
      body.append(chunk, chunk.length);
      const bytes = body.bytes();
      chunk.fill(0);

      expect(bytes.buffer).not.toBe(chunk.buffer);
      expect(bytes[1]).toBe(1);
    }
  });

  test.each([100, 4096, 15_000])(
    'a chunk of %i bytes is copied as it is appended, so a later write to it does not reach the join',
    (length) => {
      const chunk = counting(length);
      const body = new BodyBytes(100_000);
      body.append(counting(10), 10);
      body.append(chunk, chunk.length);
      // As a source that refills one buffer for each chunk would.
      chunk[0] = 200;

      expect(body.bytes()[10]).toBe(0);
    },
  );

  test('a large chunk over a SharedArrayBuffer is copied as it is appended, so a later write does not reach the join', () => {
    const shared = new Uint8Array(new SharedArrayBuffer(8 * 1024));
    shared.set(counting(8 * 1024));
    const body = new BodyBytes(100_000);
    body.append(shared, shared.length);
    // As another thread could write it after it was counted.
    shared[0] = 200;
    const bytes = body.bytes();

    expect(bytes[0]).toBe(0);
    expect(bytes.length).toBe(8 * 1024);
  });

  test('a large chunk that is copied goes into one block of its own size, not many small ones', () => {
    // A 4 MiB view over a 64 MiB buffer, after a few bytes.
    const read = new Uint8Array(64 * 1024 * 1024);
    read.set(counting(4 * 1024 * 1024));
    const piece = read.subarray(0, 4 * 1024 * 1024);
    const body = new BodyBytes(100 * 1024 * 1024);
    body.append(counting(100), 100);
    body.append(piece, piece.length);
    const bytes = body.bytes();
    const { parts } = body as unknown as { parts: Uint8Array[] };

    expect(parts.map((part) => part.length)).toEqual([100, 4 * 1024 * 1024]);
    expect(bytes.length).toBe(100 + 4 * 1024 * 1024);
    expect(bytes[100 + 300]).toBe(300 % 256);
  });

  test('a small body read in many chunks holds no more than about twice its size', () => {
    const heldBytes = (body: BodyBytes): number => {
      const { parts, block } = body as unknown as {
        parts: Uint8Array[];
        block: Uint8Array | undefined;
      };
      const buffers = new Set([
        ...parts.map((part) => part.buffer),
        ...(block ? [block.buffer] : []),
      ]);
      return [...buffers].reduce((sum, buffer) => sum + buffer.byteLength, 0);
    };

    for (const count of [2, 3, 100, 1000]) {
      const body = new BodyBytes(1_000_000);
      for (let index = 0; index < count; index++) {
        body.append(counting(1, index), 1);
      }

      expect(heldBytes(body)).toBeLessThanOrEqual(2 * count);
      expect([...body.bytes()]).toEqual([...counting(count)]);
    }
  });

  test('a chunk past maxBytes throws a RangeError rather than looping for a block', () => {
    const body = new BodyBytes(4);
    body.append(counting(4), 4);

    expect(() => body.append(counting(1), 1)).toThrow(RangeError);
    expect([...body.bytes()]).toEqual([0, 1, 2, 3]);
  });

  test('a large view over less than half its buffer is copied, so the rest of it is not held', () => {
    // A piece of a socket's read buffer, as Node's HTTP parser hands a body over.
    const read = counting(64 * 1024);
    const piece = read.subarray(0, 16 * 1024);
    const body = new BodyBytes(100_000);
    body.append(piece, piece.length);
    read[0] = 200;
    const bytes = body.bytes();

    expect(bytes[0]).toBe(0);
    expect(bytes.length).toBe(16 * 1024);
    expect(bytes.buffer.byteLength).toBe(16 * 1024);
  });

  test('a view into a larger buffer, a Buffer, or a chunk from another realm is joined by its own bytes', () => {
    const backing = counting(40_000);
    const view = backing.subarray(5, 20_005);
    const foreign = runInNewContext('new Uint8Array([7, 8, 9])') as Uint8Array;
    const bytes = appendAll(new BodyBytes(100_000), [
      view,
      Buffer.from([4, 5]),
      foreign,
    ]);

    expect(bytes.length).toBe(20_005);
    expect(bytes[0]).toBe(5);
    expect(bytes[19_999]).toBe((19_999 + 5) % 256);
    expect([...bytes.subarray(20_000)]).toEqual([4, 5, 7, 8, 9]);
  });

  test('nothing appended is an empty body', () => {
    expect(new BodyBytes(100).bytes().length).toBe(0);
  });
});
