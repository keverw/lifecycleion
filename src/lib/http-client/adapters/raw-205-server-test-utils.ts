import * as net from 'node:net';
import type { AddressInfo } from 'node:net';

/** The blank line that ends a request's head. */
const HEAD_END = '\r\n\r\n';

/** The longest request head read here. Far past any these tests send. */
const MAX_HEAD_BYTES = 64 * 1024;

/**
 * Returns a function that closes `server` and every connection made to it. `server.close()`
 * alone leaves open connections as they are, so one a test paused would outlive the test.
 * Call before the server gets a connection. Closing twice is harmless.
 */
export function serverCloser(server: net.Server): () => Promise<void> {
  const sockets = new Set<net.Socket>();

  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });

  return async () => {
    for (const socket of sockets) {
      socket.destroy();
    }

    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
}

/**
 * A raw HTTP/1.1 server answering each request with `response` as its head arrives, and
 * reading its body at `delayMS` a chunk. Raw, so a `205` carries the bytes it is given.
 */
export async function listenRaw205(
  response: string,
  delayMS = 0,
): Promise<{
  port: number;
  connections: () => number;
  receivedBytes: () => number;
  closedSockets: () => number;
  /** Write to every connection whose response head has been written. */
  writeToAll: (data: string) => void;
  close: () => Promise<void>;
}> {
  let connections = 0;
  let receivedBytes = 0;
  let closedSockets = 0;
  // Those whose response head has been written, which `writeToAll` alone writes to.
  const answered = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    connections++;
    // The head being read, or `undefined` while a body's bytes are.
    let head: string | undefined = '';
    let bodyLeft = 0;
    socket.on('error', () => {});
    socket.on('close', () => {
      closedSockets++;
      answered.delete(socket);
    });
    socket.on('data', (chunk: Buffer) => {
      let rest = chunk;
      if (head !== undefined) {
        head += chunk.toString('latin1');
        const end = head.indexOf(HEAD_END);
        if (end === -1) {
          // A head that never ends is not buffered for as long as its sender writes.
          if (head.length > MAX_HEAD_BYTES) {
            socket.destroy();
          }
          return;
        }
        const length = /content-length: *(\d+)/i.exec(head.slice(0, end));
        bodyLeft = length === null ? 0 : Number(length[1]);
        rest = Buffer.from(head.slice(end + HEAD_END.length), 'latin1');
        head = undefined;
        socket.write(response);
        answered.add(socket);
      }
      receivedBytes += rest.length;
      bodyLeft -= rest.length;
      if (bodyLeft <= 0) {
        head = '';
      }
      if (delayMS > 0) {
        socket.pause();
        setTimeout(() => socket.resume(), delayMS);
      }
    });
  });
  const closeServer = serverCloser(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

  return {
    port: (server.address() as AddressInfo).port,
    connections: () => connections,
    receivedBytes: () => receivedBytes,
    closedSockets: () => closedSockets,
    writeToAll: (data: string) => {
      for (const socket of answered) {
        socket.write(data);
      }
    },
    close: closeServer,
  };
}

/** Counts the bytes of one request's body, leaving out the head it arrives behind. */
export function bodyByteCounter(): {
  add: (chunk: Buffer) => void;
  bytes: () => number;
} {
  // The end of the head read so far, which may hold the start of the blank line that ends
  // it, or `undefined` once the body's bytes are being read.
  let headTail: string | undefined = '';
  let bytes = 0;

  return {
    add: (chunk) => {
      if (headTail === undefined) {
        bytes += chunk.length;
        return;
      }

      const text = headTail + chunk.toString('latin1');
      const end = text.indexOf(HEAD_END);

      if (end === -1) {
        headTail = text.slice(1 - HEAD_END.length);
        return;
      }

      bytes = text.length - end - HEAD_END.length;
      headTail = undefined;
    },
    bytes: () => bytes,
  };
}
