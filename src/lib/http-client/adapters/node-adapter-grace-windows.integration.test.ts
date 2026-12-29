import { expect, test } from 'bun:test';
import * as net from 'node:net';
import { raceSentinel } from '../../internal/race-sentinel-test-utils';
import { NodeAdapter } from './node-adapter';
import {
  bodyByteCounter,
  listenRaw205,
  serverCloser,
} from './raw-205-server-test-utils';

// Each test here waits in real time on one of the adapter's grace windows, up to fifteen
// seconds, against a server of its own. They run at the same time, so none may spy on or replace
// anything shared.

test.concurrent(
  'an upload cut short after the response settles `requestBodySettled`',
  async () => {
    // The failure this field exists for. The server answers in full and stops reading, so
    // the response is complete - and delivered - while the upload is still parked behind
    // it; the stall watchdog then tears that upload down seconds later. Nothing about the
    // response can change by then, so the outcome of the body is carried as a promise the
    // caller may await rather than as a field that would always be empty.
    const server = net.createServer((socket) => {
      socket.on('error', () => {
        // The client's teardown reaches this side as a reset; nothing here asserts on it.
      });

      socket.once('data', () => {
        socket.write(
          'HTTP/1.1 200 OK\r\nConnection: keep-alive\r\nContent-Length: 2\r\n\r\nok',
        );

        // Read nothing further, ever: the upload parks and never moves again.
        socket.pause();
      });
    });

    const closeServer = serverCloser(server);

    await new Promise<void>((done) => {
      server.listen(0, '127.0.0.1', done);
    });

    const { port } = server.address() as { port: number };

    try {
      const res = await new NodeAdapter().send({
        requestURL: `http://127.0.0.1:${port}/upload`,
        method: 'POST',
        headers: {},
        // Past what the socket buffers absorb, so the write genuinely parks.
        body: 'x'.repeat(8 * 1024 * 1024),
      });

      // The server's real answer, delivered without waiting for the upload.
      expect(res.status).toBe(200);
      expect(res.isTransportError).toBeUndefined();
      expect(res.requestBodySettled).toBeDefined();

      // Resolves rather than rejecting, so a caller that ignores it is never handed an
      // unhandled rejection.
      const failure = await res.requestBodySettled;

      expect(failure).toBeInstanceOf(Error);
    } finally {
      await closeServer();
    }
  },
  30000,
);

test.concurrent(
  'an early response with a stalled upload tears the request down',
  async () => {
    // The server answers and then stops reading, so the write parks under backpressure
    // that will never drain. Nothing fails, so no `catch` runs; without the stall watchdog
    // the request sits unfinished on a keep-alive socket until the server times it out.
    // See `UPLOAD_STALL_GRACE_MS`.
    //
    // Observed through `requestBodySettled` rather than through the server's own
    // `'close'`, and with a reader that never resumes. Watching the server side would
    // need the socket reading again to see the client's reset, and resuming it to look
    // would put the upload back in motion: the watchdog re-arms for as long as progress
    // is being made, so a resume inside any of its windows would let the 8 MB finish,
    // leave nothing to tear down, and fail an assertion about a teardown that correctly
    // never happened. Measured: the upload parks at ~1.7 MB, dribbles a few KB as the
    // kernel probes the closed window, and the first window that sees none of it destroys
    // the request - here at ~15 s, which is why the timeout below is generous. The
    // writer's own outcome says the same thing the socket close did, from the side that
    // is not racing.
    const server = net.createServer((socket) => {
      socket.on('error', () => {
        // The client's teardown reaches this side as a reset.
      });

      socket.once('data', () => {
        socket.write(
          'HTTP/1.1 413 Payload Too Large\r\nConnection: keep-alive\r\nContent-Length: 3\r\n\r\nno!',
        );

        // Read nothing more, ever. The buffers fill and the client's writes stop being
        // accepted, which is the shape a proxy that has given up presents.
        socket.pause();
      });
    });

    const closeServer = serverCloser(server);

    await new Promise<void>((done) => {
      server.listen(0, '127.0.0.1', done);
    });

    const { port } = server.address() as { port: number };

    try {
      const res = await new NodeAdapter().send({
        requestURL: `http://127.0.0.1:${port}/upload`,
        method: 'POST',
        headers: {},
        // Past what the socket buffers absorb, so the write genuinely parks.
        body: 'x'.repeat(8 * 1024 * 1024),
      });

      expect(res.status).toBe(413);

      // The upload outlived the answer, so the writer's outcome is the teardown's receipt:
      // an upload left alone would resolve `undefined` once it finished.
      const uploadOutcome = await res.requestBodySettled;

      expect(uploadOutcome).toBeInstanceOf(Error);
    } finally {
      await closeServer();
    }
  },
  40000,
);

test.concurrent(
  'an early response does not truncate an upload the server is still reading',
  async () => {
    // The other half of the early-response case, and the one the stall watchdog must not
    // break: with request buffering disabled the answer can arrive while the upload is
    // still going and the server goes on consuming it. Progress is reported only once per
    // accepted chunk, so a receiver that is merely busy for a moment reports nothing at
    // all - and a watchdog impatient with that cuts a body short of the `Content-Length`
    // already on the wire while handing the caller the early status as a clean success.
    const received = bodyByteCounter();

    const server = net.createServer((socket) => {
      socket.on('error', () => {
        // Only the assertion below decides the outcome.
      });

      socket.on('data', (chunk: Buffer) => {
        received.add(chunk);
      });

      socket.once('data', () => {
        socket.write(
          'HTTP/1.1 200 OK\r\nConnection: keep-alive\r\nContent-Length: 2\r\n\r\nok',
        );

        // Busy for a while, then back to reading - a pause, not a hang up.
        socket.pause();

        setTimeout(() => {
          socket.resume();
        }, 2_000);
      });
    });

    const closeServer = serverCloser(server);

    await new Promise<void>((done) => {
      server.listen(0, '127.0.0.1', done);
    });

    const { port } = server.address() as { port: number };
    const bodySize = 8 * 1024 * 1024;

    try {
      const res = await new NodeAdapter().send({
        requestURL: `http://127.0.0.1:${port}/upload`,
        method: 'POST',
        headers: {},
        body: 'x'.repeat(bodySize),
      });

      expect(res.status).toBe(200);

      const startedAt = performance.now();

      while (
        received.bytes() < bodySize &&
        performance.now() - startedAt < 15_000
      ) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }

      // Every byte the caller handed over, not the prefix that fitted before the pause.
      expect(received.bytes()).toBe(bodySize);
    } finally {
      await closeServer();
    }
  },
  20000,
);

test.concurrent(
  'a 205 with no length held open after its upload lets its connection go after a quiet window',
  async () => {
    // Nothing says where its bytes end, and none come: answered at once, and the connection
    // let go rather than held for as long as the server keeps it open.
    const raw = await listenRaw205('HTTP/1.1 205 Reset Content\r\n\r\n');
    try {
      const startedAt = performance.now();
      // Held until the connection is let go, the answer would come after this timer: it is
      // set before the quiet window's own, and timers run in the order they come due.
      const quietWindow = raceSentinel(5_000, 'quiet window');
      const response = await Promise.race([
        new NodeAdapter().send({
          requestURL: `http://127.0.0.1:${raw.port}/`,
          method: 'POST',
          headers: {},
          body: 'x',
        }),
        quietWindow,
      ]);

      expect(response).not.toBe('quiet window');
      expect(response !== 'quiet window' && response.status).toBe(205);
      expect(response !== 'quiet window' && response.body).toBeNull();

      while (
        raw.closedSockets() === 0 &&
        performance.now() - startedAt < 15_000
      ) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }

      expect(raw.closedSockets()).toBe(1);
      expect(performance.now() - startedAt).toBeGreaterThanOrEqual(4900);
    } finally {
      await raw.close();
    }
  },
  20_000,
);

test.concurrent(
  'bytes trickled behind an answered 205 hold its connection for three windows at most',
  async () => {
    // A byte a second, under the limit and with no signal: no window is quiet, so only the
    // drain's own cap lets the connection go, fifteen seconds after the answer.
    const raw = await listenRaw205(
      'HTTP/1.1 205 Reset Content\r\nTransfer-Encoding: chunked\r\n\r\n',
    );
    const trickle = setInterval(() => {
      raw.writeToAll('1\r\nx\r\n');
    }, 1000);
    try {
      const startedAt = performance.now();
      const response = await new NodeAdapter().send({
        requestURL: `http://127.0.0.1:${raw.port}/`,
        method: 'POST',
        headers: {},
        body: 'x',
      });

      expect(response.status).toBe(205);

      while (
        raw.closedSockets() === 0 &&
        performance.now() - startedAt < 25_000
      ) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }

      expect(raw.closedSockets()).toBe(1);
      expect(performance.now() - startedAt).toBeGreaterThanOrEqual(14_900);
    } finally {
      clearInterval(trickle);
      await raw.close();
    }
  },
  30_000,
);
